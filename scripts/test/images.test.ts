import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { KnowledgeLearner, SupportAgent, dataUrlPart, discordImageLoader, isAllowedImageUrl, type ImageLoader } from "@support-ai-agent/agent";
import { AgentStore, type TicketRecord } from "@support-ai-agent/store";
import { historyFromTranscript } from "../lib/history-ingest.js";
import { parseTranscriptHtml } from "../lib/transcript-html.js";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const replyCall = { content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "reply_to_customer", input: JSON.stringify({ message: "看到錯誤了，請更新 Java。" }) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
const PNG = "data:image/png;base64," + "A".repeat(3_000);

describe("圖片網址與下載", () => {
  it("只接受 https 的 Discord CDN", () => {
    expect(isAllowedImageUrl("https://cdn.discordapp.com/attachments/1/2/a.png?ex=1")).toBe(true);
    expect(isAllowedImageUrl("https://media.discordapp.net/attachments/1/2/a.png")).toBe(true);
    expect(isAllowedImageUrl("http://cdn.discordapp.com/a.png")).toBe(false);
    expect(isAllowedImageUrl("https://cdn.discordapp.com.evil.com/a.png")).toBe(false);
    expect(isAllowedImageUrl("https://169.254.169.254/latest")).toBe(false);
    expect(isAllowedImageUrl("https://cdn.discordapp.com:8443/a.png")).toBe(false);
  });

  it("下載時檢查格式與大小，失敗回傳 null 且不跟隨轉址", async () => {
    const seen: RequestInit[] = [];
    const respond = (type: string, size: number) => ((_url: string | URL | Request, init?: RequestInit) => {
      if (init) seen.push(init);
      return Promise.resolve(new Response(new Uint8Array(size), { headers: { "content-type": type } }));
    }) as typeof fetch;
    expect(await discordImageLoader(respond("image/png", 10)).load("https://cdn.discordapp.com/a.png")).toMatchObject({ mediaType: "image/png" });
    expect(seen[0]?.redirect).toBe("error");
    expect(await discordImageLoader(respond("text/html", 10)).load("https://cdn.discordapp.com/a.png")).toBeNull();
    expect(await discordImageLoader(respond("image/png", 9 * 1024 * 1024)).load("https://cdn.discordapp.com/a.png")).toBeNull();
    expect(await discordImageLoader(respond("image/png", 10)).load("https://example.com/a.png")).toBeNull();
  });

  it("data URL 轉成檔案片段", () => {
    expect(dataUrlPart("data:image/jpg;base64,QUJD")).toEqual({ type: "file", mediaType: "image/jpeg", data: "QUJD" });
    expect(dataUrlPart("data:text/html;base64,QUJD")).toBeNull();
  });
});

describe("代理看得到客戶附的圖片", () => {
  it("把最近的圖片交給模型，逐字稿標上附圖編號", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [replyCall] });
    const loader: ImageLoader = { load: url => Promise.resolve(url.endsWith("broken.png") ? null : { data: new Uint8Array([1, 2, 3]), mediaType: "image/png" }) };
    const agent = new SupportAgent({ model, images: loader });
    const ticket: TicketRecord = { channelId: "c", guildId: "g", customerId: "cust", categoryId: null, categoryLabel: null, state: "AI_ACTIVE",
      revision: 0, mode: "test", serviceRef: null, reviewThreadId: null, permissionMode: null, createdAt: 0, updatedAt: 0 };
    await agent.run({ ticket, tools: null, knowledge: { search: () => Promise.resolve([]) }, transcript: [
      { id: "m1", channelId: "c", role: "customer", authorId: "cust", content: "開不起來", createdAt: 1, delivered: true,
        images: ["https://cdn.discordapp.com/error.png", "https://cdn.discordapp.com/broken.png"] }
    ] });
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("[附圖 1]");
    expect(prompt).toContain("[附圖（未載入）]");
    expect(prompt.match(/"type":"file"/gu)).toHaveLength(1);
  });

  it("沒有提供讀圖時，只標示有附圖", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [replyCall] });
    const agent = new SupportAgent({ model });
    const ticket = { channelId: "c", guildId: "g", customerId: "cust", categoryId: null, categoryLabel: null, state: "AI_ACTIVE" as const,
      revision: 0, mode: "test" as const, serviceRef: null, reviewThreadId: null, permissionMode: null, createdAt: 0, updatedAt: 0 };
    await agent.run({ ticket, tools: null, knowledge: { search: () => Promise.resolve([]) }, transcript: [
      { id: "m1", channelId: "c", role: "customer", authorId: "cust", content: "看圖", createdAt: 1, delivered: true, images: ["https://cdn.discordapp.com/a.png"] }
    ] });
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("[附圖（未載入）]");
  });
});

describe("儲存圖片網址", () => {
  it("逐字稿保留圖片網址；舊資料庫自動補欄位", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-images-"));
    try {
      const path = join(dir, "old.db");
      const old = new DatabaseSync(path);
      old.exec("CREATE TABLE messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, role TEXT NOT NULL, author_id TEXT, content TEXT NOT NULL, created_at INTEGER NOT NULL, delivered INTEGER NOT NULL)");
      old.close();
      const store = new AgentStore(path);
      store.appendMessage({ id: "m1", channelId: "c", role: "customer", authorId: "u", content: "圖", delivered: true, images: ["https://cdn.discordapp.com/a.png"] });
      store.appendMessage({ id: "m2", channelId: "c", role: "customer", authorId: "u", content: "字", delivered: true });
      expect(store.transcript("c").map(message => message.images)).toEqual([["https://cdn.discordapp.com/a.png"], undefined]);
      store.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("歷史客服單的圖片", () => {
  const html = (body: string) => `<html><head><script>window.$discordMessage={profiles:{"100000000000000001":{"author":"bot","bot":true},` +
    `"200000000000000002":{"author":"小明","bot":false},"300000000000000003":{"author":"店長","bot":false}}};</script></head><body>${body}</body></html>`;
  const attach = (url: string) => `<discord-attachments slot="attachments"><discord-attachment type="image" url="${url}"></discord-attachment></discord-attachments>`;
  const sample = html(
    `<discord-message timestamp="2026-01-02T03:05:00.000Z" profile="200000000000000002">錯誤畫面${attach(PNG)}${attach("data:image/png;base64,AAAA")}</discord-message>` +
    `<discord-message timestamp="2026-01-02T03:06:00.000Z" profile="300000000000000003">設定改成這樣${attach(PNG.replace("A", "B"))}</discord-message>`);

  it("預設只取文字；指定 images 時保留夠大的圖片並編號", () => {
    expect(parseTranscriptHtml("t", sample)!.lines[0]!.images).toBeUndefined();
    const parsed = parseTranscriptHtml("t", sample, { images: true })!;
    expect(parsed.lines[0]).toMatchObject({ text: "錯誤畫面 [圖片 1] [附件]", images: [PNG] });
    const ticket = historyFromTranscript(parsed, new Set(["300000000000000003"]))!;
    expect(ticket.images).toHaveLength(2);
    expect(ticket.text).toContain("[圖片 1]");
    expect(ticket.text).toContain("設定改成這樣 [圖片 2]");
  });
});

describe("看圖重新擷取與重新審核", () => {
  const learnCall = (learn: boolean) => ({ content: [{ type: "text" as const, text: JSON.stringify({ learn, kind: "case", title: "看圖新版", body: "依截圖更新 Java 版本。", tags: [], sensitive: false }) }],
    finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });

  it("新版本待審；批准才下架舊版，拒絕則保留舊版", async () => {
    const store = new AgentStore(":memory:");
    const old = store.addKnowledge({ kind: "case", title: "舊版", body: "舊內容", source: "history", sourceRef: "transcript-1", sensitive: false })!;
    const learner = new KnowledgeLearner({ store, model: new MockLanguageModelV4({ doGenerate: [learnCall(true)] }) });
    const fresh = await learner.reextractHistoricalTicket("transcript-1", null, "客戶：…", [PNG]);
    expect(fresh).toMatchObject({ status: "pending_owner", replaces: old.id, retire: false });
    expect(await learner.reextractHistoricalTicket("transcript-1", null, "客戶：…", [PNG])).toBe("done");
    expect(store.getKnowledge(old.id)?.status).toBe("active");
    store.reviewKnowledge((fresh as { id: string }).id, "approve", "owner");
    expect(store.getKnowledge(old.id)?.status).toBe("revoked");
    expect(store.activeKnowledge().map(entry => entry.title)).toEqual(["看圖新版"]);
  });

  it("看圖後不該學：提出建議下架；拒絕時舊版照常生效", async () => {
    const store = new AgentStore(":memory:");
    const old = store.addKnowledge({ kind: "case", title: "舊版", body: "舊內容", source: "history", sourceRef: "transcript-2", sensitive: false })!;
    const learner = new KnowledgeLearner({ store, model: new MockLanguageModelV4({ doGenerate: [learnCall(false)] }) });
    const retire = await learner.reextractHistoricalTicket("transcript-2", null, "客戶：…", [PNG]);
    expect(retire).toMatchObject({ status: "pending_owner", retire: true, replaces: old.id });
    store.reviewKnowledge((retire as { id: string }).id, "reject", "owner");
    expect(store.getKnowledge(old.id)?.status).toBe("active");
    expect(store.reviewKnowledge((retire as { id: string }).id, "approve", "owner")).toBeNull();
  });

  it("批准建議下架：舊版撤銷，建議本身不生效", () => {
    const store = new AgentStore(":memory:");
    const old = store.addKnowledge({ kind: "fact", title: "舊規定", body: "舊內容", source: "history", sourceRef: "t-3", sensitive: true })!;
    const retire = store.addKnowledge({ kind: "fact", title: "舊規定", body: "", source: "history", sourceRef: "t-3#img", sensitive: true, replaces: old.id, retire: true })!;
    store.reviewKnowledge(retire.id, "approve", "owner");
    expect(store.getKnowledge(old.id)?.status).toBe("rejected");
    expect(store.getKnowledge(retire.id)?.status).toBe("revoked");
    expect(store.activeKnowledge()).toHaveLength(0);
  });
});

describe("去除截圖中常見的編號", () => {
  it("帳單、訂單編號換成代號，價格與連接埠保留", async () => {
    const { scrubPersonalData } = await import("@support-ai-agent/agent");
    expect(scrubPersonalData("帳單 #7855 已付款，訂單編號 12345，Invoice #7855，費用 NT$360，port 25565"))
      .toBe("帳單 [編號] 已付款，訂單編號 [編號]，Invoice [編號]，費用 NT$360，port 25565");
  });
});
