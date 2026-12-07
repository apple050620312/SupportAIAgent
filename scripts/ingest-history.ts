/**
 * 把歷史客服單整理成代理可檢索的經驗（ADR 0011）。
 * 用法：pnpm ingest:history --history <categorised.jsonl> [--golden <golden_set.json>] [--limit N] [--dry-run]
 * 黃金測試集一律排除；讀不到測試集時拒絕執行。原始資料不進 repo。
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { KnowledgeLearner, createAgentModel, type Embedder } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { goldenExclusion, isGolden, parseHistoryLine } from "./lib/history-ingest.js";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: {
  history: { type: "string" }, golden: { type: "string" }, limit: { type: "string" }, "dry-run": { type: "boolean" }
} });
if (!args.history) throw new Error("用法：pnpm ingest:history --history <categorised.jsonl> [--golden <golden_set.json>] [--limit N] [--dry-run]");
const goldenPath = resolve(args.golden ?? process.env.GOLDEN_SET_PATH ?? join(homedir(), "workspace/coffee-host-golden/golden_set.json"));
const golden = goldenExclusion(await readFile(goldenPath, "utf8"));
const limit = args.limit ? Number.parseInt(args.limit, 10) : Number.POSITIVE_INFINITY;

const lines = (await readFile(resolve(args.history), "utf8")).split(/\r?\n/u);
const tickets = lines.map(parseHistoryLine).filter(ticket => ticket !== null);
const excluded = tickets.filter(ticket => isGolden(ticket, golden));
const candidates = tickets.filter(ticket => !isGolden(ticket, golden) && ticket.hasStaff).slice(0, limit);
console.log(`歷史紀錄 ${lines.filter(line => line.trim()).length} 行，可解析 ${tickets.length} 張；排除黃金測試集 ${excluded.length} 張；` +
  `沒有客服回覆 ${tickets.filter(ticket => !ticket.hasStaff).length} 張；本次處理 ${candidates.length} 張。`);
if (args["dry-run"]) process.exit(0);

const store = new AgentStore(resolve(process.env.AGENT_DB_PATH || ".agent-data/agent.db"));
let embedder: Embedder | undefined;
if (process.env.EMBEDDING_PROVIDER === "openai" && process.env.OPENAI_API_KEY) {
  const embeddings = new OpenAIEmbeddings(process.env);
  embedder = { embed: (texts, signal) => embeddings.embed([...texts], signal) };
}
const model = createAgentModel(process.env, process.env.LEARNING_MODEL_ID ? { modelId: process.env.LEARNING_MODEL_ID } : {});
const learner = new KnowledgeLearner({ store, model, ...(embedder ? { embedder } : {}) });

const counts = { learned: 0, pending: 0, skipped: 0, failed: 0 };
for (const [index, ticket] of candidates.entries()) {
  // 失敗時重試幾次：供應商偶爾會有暫時性錯誤。
  let entry = undefined;
  for (let attempt = 0; attempt < 3 && entry === undefined; attempt++) {
    entry = await learner.fromHistoricalTicket(ticket.id, ticket.category, ticket.text, AbortSignal.timeout(120_000))
      .catch(() => undefined);
  }
  if (entry === undefined) counts.failed++;
  else if (entry === null) counts.skipped++;
  else if (entry.status === "active") counts.learned++;
  else counts.pending++;
  if ((index + 1) % 10 === 0 || index + 1 === candidates.length) {
    console.log(`${index + 1}/${candidates.length}：生效 ${counts.learned}、待擁有者批准 ${counts.pending}、略過 ${counts.skipped}、失敗 ${counts.failed}`);
  }
}
store.close();
// 匯入的知識沒有逐筆發通知；請在管理頻道檢視並撤銷不正確的條目。
console.log("完成。請在管理頻道輸入 `!ai 知識 history` 檢視匯入的知識，用 `!ai 撤銷 <ID>` 移除不正確的條目。");
