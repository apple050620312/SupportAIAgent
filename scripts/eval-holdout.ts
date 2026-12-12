/**
 * 用保留測試集評估新代理：每題只給客戶在真人回覆前說的話，看 AI 的第一個回應，再由評審模型對照真人客服的實際處理評分。
 *
 * 用法：pnpm eval:holdout [--transcripts transcripts] [--limit N] [--concurrency N，預設 AGENT_CONCURRENCY 或 3] [--staff-ids id,id] [--no-account] [--no-images] [--rerun-errors <結果檔>]
 * 需要先執行過 ingest-history（產生 .agent-data/holdout.json），或用 --holdout <檔案> 指定。
 * 歷史客服單沒有當時的帳戶狀態：預設由模擬器依真人客服的處理推測工具結果（--no-account 則不提供帳戶工具）。
 * 客戶附的圖片會一起交給代理（--no-images 關閉）。結果分「文件可回答」與「需要帳戶狀態」兩類。
 * --rerun-errors 只重跑上次結果中因逾時或限流而失敗的題目，並與其餘結果合併計分。
 * 結果寫入 eval-results/（不進版控，內含客戶對話）。
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { generateText, Output } from "ai";
import {
  CombinedRetriever, LearnedKnowledgeRetriever, SupportAgent, createAgentModel, createGroundingChecker, scrubPersonalData, type Embedder, type KnowledgeRetriever, createImageDescriber } from "@support-ai-agent/agent";
import { AgentStore, type TicketRecord, type TranscriptMessage } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { agentPaths } from "./lib/agent-setup.js";
import { docsRetriever, loadDocPages } from "./lib/agent-services.js";
import { JUDGE_SYSTEM, JUDGMENT_SCHEMA, SIMULATOR_SYSTEM, buildCase, dataUrlImageLoader, simulatedTools, simulatorPrompt, describeDecision, judgePrompt, summarizeResults, type CaseResult, type HoldoutCase } from "./lib/holdout-eval.js";
import { detectStaff, parseTranscriptHtml, type ParsedTranscript } from "./lib/transcript-html.js";
import { loadTicketKnowledge } from "./lib/ticket-support-setup.js";

// 推理模型不支援 temperature，AI SDK 每次呼叫都會警告；這不影響結果，關掉以免洗版。
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: {
  transcripts: { type: "string" }, holdout: { type: "string" }, limit: { type: "string" }, concurrency: { type: "string" },
  "staff-ids": { type: "string" }, "min-staff-tickets": { type: "string" },
  "no-account": { type: "boolean", default: false }, "no-images": { type: "boolean", default: false },
  "rerun-errors": { type: "string" }
} });
const env = process.env;
const paths = agentPaths(env);
const holdoutPath = resolve(args.holdout ?? join(dirname(paths.dbPath), "holdout.json"));
const holdoutIds = (JSON.parse(await readFile(holdoutPath, "utf8").catch(() => {
  throw new Error(`找不到保留測試集 ${holdoutPath}；請先執行 pnpm ingest:history（或用 --holdout 指定）`);
})) as { ids: string[] }).ids;

// ── 建立考題 ──────────────────────────────────────────────
const directory = resolve(args.transcripts ?? "transcripts");
const files = (await readdir(directory)).filter(name => /^transcript-\d+\.html$/u.test(name));
const parsed: ParsedTranscript[] = [];
for (const name of files) {
  const transcript = parseTranscriptHtml(`transcript-${/\d+/u.exec(name)?.[0] ?? name}`, await readFile(join(directory, name), "utf8"));
  if (transcript) parsed.push(transcript);
}
// 客服判定要看全部紀錄，與匯入時一致。
const staff = detectStaff(parsed, Number.parseInt(args["min-staff-tickets"] ?? "15", 10));
for (const id of (args["staff-ids"] ?? "").split(",").map(value => value.trim()).filter(Boolean)) staff.add(id);
const byId = new Map(parsed.map(transcript => [transcript.id, transcript]));
// 考題要帶圖片時，只重新解析保留測試集那幾張（全部帶圖解析太耗記憶體）。
if (!args["no-images"]) {
  for (const id of holdoutIds) {
    if (!byId.has(id)) continue;
    const withImages = parseTranscriptHtml(id, await readFile(join(directory, `${id}.html`), "utf8"), { images: true });
    if (withImages) byId.set(id, withImages);
  }
}
const allCases = holdoutIds.map(id => byId.get(id)).filter(transcript => transcript !== undefined)
  .map(transcript => buildCase(transcript, staff)).filter(item => item !== null)
  .slice(0, args.limit ? Number.parseInt(args.limit, 10) : undefined);
// 重跑上次失敗的題目：沿用其餘已有結果。
const previous: CaseResult[] = args["rerun-errors"]
  ? (JSON.parse(await readFile(resolve(args["rerun-errors"]), "utf8")) as { results: CaseResult[] }).results.filter(result => result.decision !== "error")
  : [];
const done = new Set(previous.map(result => result.id));
const cases = allCases.filter(item => !done.has(item.id));
if (previous.length) console.log(`沿用上次 ${previous.length} 題結果，重跑 ${cases.length} 題。`);

console.log(`保留測試集 ${holdoutIds.length} 張，可出題 ${cases.length} 題（其餘缺少客服回覆前的客戶訊息）。`);

// ── 汙染檢查：保留測試集不可出現在學到的知識來源裡 ─────────────────
const store = new AgentStore(paths.dbPath);
const leaked = holdoutIds.filter(id => store.hasKnowledgeSource("history", id));
if (leaked.length) throw new Error(`保留測試集有 ${leaked.length} 張已被學習（例如 ${leaked[0]}），評估結果無效`);

// ── 代理與評審 ─────────────────────────────────────────────
let embedder: Embedder | undefined;
if (env.EMBEDDING_PROVIDER === "openai" && env.OPENAI_API_KEY) {
  const embeddings = new OpenAIEmbeddings(env);
  embedder = { embed: (texts, signal) => embeddings.embed([...texts], signal) };
}
let docs: KnowledgeRetriever | undefined;
if (paths.knowledgeRoot) {
  try { docs = docsRetriever(await loadTicketKnowledge(paths.knowledgeRoot, env)); } catch { console.warn("文件知識庫無法載入，只使用學到的知識"); }
}
const knowledge = new CombinedRetriever(docs, new LearnedKnowledgeRetriever(store, embedder));
const docPages = docs ? await loadDocPages(resolve(env.KB_INDEX_PATH || ".kb-index/passages.json")).catch(() => []) : [];
// 與正式環境一致：啟用依據檢查。
const agentModel = createAgentModel(env);
const agent = new SupportAgent({ model: agentModel, grounding: createGroundingChecker(agentModel), maxSteps: 12, docPages,
  // 模擬帳戶工具每次都要多呼叫一次模型，比正式環境慢，給較長時間。
  timeoutMs: 300_000,
  // 與正式環境一致：圖片先寫成文字說明（快取在資料庫），最新一批另附原圖。
  ...(args["no-images"] ? {} : { images: dataUrlImageLoader(),
    describer: createImageDescriber(env.IMAGE_MODEL_ID || env.LEARNING_MODEL_ID ? createAgentModel(env, { modelId: (env.IMAGE_MODEL_ID || env.LEARNING_MODEL_ID)! }) : agentModel, store, "ticket") }) });
// 評審預設用不同的模型，避免自己評自己。
const judge = createAgentModel(env, { modelId: env.JUDGE_MODEL_ID || "gpt-6.1-sol" });
const simulatorModel = env.SIMULATOR_MODEL_ID ? createAgentModel(env, { modelId: env.SIMULATOR_MODEL_ID }) : judge;
const withAccount = !args["no-account"];
console.log(`文件知識 ${docs ? "已載入" : "無"}；學到的知識 ${store.activeKnowledge().length} 筆；嵌入 ${embedder ? "有" : "無"}`);

async function retry<T>(task: () => Promise<T>, attempts = 6): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await task(); } catch (error) {
      last = error;
      // 限流或暫時無法服務時，等一下再試（等待時間逐次拉長，最多一分鐘）。
      if (attempt < attempts - 1) await new Promise(wake => setTimeout(wake, Math.min(60_000, 10_000 * (attempt + 1))));
    }
  }
  throw last;
}

async function evaluate(item: HoldoutCase): Promise<CaseResult> {
  const start = item.question[0]?.at ?? Date.now();
  const ticket: TicketRecord = { channelId: `eval:${item.id}`, guildId: "eval", customerId: item.customerId, categoryId: null,
    categoryLabel: item.category, state: "AI_ACTIVE", revision: 0, mode: "test", serviceRef: null, serviceLabel: item.service ?? null, reviewThreadId: null,
    // 模擬客戶已同意唯讀查看，讓代理能查日誌與檔案；操作請求照常只記錄不執行。
    permissionMode: withAccount ? "read_only" : null, closeRequestedAt: null, closeReminders: 0, closeRemindedAt: null,
    createdAt: start, updatedAt: start };
  const transcript: TranscriptMessage[] = item.question.map((line, index) => ({ id: `${item.id}-${index}`, channelId: ticket.channelId,
    authorId: item.customerId, role: "customer", content: scrubPersonalData(line.text), createdAt: line.at || start, delivered: true,
    ...(line.images?.length ? { images: line.images } : {}) }));
  // AI 查到的（模擬）帳戶資料也給評審看，AI 引用查到的狀態不會被誤判成捏造。
  const lookups: string[] = [];
  const simulated = withAccount ? simulatedTools(async (tool, toolArgs) => {
    const { output } = await retry(() => generateText({ model: simulatorModel, system: SIMULATOR_SYSTEM, prompt: scrubPersonalData(simulatorPrompt(item, tool, toolArgs)),
      output: Output.json(), providerOptions: { openai: { store: false } }, abortSignal: AbortSignal.timeout(120_000) }));
    lookups.push(`${tool} ${JSON.stringify(toolArgs)} → ${JSON.stringify(output).slice(0, 1500)}`);
    return output;
  }) : null;
  try {
    const result = await retry(() => agent.run({ ticket, transcript, tools: simulated, knowledge,
      ...(simulated ? {} : { accountUnavailableReason: "這是離線評估，無法查詢帳戶。需要帳戶資料或操作時，照正常流程追問客戶或問真人。" }) }));
    const { output } = await retry(() => generateText({ model: judge, system: JUDGE_SYSTEM, temperature: 0,
      prompt: scrubPersonalData(judgePrompt(item, result.decision, lookups)), output: Output.object({ schema: JUDGMENT_SCHEMA }),
      providerOptions: { openai: { store: false } }, abortSignal: AbortSignal.timeout(180_000) }));
    return { id: item.id, category: item.category, decision: result.decision.type, judgment: output,
      answer: describeDecision(result.decision), toolCalls: result.toolCalls.map(call => call.name) };
  } catch (error) {
    return { id: item.id, category: item.category, decision: "error", judgment: null, answer: "", toolCalls: [],
      error: error instanceof Error ? error.message.slice(0, 300) : String(error) };
  }
}

const results: CaseResult[] = [...previous];
const concurrency = Math.max(1, Number.parseInt(args.concurrency ?? env.AGENT_CONCURRENCY ?? "3", 10));
let next = 0;
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < cases.length) {
    const item = cases[next++];
    if (!item) break;
    const started = Date.now();
    const result = await evaluate(item);
    results.push(result);
    // 每題一行：題目、代理的決定、評審結果、耗時與目前的累計分數；出錯時印出原因。
    const verdict = result.judgment?.verdict ?? "錯誤";
    const done = results.filter(entry => entry.judgment);
    const good = done.filter(entry => ["correct", "appropriate_escalation"].includes(entry.judgment!.verdict)).length;
    const rate = done.length ? Math.round(good / done.length * 100) : 0;
    console.log(`${results.length}/${allCases.length} | ${item.id} | ${result.decision} → ${verdict} | ${Math.round((Date.now() - started) / 1000)} 秒 | 目前好結果 ${rate}%（${good}/${done.length}，錯誤 ${results.length - done.length}）`
      + (result.error ? ` | 錯誤原因：${result.error.slice(0, 160)}` : ""));
  }
}));

const summary = summarizeResults(results);
const output = resolve("eval-results", `holdout-${new Date().toISOString().replace(/[:.]/gu, "-")}.json`);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify({ createdAt: new Date().toISOString(), model: env.MODEL_ID ?? null, account: withAccount, images: !args["no-images"], judge: env.JUDGE_MODEL_ID || "gpt-6.1-sol",
  knowledge: store.activeKnowledge().length, summary, results }, null, 1));
store.close();

const percent = (value: number | null) => value === null ? "—" : `${Math.round(value * 100)}%`;
const line = (label: string, bucket: ReturnType<typeof summarizeResults>["overall"]) =>
  `${label}：${bucket.n} 題，好結果 ${percent(bucket.goodRate)}（答對 ${bucket.correct}、部分 ${bucket.partial}、錯 ${bucket.wrong}、正確轉真人 ${bucket.appropriateEscalation}、不必要轉真人 ${bucket.unnecessaryEscalation}、錯誤 ${bucket.errors}）`;
console.log(line("整體", summary.overall));
console.log(line("文件可回答", summary.docsAnswerable));
console.log(line("需要帳戶狀態", summary.needsAccount));
for (const [category, bucket] of Object.entries(summary.byCategory)) console.log(line(`  ${category}`, bucket));
console.log(`詳細結果：${output}`);
