/**
 * 擁有者批次審核「待批准」知識（價格、退款、政策類）的本機網頁；也可切到「生效中」檢查並下架已生效的知識。
 * 用法：pnpm review:knowledge [--port 8787]，開啟終端機印出的網址（含一次性存取碼）。
 * 只聽 127.0.0.1；在遠端伺服器上請用 SSH 通道（ssh -L 8787:127.0.0.1:8787 主機）開啟。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { parseArgs } from "node:util";
import { knowledgeText } from "@support-ai-agent/agent";
import { AgentStore, type KnowledgeEntry } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { agentPaths } from "./lib/agent-setup.js";
import { REVIEW_PAGE } from "./lib/review-page.js";

for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}
const { values: args } = parseArgs({ options: { port: { type: "string" } } });
const env = process.env;
const port = Number.parseInt(args.port ?? "8787", 10);
const store = new AgentStore(agentPaths(env).dbPath);
const reviewer = env.AGENT_OWNER_USER_ID || env.TEACHING_OWNER_USER_ID || "owner";
const embeddings = env.EMBEDDING_PROVIDER === "openai" && env.OPENAI_API_KEY ? new OpenAIEmbeddings(env) : undefined;
const token = randomBytes(24).toString("base64url");

const STATUS_TEXT: Readonly<Record<KnowledgeEntry["status"], string>> = { active: "生效中", pending_owner: "待批准", revoked: "已撤銷", rejected: "已拒絕" };

function view(entry: KnowledgeEntry) {
  const old = entry.replaces ? store.getKnowledge(entry.replaces) : null;
  return { id: entry.id, kind: entry.kind, title: entry.title, body: entry.body, tags: entry.tags, source: entry.source,
    date: new Date(entry.createdAt).toISOString().slice(0, 10), retire: entry.retire, sensitive: entry.sensitive,
    scope: entry.scopeLine ?? entry.scopeKind ?? "全部服務",
    replaces: old ? { id: old.id, title: old.title, body: old.body, status: STATUS_TEXT[old.status] } : null };
}

/** 待批准清單；已有待批准新版本的舊條目不另外列出（由新版本一起決定）。 */
function pendingViews() {
  const pending = store.listKnowledge("pending_owner", 100_000);
  const superseded = new Set(pending.map(entry => entry.replaces).filter(Boolean));
  return pending.filter(entry => !superseded.has(entry.id)).map(view);
}

function send(response: ServerResponse, status: number, body: string, type = "application/json; charset=utf-8") {
  response.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'", "referrer-policy": "no-referrer" });
  response.end(body);
}

function authorized(request: IncomingMessage, url: URL): boolean {
  // 擋下 DNS rebinding：只接受本機主機名稱。
  if (request.headers.host !== `127.0.0.1:${port}` && request.headers.host !== `localhost:${port}`) return false;
  const given = Buffer.from(url.searchParams.get("t") ?? request.headers["x-review-token"]?.toString() ?? "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  // 只接受 JSON：跨站表單無法在沒有預檢的情況下送出這種內容。
  if (!request.headers["content-type"]?.startsWith("application/json")) throw new Error("content-type");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function reembed(entry: KnowledgeEntry): Promise<void> {
  if (!embeddings) return;
  const vector = await embeddings.embed([knowledgeText(entry)]).then(vectors => vectors[0]).catch(() => undefined);
  if (vector) store.setKnowledgeEmbedding(entry.id, vector);
}

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (!authorized(request, url)) return send(response, 403, JSON.stringify({ error: "forbidden" }));
    if (request.method === "GET" && url.pathname === "/") return send(response, 200, REVIEW_PAGE, "text/html; charset=utf-8");
    if (request.method === "GET" && url.pathname === "/api/pending") {
      return send(response, 200, JSON.stringify(pendingViews()));
    }
    if (request.method === "GET" && url.pathname === "/api/active") {
      return send(response, 200, JSON.stringify(store.listKnowledge("active", 100_000).map(view)));
    }
    if (request.method === "POST" && url.pathname === "/api/revoke") {
      const body = await readJson(request) as { ids?: unknown };
      if (!Array.isArray(body.ids)) return send(response, 400, JSON.stringify({ error: "bad request" }));
      let changed = 0;
      for (const id of body.ids.filter((value): value is string => typeof value === "string").slice(0, 5_000)) {
        if (!store.decideKnowledge(id, ["active"], "revoked", reviewer)) continue;
        changed++;
        store.logEvent("knowledge_revoked", null, { knowledgeId: id, via: "review_page" });
      }
      return send(response, 200, JSON.stringify({ changed }));
    }
    if (request.method === "POST" && url.pathname === "/api/decide") {
      const body = await readJson(request) as { ids?: unknown; decision?: unknown };
      if (!Array.isArray(body.ids) || (body.decision !== "approve" && body.decision !== "reject")) return send(response, 400, JSON.stringify({ error: "bad request" }));
      const decision = body.decision;
      let changed = 0;
      for (const id of body.ids.filter((value): value is string => typeof value === "string").slice(0, 5_000)) {
        const entry = store.reviewKnowledge(id, decision, reviewer);
        if (!entry) continue;
        changed++;
        store.logEvent(decision === "approve" ? "knowledge_approved" : "knowledge_rejected", null,
          { knowledgeId: id, via: "review_page", ...(entry.replaces ? { replaces: entry.replaces } : {}) });
        if (decision === "approve" && entry.status === "active" && !entry.embedding) await reembed(entry);
      }
      return send(response, 200, JSON.stringify({ changed }));
    }
    if (request.method === "POST" && url.pathname === "/api/edit") {
      const body = await readJson(request) as { id?: unknown; title?: unknown; body?: unknown };
      if (typeof body.id !== "string" || typeof body.title !== "string" || typeof body.body !== "string" || !body.title.trim() || !body.body.trim()) {
        return send(response, 400, JSON.stringify({ error: "bad request" }));
      }
      if (store.getKnowledge(body.id)?.status !== "pending_owner") return send(response, 409, JSON.stringify({ error: "not pending" }));
      const entry = store.editKnowledge(body.id, { title: body.title.trim().slice(0, 120), body: body.body.trim().slice(0, 2_000) });
      if (entry) await reembed(entry);
      return send(response, 200, JSON.stringify(entry ? view(entry) : null));
    }
    send(response, 404, JSON.stringify({ error: "not found" }));
  })().catch(() => send(response, 400, JSON.stringify({ error: "bad request" })));
});

server.listen(port, "127.0.0.1", () => {
  console.log(`待批准知識 ${pendingViews().length} 筆。開啟：http://127.0.0.1:${port}/?t=${token}`);
  console.log("審核完按 Ctrl+C 結束。網址含一次性存取碼，請勿分享。");
});
process.on("SIGINT", () => { server.close(); store.close(); process.exit(0); });
