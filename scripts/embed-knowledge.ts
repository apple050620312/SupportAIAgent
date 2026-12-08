/**
 * 替還沒有嵌入向量的知識補建向量（例如設定 OpenAI 金鑰之前學到的知識）。
 * 用法：pnpm embed:knowledge
 * 需要 EMBEDDING_PROVIDER=openai 與 OPENAI_API_KEY（只用官方 OpenAI）。
 */
import { knowledgeText } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { agentPaths } from "./lib/agent-setup.js";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const embeddings = new OpenAIEmbeddings(process.env);
const store = new AgentStore(agentPaths(process.env).dbPath);
const entries = store.knowledgeWithoutEmbedding();
console.log(`需要補建向量：${entries.length} 筆（模型 ${embeddings.model}）`);
const BATCH = 100;
let done = 0; let failed = 0;
for (let start = 0; start < entries.length; start += BATCH) {
  const batch = entries.slice(start, start + BATCH);
  let vectors: number[][] | undefined;
  for (let attempt = 0; attempt < 3 && !vectors; attempt++) {
    vectors = await embeddings.embed(batch.map(entry => knowledgeText(entry).slice(0, 6_000))).catch(() => undefined);
  }
  if (!vectors) { failed += batch.length; continue; }
  batch.forEach((entry, index) => store.setKnowledgeEmbedding(entry.id, vectors[index]!));
  done += batch.length;
  console.log(`${done + failed}/${entries.length}`);
}
store.close();
console.log(`完成：補建 ${done}，失敗 ${failed}`);
if (failed) process.exitCode = 1;
