/**
 * 官方文件缺口報告（2026-12-18 擁有者要求）：把生效的知識（歷史客服單與真人回答學到的）和官方說明文件段落比對，
 * 相似度低的代表文件沒寫到；再把這些知識依相似度分群、請模型命名主題並判斷適不適合寫成給所有客戶看的文件。
 * 報告只寫到 .agent-data/docs-gap-report.md（不進版本庫，含知識摘錄）；文件本身寫在 Coffee-Host/docs。
 *
 * 用法：node --import tsx scripts/docs-gap-report.ts [--db .agent-data/agent.db] [--threshold 0.6] [--cluster 0.7] [--top 25]
 */
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { generateText, jsonSchema, Output } from "ai";
import { cosine, createAgentModel } from "@support-ai-agent/agent";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: { db: { type: "string" }, threshold: { type: "string" }, top: { type: "string" }, index: { type: "string" }, cluster: { type: "string" } } });
const clusterThreshold = Number(args.cluster ?? 0.7);
const threshold = Number(args.threshold ?? 0.6);
const top = Number(args.top ?? 25);

interface Entry { id: string; kind: string; title: string; body: string; scope: string | null; vector: number[]; docScore: number; docTitle: string }

const index = JSON.parse(await readFile(args.index ?? ".kb-index/passages.json", "utf8")) as { passages: { title: string; heading: string; source: string }[]; vectors: number[][] };
const db = new DatabaseSync(args.db ?? ".agent-data/agent.db", { readOnly: true });
// 擁有者教的內部規定不寫進公開文件；敏感（價格、退款、政策）的也排除，避免把舊價格寫上官網。
const rows = db.prepare(`SELECT id, kind, title, body, scope_kind, embedding FROM knowledge
  WHERE status = 'active' AND source != 'owner' AND sensitive = 0 AND embedding IS NOT NULL`).all() as Record<string, string | null>[];
const entries: Entry[] = [];
for (const row of rows) {
  let vector: number[];
  try { vector = JSON.parse(row.embedding!) as number[]; } catch { continue; }
  let best = -1, bestTitle = "";
  for (const [i, docVector] of index.vectors.entries()) {
    const score = cosine(vector, docVector);
    if (score > best) { best = score; bestTitle = `${index.passages[i]!.title}／${index.passages[i]!.heading}`; }
  }
  entries.push({ id: row.id!, kind: row.kind!, title: row.title!, body: row.body!, scope: row.scope_kind ?? null, vector, docScore: best, docTitle: bestTitle });
}
const gaps = entries.filter(entry => entry.docScore < threshold);
console.log(`生效知識 ${entries.length} 筆，和官方文件相似度低於 ${threshold} 的 ${gaps.length} 筆`);

// 依相似度貪婪分群：每筆找第一個中心相似度 ≥ clusterThreshold 的群，沒有就自成一群。
const clusters: { center: number[]; members: Entry[] }[] = [];
for (const entry of gaps) {
  const cluster = clusters.find(item => cosine(item.center, entry.vector) >= clusterThreshold);
  if (cluster) cluster.members.push(entry); else clusters.push({ center: entry.vector, members: [entry] });
}
const ranked = clusters.filter(cluster => cluster.members.length >= 3).sort((a, b) => b.members.length - a.members.length).slice(0, top);
console.log(`分成 ${clusters.length} 群，至少 3 筆的取前 ${ranked.length} 群命名`);

const model = createAgentModel(process.env);
const lines: string[] = [`# 官方文件缺口報告（${new Date().toISOString().slice(0, 10)}）`, "",
  `比對 ${entries.length} 筆生效知識（排除擁有者教的與價格、退款、政策等敏感知識）和 ${index.passages.length} 段官方文件；相似度低於 ${threshold} 的 ${gaps.length} 筆分成 ${clusters.length} 群，以下是至少 3 筆的前 ${ranked.length} 群。`, ""];
for (const [rank, cluster] of ranked.entries()) {
  const samples = cluster.members.slice(0, 12).map(member => `- ${member.title}：${member.body.replace(/\s+/gu, " ").slice(0, 220)}`).join("\n");
  const { output } = await generateText({ model, temperature: 0,
    system: "你在幫超大咖託管（Coffee Host，遊戲伺服器與主機託管）規劃官方說明文件。看一群客服單學到的知識，命名它們共同的主題，判斷適不適合寫成給所有客戶看的通用說明文件（不能只適用某個個案、不能是內部作業或要真人處理的事），並建議放在哪個分類。只用繁體中文。",
    prompt: `知識（共 ${cluster.members.length} 筆，以下是前 12 筆）：\n${samples}\n\n官方文件裡最接近的段落：${cluster.members[0]!.docTitle}`,
    output: Output.object({ schema: jsonSchema<{ topic: string; suitable: boolean; reason: string; category: string; outline: string[] }>({ type: "object", properties: {
      topic: { type: "string" }, suitable: { type: "boolean" }, reason: { type: "string" },
      category: { type: "string", description: "建議分類：debug（問題排查）、panel（控制面板操作）、practice（實作與設定）、store（商店與帳務）、other" },
      outline: { type: "array", items: { type: "string" }, description: "適合的話，文件的小標題（3～6 個）" } }, required: ["topic", "suitable", "reason", "category", "outline"], additionalProperties: false }) }),
    providerOptions: { openai: { store: false } } });
  console.log(`${rank + 1}. ${output.topic}（${cluster.members.length} 筆）${output.suitable ? "✅" : "—"}`);
  lines.push(`## ${rank + 1}. ${output.topic}（${cluster.members.length} 筆）${output.suitable ? "：適合寫成文件" : "：不適合"}`, "",
    `- 建議分類：${output.category}`, `- 判斷：${output.reason}`, `- 官方文件最接近：${cluster.members[0]!.docTitle}（相似度 ${cluster.members[0]!.docScore.toFixed(2)}）`,
    ...(output.suitable && output.outline.length ? [`- 建議小標題：${output.outline.join("、")}`] : []), "", "代表知識：", "",
    ...cluster.members.slice(0, 6).map(member => `- ${member.title}`), "");
}
await writeFile(".agent-data/docs-gap-report.md", lines.join("\n"));
console.log("報告：.agent-data/docs-gap-report.md");
