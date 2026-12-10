import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { KnowledgeLearner, SupportAgent, TicketCoordinator, createImageDescriber, dataUrlPart, discordImageLoader, isAllowedImageUrl,
  scrubSecrets, type ImageDescriber, type ImageLoader, type StaffChannel, type TicketDelivery } from "@support-ai-agent/agent";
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

describe("圖片先寫成文字說明", () => {
  const ticket: TicketRecord = { channelId: "c", guildId: "g", customerId: "cust", categoryId: null, categoryLabel: null, state: "AI_ACTIVE",
    revision: 0, mode: "test", serviceRef: null, serviceLabel: null, reviewThreadId: null, permissionMode: null, closeRequestedAt: null, closeReminders: 0, closeRemindedAt: null, createdAt: 0, updatedAt: 0 };
  const loader: ImageLoader = { load: url => Promise.resolve(url.endsWith("broken.png") ? null : { data: new Uint8Array([url.length % 250, 2, 3]), mediaType: "image/png" }) };
  const describer: ImageDescriber = { describe: image => Promise.resolve(`主控台顯示 Port 被占用（${image.data[0]}）`) };

  it("所有圖片都用文字說明（不限張數），只有客戶最新一批另附原圖", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [replyCall] });
    const agent = new SupportAgent({ model, images: loader, describer });
    const older = Array.from({ length: 6 }, (_v, index) => `https://cdn.discordapp.com/old-${index}.png`);
    await agent.run({ ticket, tools: null, knowledge: { search: () => Promise.resolve([]) }, transcript: [
      { id: "m1", channelId: "c", role: "customer", authorId: "cust", content: "開不起來", createdAt: 1, delivered: true, images: older,
        imageNotes: older.map((_url, index) => `舊圖說明 ${index + 1}`) },
      { id: "m2", channelId: "c", role: "staff", authorId: "staff", content: "照這樣設定", createdAt: 2, delivered: true, images: ["https://cdn.discordapp.com/staff.png"] },
      { id: "m3", channelId: "c", role: "customer", authorId: "cust", content: "還是不行", createdAt: 3, delivered: true,
        images: ["https://cdn.discordapp.com/new.png", "https://cdn.discordapp.com/broken.png"] }
    ] });
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("[圖片 6：舊圖說明 6]");
    expect(prompt).toContain("照這樣設定\\n[圖片 1：主控台顯示 Port 被占用");
    expect(prompt).toContain("[圖片 2：無法辨識內容]");
    expect(prompt.match(/"type":"file"/gu)).toHaveLength(1);
    expect(prompt).toContain("[原圖：");
  });

  it("沒有看圖工具時，只標示有圖片", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [replyCall] });
    await new SupportAgent({ model }).run({ ticket, tools: null, knowledge: { search: () => Promise.resolve([]) }, transcript: [
      { id: "m1", channelId: "c", role: "customer", authorId: "cust", content: "看圖", createdAt: 1, delivered: true, images: ["https://cdn.discordapp.com/a.png"] }
    ] });
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain("[圖片 1：無法辨識內容]");
    expect(prompt).not.toContain('"type":"file"');
  });

  it("協調器收到客戶與客服的圖片就寫成說明並存下，回覆前一定已完成", async () => {
    const store = new AgentStore(":memory:");
    const model = new MockLanguageModelV4({ doGenerate: [replyCall] });
    const described: string[] = [];
    const coordinator = new TicketCoordinator({ store, agent: new SupportAgent({ model }), knowledge: { search: () => Promise.resolve([]) }, quietMs: 0,
      delivery: { postPreview: () => Promise.resolve("p") } as unknown as TicketDelivery, staff: {} as StaffChannel,
      tools: () => Promise.resolve({ tools: null }),
      describeImages: async urls => { described.push(...urls); await new Promise(wake => setTimeout(wake, 20)); return urls.map(url => `說明 ${url.slice(-5)}`); } });
    coordinator.openTicket({ channelId: "c", guildId: "g", customerId: "cust", categoryLabel: null, mode: "test", serviceRef: null });
    coordinator.customerMessage({ channelId: "c", messageId: "m1", authorId: "cust", content: "", images: Array.from({ length: 10 }, (_v, i) => `https://cdn.discordapp.com/${i}.png`) });
    await coordinator.idle();
    expect(described).toHaveLength(10);
    expect(store.getMessage("m1")?.imageNotes).toHaveLength(10);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("[圖片 10：說明 9.png]");
    coordinator.staffMessage({ channelId: "c", messageId: "s1", authorId: "staff", content: "看這張", images: ["https://cdn.discordapp.com/s.png"] });
    await coordinator.idle();
    expect(store.getMessage("s1")).toMatchObject({ role: "staff", imageNotes: ["說明 s.png"] });
  });

  const noteCall = { content: [{ type: "text" as const, text: "**錯誤**：帳單 #7855 未付款，聯絡 user@example.com，MTR 第 3 跳 203.0.113.9 掉包 40%，卡號 4111 1111 1111 1111，金鑰 ptlc_abcdefghijklmnopqrstuvwx" }],
    finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
  const image = { data: new Uint8Array([9, 9, 9]), mediaType: "image/png" };

  it("學習用的說明去除所有個資，並依用途、圖片與附帶訊息快取", async () => {
    const store = new AgentStore(":memory:");
    const model = new MockLanguageModelV4({ doGenerate: [noteCall, noteCall] });
    const real = createImageDescriber(model, store);
    const note = await real.describe(image, "付款問題");
    expect(note).not.toMatch(/7855|user@example\.com|203\.0\.113\.9|4111|ptlc_|\*\*/u);
    expect(await real.describe(image, "付款問題")).toBe(note);
    expect(model.doGenerateCalls).toHaveLength(1);
    await real.describe(image, "另一則訊息");
    expect(model.doGenerateCalls).toHaveLength(2);
  });

  it("即時客服單的說明保留帳單編號、email 與 IP，只隱藏卡號與金鑰", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [noteCall] });
    const note = await createImageDescriber(model, new AgentStore(":memory:"), "ticket").describe(image, "付款問題");
    expect(note).toContain("#7855");
    expect(note).toContain("user@example.com");
    expect(note).toContain("203.0.113.9");
    expect(note).toContain("[已隱藏的卡號]");
    expect(note).toContain("[已隱藏的金鑰]");
    expect(note).not.toMatch(/4111|ptlc_/u);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("只隱藏機密");
  });

  it("卡號檢查碼不符的長數字（例如 Discord ID）不會被當成卡號", () => {
    expect(scrubSecrets("服務 ID 123456789012345678")).toBe("服務 ID 123456789012345678");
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
    const noted = historyFromTranscript(parsed, new Set(["300000000000000003"]), ["錯誤畫面說明", null])!;
    expect(noted.text).toContain("[圖片 1：錯誤畫面說明]");
    expect(noted.text).toContain("[圖片 2：無法辨識內容]");
  });
});

describe("看圖擷取：服務範圍與純文字", () => {
  const learnCall = (fields: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify({ learn: true, kind: "case", title: "Palworld 調整玩家上限",
    body: "## 步驟\n- **打開** `PalWorldSettings.ini`\n- 修改 ServerPlayerMaxNum", tags: [], sensitive: false, serviceKind: "Palworld", productLine: "不限產品線", ...fields }) }],
    finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] });

  it("依開單服務標記適用範圍，模型給的 Markdown 存成純文字", async () => {
    const store = new AgentStore(":memory:");
    let prompt = "";
    const model = new MockLanguageModelV4({ doGenerate: (options) => { prompt = JSON.stringify(options.prompt); return Promise.resolve(learnCall({})); } });
    const learner = new KnowledgeLearner({ store, model });
    const entry = await learner.fromHistoricalTicket("transcript-1", "售後服務 - 伺服器問題", "客戶：… [圖片 1：設定檔畫面]", undefined, null, "臺灣｜Palworld 幻獸帕魯 - TW-PW-8G");
    expect(prompt).toContain("Palworld 幻獸帕魯");
    expect(entry).toMatchObject({ scopeKind: "Palworld", scopeLine: null });
    expect(entry!.body).not.toMatch(/##|\*\*|`/u);
    expect(entry!.body).toContain("PalWorldSettings.ini");
  });

  it("模型給的產品線不屬於已知清單時只保留服務種類；全部服務不標範圍", async () => {
    const store = new AgentStore(":memory:");
    const learner = new KnowledgeLearner({ store, model: new MockLanguageModelV4({ doGenerate: [
      learnCall({ serviceKind: "Minecraft Java 版", productLine: "不存在的產品線" }), learnCall({ serviceKind: "全部服務", productLine: "不限產品線" })] }) });
    expect(await learner.fromHistoricalTicket("t-a", null, "客戶：…")).toMatchObject({ scopeKind: "Minecraft Java 版", scopeLine: null });
    expect(await learner.fromHistoricalTicket("t-b", null, "客戶：…")).toMatchObject({ scopeKind: null, scopeLine: null });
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
