/**
 * 看圖重新擷取歷史客服單的知識，結果全部交給擁有者在審核網頁（pnpm review:knowledge）重新審核。
 * 用法：pnpm reextract:images --transcripts transcripts [--concurrency 5] [--limit N]
 *
 * - 只處理含圖片、有真人客服回覆、且不在保留測試集內的客服單。
 * - 原本有知識的單：新結果成為「看圖新版」，批准才取代舊版；看圖後判斷不該學時提出「建議下架」。
 *   舊知識在審核前照常使用，不會因為重新擷取而消失。
 * - 原本略過的單：新結果以全新條目待審。
 * - 可中斷後重跑，已處理過的單會跳過。
 */
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { KnowledgeLearner, createAgentModel, scrubPersonalData, type Embedder } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { historyFromTranscript } from "./lib/history-ingest.js";
import { detectStaff, parseTranscriptHtml, type ParsedTranscript } from "./lib/transcript-html.js";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: {
  transcripts: { type: "string" }, concurrency: { type: "string" }, limit: { type: "string" },
  "min-staff-tickets": { type: "string" }, "staff-ids": { type: "string" }
} });
if (!args.transcripts) {
  console.error("請用 --transcripts 指定 Discord 客服單匯出資料夾。");
  process.exit(1);
}
const directory = resolve(args.transcripts);
const dbPath = resolve(process.env.AGENT_DB_PATH || ".agent-data/agent.db");
const holdout = new Set(await readFile(join(dirname(dbPath), "holdout.json"), "utf8")
  .then(text => (JSON.parse(text) as { ids: string[] }).ids)
  .catch(() => { console.error("找不到保留測試集名單（holdout.json），請先執行 pnpm ingest:history。"); process.exit(1); }));

// 先只讀文字判定客服帳號（與匯入時相同），再記下含圖片的客服單。
const files = (await readdir(directory)).filter(name => /^transcript-\d+\.html$/u.test(name));
const parsed: ParsedTranscript[] = [];
const withImages: string[] = [];
for (const [index, name] of files.entries()) {
  const source = await readFile(join(directory, name), "utf8");
  const transcript = parseTranscriptHtml(name.replace(/\.html$/u, ""), source);
  if (!transcript) continue;
  parsed.push(transcript);
  if (source.includes("data:image/") && !holdout.has(transcript.id)) withImages.push(transcript.id);
  if ((index + 1) % 1_000 === 0) console.log(`讀取 ${index + 1}/${files.length}`);
}
const staff = detectStaff(parsed, Number.parseInt(args["min-staff-tickets"] ?? "15", 10));
for (const id of (args["staff-ids"] ?? "").split(",").map(value => value.trim()).filter(Boolean)) staff.add(id);
parsed.length = 0;
const targets = withImages.slice(0, args.limit ? Number.parseInt(args.limit, 10) : undefined);
console.log(`含圖片的客服單 ${withImages.length} 張（已排除保留測試集），本次處理 ${targets.length} 張。`);

const store = new AgentStore(dbPath);
let embedder: Embedder | undefined;
if (process.env.EMBEDDING_PROVIDER === "openai" && process.env.OPENAI_API_KEY) {
  const embeddings = new OpenAIEmbeddings(process.env);
  embedder = { embed: (texts, signal) => embeddings.embed([...texts], signal) };
}
const model = createAgentModel(process.env, process.env.LEARNING_MODEL_ID ? { modelId: process.env.LEARNING_MODEL_ID } : {});
const learner = new KnowledgeLearner({ store, model, ...(embedder ? { embedder } : {}) });

const counts = { replaced: 0, added: 0, retire: 0, skipped: 0, done: 0, noStaff: 0, failed: 0 };
let finished = 0;
let next = 0;
const concurrency = Math.max(1, Number.parseInt(args.concurrency ?? process.env.AGENT_CONCURRENCY ?? "5", 10));
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < targets.length) {
    const id = targets[next++]!;
    const transcript = parseTranscriptHtml(id, await readFile(join(directory, `${id}.html`), "utf8"), { images: true });
    const ticket = transcript ? historyFromTranscript(transcript, staff) : null;
    if (!ticket?.hasStaff || !ticket.images?.length) counts.noStaff++;
    else {
      let result = undefined;
      for (let attempt = 0; attempt < 3 && result === undefined; attempt++) {
        result = await learner.reextractHistoricalTicket(ticket.id, ticket.category, scrubPersonalData(ticket.text), ticket.images,
          ticket.createdAt, AbortSignal.timeout(180_000)).catch(() => undefined);
      }
      if (result === undefined) counts.failed++;
      else if (result === "done") counts.done++;
      else if (result === null) counts.skipped++;
      else if (result.retire) counts.retire++;
      else if (result.replaces) counts.replaced++;
      else counts.added++;
    }
    finished++;
    if (finished % 20 === 0 || finished === targets.length) {
      console.log(`${finished}/${targets.length}：看圖新版 ${counts.replaced}、全新 ${counts.added}、建議下架 ${counts.retire}、仍不學 ${counts.skipped}、`
        + `先前已處理 ${counts.done}、無客服回覆 ${counts.noStaff}、失敗 ${counts.failed}`);
    }
  }
}));
store.close();
console.log("完成。請執行 pnpm review:knowledge 重新審核。");
