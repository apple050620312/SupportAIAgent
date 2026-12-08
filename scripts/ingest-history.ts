/**
 * 把歷史客服單整理成代理可檢索的經驗（ADR 0011）。
 *
 * 用法：
 *   pnpm ingest:history --transcripts transcripts [--dry-run]       # Discord HTML 匯出資料夾
 *   pnpm ingest:history --history categorised.jsonl [--dry-run]     # JSONL 紀錄
 * 客服單附的圖片先由看圖模型寫成文字說明再交給學習模型（不限張數，依內容快取於資料庫；--no-images 關閉）；開單訊息的服務與分類會標成知識的適用範圍。
 * 選項：--holdout-only（只建立保留測試集，不學習）、--holdout N（預設 200）、--golden <golden_set.json>、--limit N、--staff-ids id,id、
 *       --min-staff-tickets N、--exclude-window 2026-08-01:2026-11-30
 *
 * 保留測試集：固定挑出 N 張有客服回覆的客服單（名單存於 .agent-data/holdout.json），永遠不學，供評估使用。
 * 有指定黃金測試集時一併排除；指定了卻讀不到、或比對到的題目明顯不足時拒絕執行。
 * 原始資料不進 repo；送給模型前先移除個資。
 */
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { KnowledgeLearner, createAgentModel, createImageDescriber, describeImages, scrubPersonalData, withDataUrls, type Embedder, type ImageDescriber } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { goldenExclusion, grams, historyFromTranscript, matchGolden, parseHistoryLine, selectHoldout, type GoldenExclusion, type HistoryTicket } from "./lib/history-ingest.js";
import { detectStaff, parseTranscriptHtml, type ParsedTranscript } from "./lib/transcript-html.js";

// 推理模型不支援 temperature，AI SDK 每次呼叫都會警告；這不影響結果，關掉以免洗版。
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: {
  history: { type: "string" }, transcripts: { type: "string" }, golden: { type: "string" }, limit: { type: "string" },
  "staff-ids": { type: "string" }, "min-staff-tickets": { type: "string" }, "exclude-window": { type: "string" },
  holdout: { type: "string" }, concurrency: { type: "string" }, "holdout-only": { type: "boolean" }, "dry-run": { type: "boolean" },
  "no-images": { type: "boolean" }, "resume-from": { type: "string" }
} });
if (!args.history === !args.transcripts) {
  throw new Error("用法：pnpm ingest:history (--transcripts <資料夾> | --history <categorised.jsonl>) [--dry-run] [--limit N]");
}
// 明確指定的測試集必須讀得到；只有預設位置不存在時才視為沒有舊測試集。
const explicitGolden = args.golden ?? process.env.GOLDEN_SET_PATH;
let golden: GoldenExclusion | null = null;
if (explicitGolden) golden = goldenExclusion(await readFile(resolve(explicitGolden), "utf8"));
else {
  const source = await readFile(join(homedir(), "workspace/coffee-host-golden/golden_set.json"), "utf8").catch(() => null);
  golden = source === null ? null : goldenExclusion(source);
}
if (!golden) console.log("沒有舊的黃金測試集，改用保留測試集評估。");
const holdoutSize = Number.parseInt(args.holdout ?? "200", 10);
const holdoutPath = resolve(dirname(resolve(process.env.AGENT_DB_PATH || ".agent-data/agent.db")), "holdout.json");
const limit = args.limit ? Number.parseInt(args.limit, 10) : Number.POSITIVE_INFINITY;
let window: [number, number] | null = null;
if (args["exclude-window"]) {
  const [from, to] = args["exclude-window"].split(":").map(value => Date.parse(value));
  if (!from || !to || Number.isNaN(from) || Number.isNaN(to)) throw new Error("--exclude-window 格式為 YYYY-MM-DD:YYYY-MM-DD");
  window = [from, to + 86_400_000];
}

// ── 讀取 ──────────────────────────────────────────────────
let tickets: HistoryTicket[];
let staffIds: ReadonlySet<string> | null = null;
if (args.transcripts) {
  const directory = resolve(args.transcripts);
  const files = (await readdir(directory)).filter(name => /^transcript-\d+\.html$/u.test(name));
  const parsed: ParsedTranscript[] = [];
  for (const [index, name] of files.entries()) {
    const transcript = parseTranscriptHtml(`transcript-${/\d+/u.exec(name)?.[0] ?? name}`, await readFile(join(directory, name), "utf8"));
    if (transcript) parsed.push(transcript);
    if ((index + 1) % 500 === 0) console.log(`讀取 ${index + 1}/${files.length}`);
  }
  const staff = detectStaff(parsed, Number.parseInt(args["min-staff-tickets"] ?? "15", 10));
  for (const id of (args["staff-ids"] ?? "").split(",").map(value => value.trim()).filter(Boolean)) staff.add(id);
  const names = new Map<string, string>();
  for (const transcript of parsed) for (const [id, name] of Object.entries(transcript.names)) names.set(id, name);
  console.log(`判定為客服的帳號（${staff.size}）：${[...staff].map(id => `${names.get(id) ?? "?"}（${id}）`).join("、")}`);
  console.log("若有誤，用 --staff-ids 補上漏掉的客服，或調整 --min-staff-tickets。");
  staffIds = staff;
  tickets = parsed.map(transcript => historyFromTranscript(transcript, staff)).filter(ticket => ticket !== null);
} else {
  const lines = (await readFile(resolve(args.history ?? ""), "utf8")).split(/\r?\n/u);
  tickets = lines.map(parseHistoryLine).filter(ticket => ticket !== null);
}

// ── 排除黃金測試集 ─────────────────────────────────────────
const matchedGolden = new Set<string>();
let excluded = 0;
const kept: HistoryTicket[] = [];
for (const ticket of tickets) {
  const inWindow = window !== null && ticket.createdAt !== null && ticket.createdAt >= window[0] && ticket.createdAt < window[1];
  const hit = golden ? matchGolden(ticket, golden, grams(ticket.rawText)) : null;
  if (hit) matchedGolden.add(hit);
  if (hit || inWindow) excluded++;
  else kept.push(ticket);
}
console.log(`可解析 ${tickets.length} 張；排除 ${excluded} 張${golden ? `（比對到黃金題目 ${matchedGolden.size}/${golden.items.length}）` : ""}${window ? "（含日期區間）" : ""}。`);
if (golden && matchedGolden.size / golden.items.length < 0.9 && !window) {
  // 比對不到的黃金題目可能以不同文字存在於歷史中；寧可停下來也不學到測試答案。
  console.error("比對到的黃金題目少於 90%，無法確定已完全排除測試集。請加上 --exclude-window <測試集取樣期間>（例如 2026-08-01:2026-11-30）後重試。");
  process.exit(1);
}
// ── 保留測試集 ─────────────────────────────────────────────
const previous = await readFile(holdoutPath, "utf8").then(text => (JSON.parse(text) as { ids: string[] }).ids).catch(() => [] as string[]);
const holdout = selectHoldout(kept, holdoutSize, previous);
const held = new Set(holdout);
console.log(`保留測試集 ${holdout.length} 張（${previous.length ? "沿用" : "新建"}，${holdoutPath}），不會被學習。`);
const candidates = kept.filter(ticket => ticket.hasStaff && !held.has(ticket.id)).slice(0, limit);
console.log(`沒有真人客服回覆 ${kept.filter(ticket => !ticket.hasStaff).length} 張；本次處理 ${candidates.length} 張。`);
if (args["dry-run"]) process.exit(0);

// 正式執行前先存下名單，之後一律沿用，學過的客服單不會被換進測試集。
await mkdir(dirname(holdoutPath), { recursive: true });
await writeFile(holdoutPath, JSON.stringify({ createdAt: new Date().toISOString(), source: args.transcripts ? "transcripts" : "history", ids: holdout }, null, 1));
if (args["holdout-only"]) {
  console.log("已建立保留測試集，未學習任何客服單。可先執行 pnpm eval:holdout 取得匯入前的基準分數。");
  process.exit(0);
}

// ── 擷取經驗 ──────────────────────────────────────────────
const store = new AgentStore(resolve(process.env.AGENT_DB_PATH || ".agent-data/agent.db"));
let embedder: Embedder | undefined;
if (process.env.EMBEDDING_PROVIDER === "openai" && process.env.OPENAI_API_KEY) {
  const embeddings = new OpenAIEmbeddings(process.env);
  embedder = { embed: (texts, signal) => embeddings.embed([...texts], signal) };
}
const model = createAgentModel(process.env, process.env.LEARNING_MODEL_ID ? { modelId: process.env.LEARNING_MODEL_ID } : {});
const learner = new KnowledgeLearner({ store, model, ...(embedder ? { embedder } : {}) });

const counts = { learned: 0, pending: 0, skipped: 0, failed: 0, images: 0 };
// 看圖說明：IMAGE_MODEL_ID → LEARNING_MODEL_ID → 預設模型；同一張圖依內容雜湊只看一次。
const imageModelId = process.env.IMAGE_MODEL_ID || process.env.LEARNING_MODEL_ID;
const imageDescriber = createImageDescriber(imageModelId ? createAgentModel(process.env, { modelId: imageModelId }) : createAgentModel(process.env), store, "learning");
const imageLoader = withDataUrls();
// 已處理過的客服單（含模型判斷不學的）記在 ingest-processed.txt，中斷後重跑不會再送一次模型。
// --resume-from N：舊版沒有這份紀錄時，把前 N 張視為已處理（例如中斷前的進度）。
const processedPath = resolve(dirname(resolve(process.env.AGENT_DB_PATH || ".agent-data/agent.db")), "ingest-processed.txt");
const processed = new Set((await readFile(processedPath, "utf8").catch(() => "")).split(/\r?\n/u).filter(Boolean));
const resumeFrom = Math.min(candidates.length, Math.max(0, Number.parseInt(args["resume-from"] ?? "0", 10) || 0));
const assumed = candidates.slice(0, resumeFrom).map(ticket => ticket.id).filter(id => !processed.has(id));
if (assumed.length) {
  await appendFile(processedPath, assumed.map(id => `${id}\n`).join(""));
  for (const id of assumed) processed.add(id);
}
let done = 0;
let next = 0;
// 同時送出的模型請求數（--concurrency 或 AGENT_CONCURRENCY，預設 5）：看圖與擷取知識合計不超過這個數；每張客服單的來源不同，並行寫入不會衝突。
const concurrency = Math.max(1, Number.parseInt(args.concurrency ?? process.env.AGENT_CONCURRENCY ?? "5", 10));
const throttle = requestLimiter(concurrency);
const describer: ImageDescriber = { describe: (image, context, signal) => throttle(() => imageDescriber.describe(image, context, signal)) };

/** 限制同時進行的請求數。 */
function requestLimiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async task => {
    while (active >= max) await new Promise<void>(wake => waiting.push(wake));
    active++;
    try { return await task(); } finally {
      active--;
      waiting.shift()?.();
    }
  };
}
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < candidates.length) {
    const ticket = candidates[next++];
    if (!ticket) break;
    // 失敗時重試幾次：供應商偶爾會有暫時性錯誤。
    if (processed.has(ticket.id) || store.hasKnowledgeSource("history", ticket.id)) { counts.skipped++; done++; continue; }
    // 處理到這張時才帶圖重新解析（全部一起帶圖解析太耗記憶體），每張圖先由看圖模型寫成文字說明（不限張數，依內容快取）。
    let full: HistoryTicket = ticket;
    if (args.transcripts && !args["no-images"] && staffIds) {
      const source = await readFile(join(resolve(args.transcripts), `${ticket.id}.html`), "utf8").catch(() => null);
      const parsed = source ? parseTranscriptHtml(ticket.id, source, { images: true }) : null;
      const withImages = parsed ? historyFromTranscript(parsed, staffIds) : null;
      if (parsed && withImages?.images?.length) {
        const context = `客服單分類：${parsed.category ?? "未知"}；服務：${parsed.service ?? "未知"}`;
        const notes = await describeImages(withImages.images, context, imageLoader, describer);
        counts.images += notes.length;
        full = historyFromTranscript(parsed, staffIds, notes) ?? ticket;
      } else if (withImages) full = withImages;
    }
    let entry = undefined;
    for (let attempt = 0; attempt < 3 && entry === undefined; attempt++) {
      entry = await throttle(() => learner.fromHistoricalTicket(full.id, full.category, scrubPersonalData(full.text), AbortSignal.timeout(180_000), full.createdAt,
        full.service ?? null)).catch(() => undefined);
    }
    if (entry !== undefined) await appendFile(processedPath, `${ticket.id}\n`);
    if (entry === undefined) counts.failed++;
    else if (entry === null) counts.skipped++;
    else if (entry.status === "active") counts.learned++;
    else counts.pending++;
    done++;
    if (done % 10 === 0 || done === candidates.length) {
      console.log(`${done}/${candidates.length}：生效 ${counts.learned}、待擁有者批准 ${counts.pending}、略過 ${counts.skipped}、失敗 ${counts.failed}；看過圖片 ${counts.images} 張`);
    }
  }
}));
store.close();
// 匯入的知識沒有逐筆發通知；請在管理頻道檢視並撤銷不正確的條目。
console.log("完成。請用 `/ai 查看知識 知識來源:歷史客服單` 檢視匯入的知識並撤銷不正確的條目；待批准的用 `pnpm review:knowledge` 批次審核。");
