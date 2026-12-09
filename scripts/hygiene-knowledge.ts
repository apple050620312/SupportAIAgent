/**
 * 整理已生效的知識：找出重複或互相矛盾的知識（以較新的為準），統計可能過時的價格與政策。
 * 用法：pnpm hygiene:knowledge [--dry-run] [--limit 200] [--concurrency N，預設 AGENT_CONCURRENCY]
 *
 * - 一般知識（非敏感、非擁有者教的）較舊的那筆直接下架，下架名單寫到 .agent-data/hygiene-revoked-<時間>.json 以便還原。
 * - 敏感或擁有者教的知識不自動下架，改成「建議下架」交給擁有者在 pnpm review:knowledge 審核。
 * - 只比較嵌入向量相似的知識（相似度 ≥ 0.88），由模型判斷是否真的重複或矛盾，不確定時保留。
 */
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { parseArgs } from "node:util";
import { NEAR_SIMILARITY, createAgentModel, createKnowledgeJudge, isStaleSensitive, proposeRetire, sameScope, scopeOf, similarity } from "@support-ai-agent/agent";
import { AgentStore, type KnowledgeEntry } from "@support-ai-agent/store";
import { agentPaths } from "./lib/agent-setup.js";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values } = parseArgs({ options: { "dry-run": { type: "boolean", default: false }, limit: { type: "string" }, concurrency: { type: "string" } } });
const dryRun = values["dry-run"];
const env = process.env;
const dbPath = agentPaths(env).dbPath;
const store = new AgentStore(dbPath);
const judge = createKnowledgeJudge(env.LEARNING_MODEL_ID ? createAgentModel(env, { modelId: env.LEARNING_MODEL_ID }) : createAgentModel(env));

const active = store.activeKnowledge().filter(entry => !entry.retire);
console.log(`生效知識 ${active.length} 筆，其中有向量 ${active.filter(entry => entry.embedding).length} 筆`);
console.log(`超過一年的價格／政策知識（檢索時會提醒可能過時）：${active.filter(entry => isStaleSensitive(entry)).length} 筆`);

// 每筆舊知識只和「最像它的一筆較新知識」比較，避免同一筆被重複判斷。
const pairs: { older: KnowledgeEntry; newer: KnowledgeEntry; similarity: number }[] = [];
const withVectors = active.filter(entry => entry.embedding);
for (const older of withVectors) {
  let best: { newer: KnowledgeEntry; similarity: number } | undefined;
  for (const newer of withVectors) {
    if (newer.id === older.id || newer.createdAt < older.createdAt || (newer.createdAt === older.createdAt && newer.id < older.id)) continue;
    // 不同服務範圍的知識各自成立，不互相比較。
    if (!sameScope(scopeOf(older), scopeOf(newer))) continue;
    const value = similarity(older, newer);
    if (value >= NEAR_SIMILARITY && (!best || value > best.similarity)) best = { newer, similarity: value };
  }
  if (best) pairs.push({ older, ...best });
}
pairs.sort((left, right) => right.similarity - left.similarity);
const limit = values.limit ? Number(values.limit) : pairs.length;
const todo = pairs.slice(0, limit);
console.log(`相似的知識組合 ${pairs.length} 組，這次判斷 ${todo.length} 組${dryRun ? "（只試算，不修改）" : ""}`);

const counts = { duplicate: 0, conflict: 0, distinct: 0, revoked: 0, proposed: 0, failed: 0 };
const revoked: { id: string; title: string; relation: string; newer: string; reason: string }[] = [];
let next = 0; let done = 0;
async function worker(): Promise<void> {
  while (next < todo.length) {
    const { older, newer } = todo[next++]!;
    const verdict = await judge(newer, older).catch(() => null);
    done++;
    if (!verdict) { counts.failed++; continue; }
    counts[verdict.relation]++;
    if (verdict.relation !== "distinct" && !dryRun) {
      // 前面的判斷可能已經把其中一筆下架。
      if (store.getKnowledge(older.id)?.status !== "active" || store.getKnowledge(newer.id)?.status !== "active") continue;
      if (!older.sensitive && older.source !== "owner") {
        store.decideKnowledge(older.id, ["active"], "revoked", `auto:hygiene-${verdict.relation}`);
        store.logEvent("knowledge_revoked", null, { knowledgeId: older.id, reason: verdict.relation, by: newer.id, detail: verdict.reason });
        revoked.push({ id: older.id, title: older.title, relation: verdict.relation, newer: newer.id, reason: verdict.reason });
        counts.revoked++;
      } else if (!store.hasKnowledgeSource(older.source, `hygiene:${older.id}`) && proposeRetire(store, older, newer, verdict.relation, verdict.reason)) {
        counts.proposed++;
      }
    }
    if (done % 50 === 0) console.log(`${done}/${todo.length}：重複 ${counts.duplicate}、矛盾 ${counts.conflict}、不同 ${counts.distinct}`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, Number.parseInt(values.concurrency ?? process.env.AGENT_CONCURRENCY ?? "3", 10) || 3) }, () => worker()));
if (revoked.length) {
  const file = join(dirname(dbPath), `hygiene-revoked-${new Date().toISOString().replace(/[:.]/gu, "-")}.json`);
  writeFileSync(file, JSON.stringify(revoked, null, 2));
  console.log(`下架名單：${file}`);
}
store.close();
console.log(`完成：重複 ${counts.duplicate}、矛盾 ${counts.conflict}、不同 ${counts.distinct}、判斷失敗 ${counts.failed}；` +
  `自動下架 ${counts.revoked}、建議擁有者下架 ${counts.proposed}`);
