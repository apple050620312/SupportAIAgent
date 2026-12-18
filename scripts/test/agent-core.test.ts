import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { AgentStore, type ActionRecord, type KnowledgeEntry, type PermissionMode, type TicketRecord, type TranscriptMessage } from "@support-ai-agent/store";
import {
  KnowledgeLearner, LearnedKnowledgeRetriever, SupportAgent, TicketCoordinator, ToolFailure, isAcknowledgement, isServiceHours, isSingleEmoji, scrubPersonalData, serviceHoursLine,
  type ActionReviewer, type CustomerTools, type KnowledgeRetriever, type Learner, type StaffChannel, type TicketDelivery
} from "@support-ai-agent/agent";

let callId = 0;
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };
}
function call(name: string, input: unknown = {}) {
  return { content: [{ type: "tool-call" as const, toolCallId: `call-${++callId}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
}
type Step = ReturnType<typeof text> | ReturnType<typeof call>;
function model(...steps: Step[]) { return new MockLanguageModelV4({ doGenerate: steps }); }
function promptOf(mock: MockLanguageModelV4, index: number): string { return JSON.stringify(mock.doGenerateCalls[index]?.prompt); }

const noKnowledge: KnowledgeRetriever = { search: () => Promise.resolve([]) };
function fakeTools(overrides: Partial<CustomerTools> = {}): CustomerTools & { calls: string[] } {
  const calls: string[] = [];
  const track = (name: string, value: unknown) => () => { calls.push(name); return Promise.resolve(value); };
  return {
    calls,
    listServices: track("listServices", [{ serviceRef: "whmcs-service:1", displayName: "Minecraft", status: "active" }]),
    selectService: track("selectService", { selected: "whmcs-service:1" }),
    getServerStatus: track("getServerStatus", { status: "offline" }),
    getServerResources: track("getServerResources", { memoryBytes: 1 }),
    getServerLogs: track("getServerLogs", { lines: ["Error: Unsupported class file major version 65"] }),
    listFiles: track("listFiles", []),
    readFile: track("readFile", ""),
    getStartupConfig: track("getStartupConfig", {}),
    queryServer: track("queryServer", []),
    queryAccount: track("queryAccount", []),
    setPermissionMode: track("setPermissionMode", {}),
    ...overrides
  };
}

function asked(content: string): TranscriptMessage {
  return { id: "q1", channelId: "c1", role: "customer", authorId: "cust", content, delivered: true, createdAt: Date.now() };
}

function ticketRecord(store: AgentStore, mode: "test" | "live" = "test"): TicketRecord {
  return store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務 - 伺服器問題", mode, serviceRef: "whmcs-service:1" });
}

describe("SupportAgent", () => {
  it("自己查日誌後以回覆客戶結束，並把工具結果交給模型", async () => {
    const store = new AgentStore(":memory:");
    const mock = model(call("get_server_logs"), call("reply_to_customer", { message: "你的伺服器需要 Java 21，我幫你看到錯誤了。" }));
    const tools = fakeTools();
    const result = await new SupportAgent({ model: mock }).run({ ticket: ticketRecord(store), transcript: [], tools, knowledge: noKnowledge });
    expect(result.decision).toEqual({ type: "reply", text: "你的伺服器需要 Java 21，我幫你看到錯誤了。", resolved: false });
    expect(tools.calls).toEqual(["getServerLogs"]);
    expect(promptOf(mock, 1)).toContain("major version 65");
  });

  it("工具失敗時只讓模型看到公開說明", async () => {
    const store = new AgentStore(":memory:");
    const mock = model(call("account_info", { topic: "invoices" }), call("reply_to_customer", { message: "目前查不到帳單。" }));
    const tools = fakeTools({ queryAccount: () => Promise.reject(new ToolFailure("你的 Discord 尚未綁定客戶帳號")) });
    const secret = fakeTools({ queryAccount: () => Promise.reject(new Error("secret-token-123")) });
    await new SupportAgent({ model: mock }).run({ ticket: ticketRecord(store), transcript: [], tools, knowledge: noKnowledge });
    expect(promptOf(mock, 1)).toContain("尚未綁定");
    const mock2 = model(call("account_info", { topic: "invoices" }), call("reply_to_customer", { message: "x" }));
    await new SupportAgent({ model: mock2 }).run({ ticket: ticketRecord(store), transcript: [], tools: secret, knowledge: noKnowledge });
    expect(promptOf(mock2, 1)).not.toContain("secret-token");
  });

  it("沒有呼叫結束工具時把文字當作回覆；保留個人提及，@everyone 失效", async () => {
    const store = new AgentStore(":memory:");
    const result = await new SupportAgent({ model: model(text("好的 <@123> 請稍等 @everyone")) })
      .run({ ticket: ticketRecord(store), transcript: [], tools: null, knowledge: noKnowledge });
    expect(result.decision).toMatchObject({ type: "reply" });
    const reply = result.decision.type === "reply" ? result.decision.text : "";
    expect(reply).toContain("<@123>");
    expect(reply).not.toMatch(/@everyone/u);
  });

  it("政策說法兩次都沒有依據時改為問真人", async () => {
    const store = new AgentStore(":memory:");
    const grounding = vi.fn().mockResolvedValue({ supported: false, issue: "七天內退款沒有依據" });
    const mock = model(call("reply_to_customer", { message: "購買七天內可以全額退款。" }), call("reply_to_customer", { message: "七天內可以退款。" }));
    const result = await new SupportAgent({ model: mock, grounding }).run({ ticket: ticketRecord(store), transcript: [asked("可以退款嗎？")], tools: null, knowledge: noKnowledge });
    expect(result.decision.type).toBe("ask_staff");
    expect(result.rewrites).toBe(1);
    expect(promptOf(mock, 1)).toContain("七天內退款沒有依據");
  });

  it("客戶還沒說話（開單問候）時兩次都沒依據：改送簡單招呼，不問真人", async () => {
    const store = new AgentStore(":memory:");
    const grounding = vi.fn().mockResolvedValue({ supported: false, issue: "方案說法沒有依據" });
    const mock = model(call("reply_to_customer", { message: "你好！你的方案 TW-S-8G 已到期。" }), call("reply_to_customer", { message: "你好！方案已到期。" }));
    const result = await new SupportAgent({ model: mock, grounding }).run({ ticket: ticketRecord(store), transcript: [], tools: null, knowledge: noKnowledge });
    expect(result.decision).toMatchObject({ type: "reply", resolved: false });
    expect(result.decision.type === "reply" && result.decision.text).toContain("直接在這裡打字");
  });

  it("用工具查到的帳戶與伺服器資料會交給依據檢查當作依據", async () => {
    const store = new AgentStore(":memory:");
    const grounding = vi.fn().mockResolvedValue(null);
    const mock = model(call("account_info", { topic: "invoices" }), call("reply_to_customer", { message: "你最近一張帳單 NT$779 已繳清。" }));
    const tools = fakeTools({ queryAccount: () => Promise.resolve([{ id: 1, total: "779.00", status: "Paid" }]) });
    await new SupportAgent({ model: mock, grounding }).run({ ticket: ticketRecord(store), transcript: [asked("帳單繳了嗎")], tools, knowledge: noKnowledge });
    const input = grounding.mock.calls[0]![0] as { systemData: string[] };
    expect(input.systemData.join()).toContain("779.00");
  });

  it("一般操作建議不觸發依據檢查", async () => {
    const store = new AgentStore(":memory:");
    const grounding = vi.fn();
    await new SupportAgent({ model: model(call("reply_to_customer", { message: "請到設定頁按重新安裝。" })), grounding })
      .run({ ticket: ticketRecord(store), transcript: [], tools: null, knowledge: noKnowledge });
    expect(grounding).not.toHaveBeenCalled();
  });
});

function harness(options: { mode?: "test" | "live"; permission?: PermissionMode | null; reviewer?: ActionReviewer;
  toolOverrides?: Partial<CustomerTools>; installPollMs?: number;
  steps: Step[] | ((index: number, signal?: AbortSignal) => Step | Promise<Step>) }) {
  const store = new AgentStore(":memory:");
  const steps = options.steps;
  let index = 0;
  const mock = new MockLanguageModelV4({ doGenerate: Array.isArray(steps) ? steps : async options => steps(index++, options.abortSignal) });
  const sent: string[] = [];
  const previews: { kind: string; text: string; note?: string }[] = [];
  const confirmations: ActionRecord[] = [];
  const asked: string[] = [];
  const supplements: string[] = [];
  const reminders: number[] = [];
  const replied: { relay: string; text: string; messageId: string }[] = [];
  const approvals: ActionRecord[] = [];
  const permissionChanges: string[] = [];
  const executed: string[] = [];
  const accessRequests: number[] = [];
  let messageId = 0;
  const timeline: string[] = [];
  const offered: (readonly string[] | undefined)[] = [];
  const delivery: TicketDelivery = {
    sendToCustomer: (_ticket, value, sendOptions) => { sent.push(value); offered.push(sendOptions?.suggestions); timeline.push(`回覆：${value}`); return Promise.resolve(`out-${++messageId}`); },
    toolProgress: () => ({ push: event => { if (event.name === "server_action") timeline.push(`進度：${event.name}:${event.status}`); }, finish: () => Promise.resolve() }),
    postPreview: (_ticket, preview) => { previews.push(preview); return Promise.resolve(`preview-${++messageId}`); },
    postActionConfirmation: (_ticket, action) => { confirmations.push(action); return Promise.resolve(); },
    postAccessRequest: () => { accessRequests.push(1); return Promise.resolve(); }
  };
  const staff: StaffChannel = {
    askStaff: (_ticket, relay) => { asked.push(relay.question); return Promise.resolve("mgmt-1"); },
    supplementQuestion: (_ticket, _relay, text) => { supplements.push(text); return Promise.resolve(); },
    remindQuestion: (_ticket, _relay, minutes) => { reminders.push(minutes); return Promise.resolve(); },
    relayReplied: (_ticket, relay, reply) => { replied.push({ relay: relay.id, text: reply.text, messageId: reply.messageId }); return Promise.resolve(); },
    requestApproval: (_ticket, action) => { approvals.push(action); return Promise.resolve(); },
    permissionChanged: (_ticket, from, to) => { permissionChanges.push(`${from}->${to}`); return Promise.resolve(); }
  };
  const learner: Learner & { calls: string[] } = {
    calls: [],
    fromStaffAnswer(_ticket, relay) { this.calls.push(`answer:${relay.answer}`); return Promise.resolve(null); },
    fromCorrection(_ticket, input) { this.calls.push(`correction:${input.correction}`); return Promise.resolve(null); },
    fromClosedTicket(_ticket, transcript) { this.calls.push(`closed:${transcript.length}`); return Promise.resolve(null); }
  };
  const coordinator = new TicketCoordinator({
    store, agent: new SupportAgent({ model: mock }), knowledge: noKnowledge, delivery, staff, learner, quietMs: 0,
    executor: { execute: (_ticket, action) => { executed.push(action.kind); return Promise.resolve("伺服器已重新啟動，狀態 running"); } },
    tools: () => Promise.resolve({ tools: fakeTools(options.toolOverrides) }),
    ...(options.installPollMs !== undefined ? { installPollMs: options.installPollMs } : {}),
    validateAction: (kind, params) => kind === "write_file" && !params.path ? "缺少 path" : null,
    ...(options.reviewer ? { reviewer: options.reviewer } : {})
  });
  coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務", mode: options.mode ?? "test", serviceRef: "whmcs-service:1" });
  const permission = options.permission === undefined ? "ask" : options.permission;
  if (permission) store.updateTicket("c1", { permissionMode: permission });
  let customerMessage = 0;
  const say = (content: string, authorId = "cust") =>
    coordinator.customerMessage({ channelId: "c1", messageId: `m${++customerMessage}`, authorId, content });
  return { store, mock, coordinator, sent, previews, confirmations, asked, supplements, reminders, replied, approvals, executed, accessRequests, permissionChanges, learner, say, timeline, offered };
}

describe("TicketCoordinator", () => {
  it("測試模式只貼到審閱討論串，不發給客戶", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "請重新啟動伺服器試試。" })] });
    h.say("伺服器開不起來");
    await h.coordinator.idle();
    expect(h.sent).toEqual([]);
    expect(h.previews).toEqual([{ kind: "reply", text: "請重新啟動伺服器試試。" }]);
    expect(h.store.transcript("c1").at(-1)).toMatchObject({ role: "agent", delivered: false });
  });

  it("AI 附上的建議追問會整理後連同回覆送出（測試模式寫在預覽備註）", async () => {
    const reply = { message: "Java 版本不符，需要改用 Java 21。",
      suggestions: ["怎麼切換 **Java** 版本？", "怎麼切換 **Java** 版本？", "改完要重開嗎 <@123>", "https://x.example 這是什麼", "還有其他原因嗎？"] };
    const live = harness({ mode: "live", steps: [call("reply_to_customer", reply)] });
    live.say("伺服器開不起來");
    await live.coordinator.idle();
    expect(live.offered).toEqual([["怎麼切換 Java 版本？", "改完要重開嗎", "這是什麼"]]);
    expect(live.store.eventsFor("c1").find(event => event.type === "reply")?.data).toMatchObject({ suggestions: 3 });
    const test = harness({ steps: [call("reply_to_customer", reply)] });
    test.say("伺服器開不起來");
    await test.coordinator.idle();
    expect(test.previews[0]?.note).toBe("建議追問按鈕：怎麼切換 Java 版本？｜改完要重開嗎｜這是什麼");
  });

  it("問題已解決時不附建議追問", async () => {
    const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "不客氣！", resolved: true, suggestions: ["還有其他問題嗎？"] })] });
    h.say("好了，謝謝");
    await h.coordinator.idle();
    expect(h.offered).toEqual([undefined]);
  });

  it("正式模式直接回覆客戶", async () => {
    const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "已幫你查好了。" })] });
    h.say("幫我看一下");
    await h.coordinator.idle();
    expect(h.sent).toEqual(["已幫你查好了。"]);
    expect(h.store.transcript("c1").at(-1)).toMatchObject({ role: "agent", delivered: true });
  });

  it("不是開單客戶的訊息不會觸發代理", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "x" })] });
    expect(h.say("我是別人", "stranger")).toBe(false);
    await h.coordinator.idle();
    expect(h.previews).toEqual([]);
  });

  it("連續訊息合併成一輪處理", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "收到" })] });
    h.say("第一句");
    h.say("第二句");
    await h.coordinator.idle();
    expect(h.mock.doGenerateCalls).toHaveLength(1);
    expect(promptOf(h.mock, 0)).toContain("第二句");
  });

  it("代理思考期間真人客服發言：丟棄結果，但不自動接手", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ mode: "live", steps: async () => { await gate; return call("reply_to_customer", { message: "過時的回覆" }); } });
    h.say("你好");
    const pending = h.coordinator.idle();
    await new Promise(resolve => setTimeout(resolve, 10));
    h.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "我來處理" });
    release();
    await pending;
    expect(h.sent).toEqual([]);
    expect(h.store.getTicket("c1")?.state).toBe("AI_ACTIVE");
    expect(h.store.eventsFor("c1").map(event => event.type)).toContain("staff_replied");
  });

  it("客戶在 AI 處理到一半時又傳訊息：停掉這輪、回覆作廢，下一輪沿用已查到的資料並依最新訊息回覆（2026-12-17）", async () => {
    const waitAbort = (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")));
    });
    const h = harness({ mode: "live", steps: async (index, signal) => {
      if (index === 0) return call("get_server_logs", {});
      if (index === 1) return waitAbort(signal);
      return call("reply_to_customer", { message: "了解，直接幫你看升級方案。" });
    } });
    h.say("伺服器開不起來");
    const pending = h.coordinator.idle();
    await new Promise(resolve => setTimeout(resolve, 20));
    h.say("啊不用了，我想直接升級方案");
    await pending;
    expect(h.sent).toEqual(["了解，直接幫你看升級方案。"]);
    const prompt = promptOf(h.mock, 2);
    expect(prompt).toContain("剛才被客戶的新訊息打斷前已經查到的資料");
    expect(prompt).toContain("get_server_logs");
    expect(prompt).toContain("Unsupported class file major version 65");
    expect(prompt).toContain("我想直接升級方案");
  });

  it("客戶只回「好」「謝謝」不打斷 AI 正在寫的回覆", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const h = harness({ mode: "live", steps: async index => {
      if (index === 0) { await gate; return call("reply_to_customer", { message: "請重新啟動伺服器。" }); }
      return text("NO_REPLY");
    } });
    h.say("伺服器開不起來");
    const pending = h.coordinator.idle();
    await new Promise(resolve => setTimeout(resolve, 20));
    h.say("好");
    release();
    await pending;
    expect(h.sent[0]).toBe("請重新啟動伺服器。");
  });

  it("isAcknowledgement 只把簡短的應答當成不打斷", () => {
    for (const value of ["好", "好的！", "謝謝", "OK", "收到~", "👍", "🙏🙏"]) expect(isAcknowledgement(value)).toBe(true);
    for (const value of ["好，那改成 Java 21", "不用了", "等等我要改問別的", "還是開不起來"]) expect(isAcknowledgement(value)).toBe(false);
  });

  it("真人客服發言或打字後 5 分鐘內 AI 不回；之後客戶的訊息還沒人回才接續", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "AI 接續回覆" })] });
      h.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "我看一下" });
      h.say("還在嗎");
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(h.sent).toEqual([]);
      h.coordinator.staffTyping("c1");
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      expect(h.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(h.sent).toEqual(["AI 接續回覆"]);
      expect(h.store.getTicket("c1")?.state).toBe("AI_ACTIVE");
    } finally { vi.useRealTimers(); }
  });

  it("真人客服回了客戶之後，AI 不重複回覆", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "不該送出" })] });
      h.say("可以幫我看嗎");
      h.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "好，我來看" });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(h.sent).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("客戶還在打字時等他打完再回（最多等 2 分鐘）", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "一起回覆" })] });
      h.say("我的伺服器");
      h.coordinator.customerTyping("c1");
      await vi.advanceTimersByTimeAsync(8_000);
      expect(h.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.sent).toEqual(["一起回覆"]);
    } finally { vi.useRealTimers(); }
  });

  it("客戶一直在打字：最多等 2 分鐘就回", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "等太久先回" })] });
      h.say("我的伺服器");
      for (let second = 0; second < 110; second += 10) {
        h.coordinator.customerTyping("c1");
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(h.sent).toEqual([]);
      h.coordinator.customerTyping("c1");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(h.sent).toEqual(["等太久先回"]);
    } finally { vi.useRealTimers(); }
  });

  it("按「直接接手」後不再回覆，交還後補回最後一則客戶訊息", async () => {
    const h = harness({ mode: "live", steps: [call("reply_to_customer", { message: "AI 回來了" })] });
    h.store.updateTicket("c1", { state: "HUMAN" });
    h.say("還在嗎");
    await h.coordinator.idle();
    expect(h.sent).toEqual([]);
    expect(await h.coordinator.returnToAi("c1", "staff")).toBe(true);
    expect(h.sent).toEqual(["AI 回來了"]);
  });

  it("問真人：先告知客戶，真人回答後學習並續答", async () => {
    const h = harness({ mode: "live", steps: [
      call("ask_staff", { question: "跨年活動有沒有折扣？", customer_notice: "我幫你確認一下活動內容，請稍等。" }),
      call("reply_to_customer", { message: "跨年活動全方案九折。" })
    ] });
    h.say("跨年有優惠嗎");
    await h.coordinator.idle();
    expect(h.sent).toEqual(["我幫你確認一下活動內容，請稍等。"]);
    expect(h.asked).toEqual(["跨年活動有沒有折扣？"]);
    expect(h.store.getTicket("c1")?.state).toBe("WAITING_STAFF");
    const relay = h.store.openRelays("c1")[0]!;
    expect(relay.managementMessageId).toBe("mgmt-1");
    await h.coordinator.relayAnswered(relay.id, "全方案九折到 1/3", "staff");
    expect(promptOf(h.mock, 1)).toContain("全方案九折到 1/3");
    expect(h.sent.at(-1)).toBe("跨年活動全方案九折。");
    expect(h.learner.calls).toContain("answer:全方案九折到 1/3");
    expect(h.store.getTicket("c1")?.state).toBe("AI_ACTIVE");
    expect(await h.coordinator.relayAnswered(relay.id, "重複回答", "staff")).toBeNull();
  });

  it("AI 沒有轉人工工具，只能透過問真人", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "好" })] });
    h.say("找真人");
    await h.coordinator.idle();
    const tools = (h.mock.doGenerateCalls[0]?.tools ?? []).map(item => item.name);
    expect(tools).toContain("ask_staff");
    expect(tools).not.toContain("handoff_to_staff");
  });

  it("等待回答時客戶補充資料：附加到原本的問題，不重複提問，代理看得到待回答的問題", async () => {
    const h = harness({ mode: "live", steps: [
      call("ask_staff", { question: "客戶要延長到期日三天", customer_notice: "我請同事確認。" }),
      call("ask_staff", { question: "客戶補充：是生存服那台", customer_notice: "收到，已補充給同事。" })
    ] });
    h.say("我要延長三天");
    await h.coordinator.idle();
    h.say("是生存服那台");
    await h.coordinator.idle();
    expect(h.asked).toEqual(["客戶要延長到期日三天"]);
    expect(h.supplements).toEqual(["客戶補充：是生存服那台"]);
    expect(promptOf(h.mock, 1)).toContain("還在等真人回答的問題");
    const open = h.store.openRelays("c1");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe("客戶要延長到期日三天");
    expect(open[0]!.supplements).toEqual(["客戶補充：是生存服那台"]);
  });

  it("只適用這次的回答不學習；回覆後讓回答的人看到實際內容，可修正並向客戶更正", async () => {
    const h = harness({ mode: "live", steps: [
      call("ask_staff", { question: "可以延三天嗎？", customer_notice: "我請同事確認。" }),
      call("reply_to_customer", { message: "已幫你延長五天。" }),
      call("reply_to_customer", { message: "更正：是延長三天，不是五天。" })
    ] });
    h.say("可以延三天嗎");
    await h.coordinator.idle();
    const relay = h.store.openRelays("c1")[0]!;
    await h.coordinator.relayAnswered(relay.id, "這次特例可以延三天", "staff", "once");
    expect(h.learner.calls).toEqual([]);
    expect(promptOf(h.mock, 1)).toContain("只適用這位客戶這一次");
    expect(h.replied).toEqual([{ relay: relay.id, text: "已幫你延長五天。", messageId: "out-2" }]);
    expect(await h.coordinator.correctReply({ channelId: "c1", messageId: "out-2", correction: "是三天", staffId: "staff", learn: false })).toBe(true);
    expect(promptOf(h.mock, 2)).toContain("是三天");
    expect(h.sent.at(-1)).toBe("更正：是延長三天，不是五天。");
    expect(h.learner.calls).toEqual([]);
  });

  it("真人選擇直接接手：代理讓出並取消未回答的問題", async () => {
    const h = harness({ mode: "live", steps: [call("ask_staff", { question: "退款？", customer_notice: "我請同事確認。" })] });
    h.say("我要退款");
    await h.coordinator.idle();
    expect(await h.coordinator.takeOver("c1", "staff")).toBe(true);
    expect(h.store.getTicket("c1")?.state).toBe("HUMAN");
    expect(h.store.openRelays("c1")).toEqual([]);
  });

  it("太久沒人回答時提醒管理頻道，等比較久時告訴客戶還在確認", async () => {
    const h = harness({ mode: "live", steps: [call("ask_staff", { question: "退款？", customer_notice: "我請同事確認。" })] });
    h.say("我要退款");
    await h.coordinator.idle();
    const start = h.store.openRelays("c1")[0]!.createdAt;
    await h.coordinator.remindStaleQuestions(start + 10 * 60_000);
    expect(h.reminders).toEqual([]);
    await h.coordinator.remindStaleQuestions(start + 16 * 60_000);
    await h.coordinator.remindStaleQuestions(start + 17 * 60_000);
    expect(h.reminders).toEqual([16]);
    await h.coordinator.remindStaleQuestions(start + 61 * 60_000);
    await h.coordinator.idle();
    expect(h.reminders).toEqual([16, 61]);
    expect(h.sent.at(-1)).toContain("還在跟同事確認");
  });

  it("提醒用完後改成每天提醒一次，不會停", async () => {
    const h = harness({ mode: "live", steps: [call("ask_staff", { question: "退款？", customer_notice: "我請同事確認。" })] });
    h.say("我要退款");
    await h.coordinator.idle();
    const start = h.store.openRelays("c1")[0]!.createdAt;
    // 15、60、180、300、420、540 分鐘六次之後，每 24 小時一次。
    for (const minute of [15, 60, 180, 300, 420, 540]) await h.coordinator.remindStaleQuestions(start + minute * 60_000);
    expect(h.reminders).toHaveLength(6);
    await h.coordinator.remindStaleQuestions(start + 20 * 60 * 60_000);
    expect(h.reminders).toHaveLength(6);
    await h.coordinator.remindStaleQuestions(start + (540 + 1440) * 60_000);
    await h.coordinator.remindStaleQuestions(start + (540 + 1441) * 60_000);
    expect(h.reminders).toHaveLength(7);
    await h.coordinator.remindStaleQuestions(start + (540 + 2880) * 60_000);
    expect(h.reminders).toHaveLength(8);
  });

  it("代理發生錯誤時改為問真人，不丟下客戶", async () => {
    const h = harness({ mode: "live", steps: () => { throw new Error("模型掛了"); } });
    h.say("伺服器開不起來");
    await h.coordinator.idle();
    expect(h.asked[0]).toContain("伺服器開不起來");
    expect(h.store.getTicket("c1")?.state).toBe("WAITING_STAFF");
  });

  it("新單看得到同一位客戶 30 天內的舊單，並只能讀自己的舊單", async () => {
    const h = harness({ mode: "live", steps: [
      call("read_previous_ticket", { channelId: "11111111111111111" }),
      call("read_previous_ticket", { channelId: "22222222222222222" }),
      call("reply_to_customer", { message: "我看了你上次的單，這次改用另一個做法。" })
    ] });
    const old = (channelId: string, customerId: string, ask: string, answer: string) => {
      h.store.openTicket({ channelId, guildId: "g1", customerId, categoryLabel: "售後服務", mode: "live", serviceRef: null });
      h.store.appendMessage({ id: `${channelId}-1`, channelId, role: "customer", authorId: customerId, content: ask, delivered: true });
      h.store.appendMessage({ id: `${channelId}-2`, channelId, role: "agent", authorId: null, content: answer, delivered: true });
      h.store.updateTicket(channelId, { state: "CLOSED" });
    };
    old("11111111111111111", "cust", "伺服器一直崩潰", "已經幫你調整記憶體參數");
    old("22222222222222222", "someone-else", "別人的問題", "別人的答案");
    h.say("又崩潰了");
    await h.coordinator.idle();
    const first = promptOf(h.mock, 0);
    expect(first).toContain("伺服器一直崩潰");
    expect(first).toContain("已經幫你調整記憶體參數");
    expect(first).not.toContain("別人的問題");
    expect(promptOf(h.mock, 1)).toContain("客戶：伺服器一直崩潰");
    expect(promptOf(h.mock, 2)).toContain("找不到這張客服單");
    expect(promptOf(h.mock, 2)).not.toContain("別人的答案");
  });

  it("每次詢問模式的操作只接受客戶本人確認，執行後代理回報結果", async () => {
    const h = harness({ mode: "live", steps: [
      call("request_server_action", { action: "restart", reason: "伺服器卡住", customer_notice: "我可以幫你重啟，請按下方確認。" }),
      call("reply_to_customer", { message: "已重新啟動，現在是運行中。" })
    ] });
    h.say("伺服器卡住了");
    await h.coordinator.idle();
    const action = h.confirmations[0]!;
    expect(action).toMatchObject({ kind: "restart", status: "pending_customer", serviceRef: "whmcs-service:1" });
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "customer", id: "stranger" })).ok).toBe(false);
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "staff", id: "staff" })).ok).toBe(false);
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "customer", id: "cust" })).ok).toBe(true);
    expect(h.executed).toEqual(["restart"]);
    expect(promptOf(h.mock, 1)).toContain("伺服器已重新啟動");
    expect(h.sent.at(-1)).toBe("已重新啟動，現在是運行中。");
    // 操作也寫進工具進度，順序在回報結果之前（2026-12-16：工具呼叫與回覆依時間完整呈現）。
    expect(h.timeline).toEqual(["回覆：我可以幫你重啟，請按下方確認。", "進度：server_action:running", "進度：server_action:ok", "回覆：已重新啟動，現在是運行中。"]);
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "customer", id: "cust" })).ok).toBe(false);
  });

  it("審核訂單一律需要客服核准，不受客戶授權模式影響", async () => {
    const h = harness({ mode: "live", permission: null, steps: [
      call("request_server_action", { action: "accept_order", params: { orderId: "77" }, reason: "客戶已付款但訂單待處理", customer_notice: "已請同事審核你的訂單。" }),
      call("reply_to_customer", { message: "訂單已開通。" })
    ] });
    h.say("我付款了但還沒開通");
    await h.coordinator.idle();
    const action = h.approvals[0]!;
    expect(h.store.getTicket("c1")?.state).toBe("WAITING_APPROVAL");
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "customer", id: "cust" })).ok).toBe(false);
    expect((await h.coordinator.actionDecision(action.id, true, { kind: "staff", id: "staff" })).ok).toBe(true);
    expect(h.executed).toEqual(["accept_order"]);
    expect(h.accessRequests).toEqual([]);
    expect(h.store.getTicket("c1")?.state).toBe("AI_ACTIVE");
  });

  it("尚未授權時先貼免責聲明，客戶選擇後代理繼續處理", async () => {
    const h = harness({ mode: "live", permission: null, steps: [
      call("request_server_action", { action: "restart", reason: "卡住", customer_notice: "我需要先取得你的授權。" }),
      call("reply_to_customer", { message: "好的，我會每次先問你。" })
    ] });
    h.say("伺服器卡住了");
    await h.coordinator.idle();
    expect(h.accessRequests).toHaveLength(1);
    expect(h.confirmations).toEqual([]);
    expect((await h.coordinator.setPermission("c1", "ask", { kind: "customer", id: "stranger" })).ok).toBe(false);
    expect((await h.coordinator.setPermission("c1", "ask", { kind: "customer", id: "cust" })).ok).toBe(true);
    expect(h.store.getTicket("c1")?.permissionMode).toBe("ask");
    expect(promptOf(h.mock, 1)).toContain("每次詢問");
    expect(promptOf(h.mock, 1)).toContain("重新啟動伺服器");
  });

  it("客戶用按鈕改授權時通知操作紀錄；第一次選擇不通知", async () => {
    const h = harness({ mode: "live", permission: null, steps: [call("reply_to_customer", { message: "好的。" }), call("reply_to_customer", { message: "好的。" })] });
    expect((await h.coordinator.setPermission("c1", "ask", { kind: "customer", id: "cust" })).ok).toBe(true);
    expect((await h.coordinator.setPermission("c1", "auto", { kind: "customer", id: "cust" })).ok).toBe(true);
    expect(h.permissionChanges).toEqual(["ask->auto"]);
  });

  it("唯讀模式不建立操作，改告訴客戶如何授權", async () => {
    const h = harness({ mode: "live", permission: "read_only", steps: [
      call("request_server_action", { action: "stop", reason: "x", customer_notice: "我幫你關機。" })
    ] });
    h.say("幫我關機");
    await h.coordinator.idle();
    expect(h.confirmations).toEqual([]);
    expect(h.sent.at(-1)).toContain("唯讀");
  });

  it("重新安裝後追蹤安裝進度，裝好時通知 AI 接著處理（客服單 8266，2026-12-17）", async () => {
    const statuses = ["installing", "installing", "ready"];
    const h = harness({ mode: "live", permission: "auto", installPollMs: 5,
      reviewer: { review: () => Promise.resolve({ approve: true, reason: "客戶已同意" }) },
      toolOverrides: { queryServer: topic => Promise.resolve(topic === "install_watch"
        ? { status: statuses.shift() ?? "ready", installOutput: ["Downloading forge-1.20.1-47.4.0-installer.jar"] } : []) },
      steps: [
        call("request_server_action", { action: "reinstall", reason: "安裝 Forge 核心", customer_notice: "我幫你重新安裝。" }),
        call("reply_to_customer", { message: "正在重新安裝，裝好後我會接著處理。" }),
        call("reply_to_customer", { message: "安裝完成，接著幫你啟動伺服器。" })
      ] });
    h.say("請直接幫我安裝");
    await h.coordinator.idle();
    expect(h.executed).toEqual(["reinstall"]);
    expect(promptOf(h.mock, 1)).toContain("系統會自動追蹤安裝進度");
    for (let i = 0; i < 40 && h.sent.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
    await h.coordinator.idle();
    expect(h.sent).toEqual(["我幫你重新安裝。", "正在重新安裝，裝好後我會接著處理。", "安裝完成，接著幫你啟動伺服器。"]);
    expect(promptOf(h.mock, 2)).toContain("已經安裝完成");
    expect(promptOf(h.mock, 2)).toContain("forge-1.20.1-47.4.0-installer.jar");
    h.coordinator.dispose();
  });

  it("交給 AI 審核模式：核准就直接執行，拒絕就把原因交給代理", async () => {
    const verdicts = [{ approve: true, reason: "符合需求" }, { approve: false, reason: "應先備份" }];
    const reviewer: ActionReviewer = { review: () => Promise.resolve(verdicts.shift()!) };
    const h = harness({ mode: "live", permission: "auto", reviewer, steps: [
      call("request_server_action", { action: "stop", reason: "要改設定", customer_notice: "我先幫你關機。" }),
      call("request_server_action", { action: "reinstall", reason: "核心壞了", customer_notice: "我幫你重新安裝。" }),
      call("reply_to_customer", { message: "我建議先備份再重新安裝。" })
    ] });
    h.say("伺服器壞了，幫我處理");
    await h.coordinator.idle();
    expect(h.executed).toEqual(["stop"]);
    expect(h.confirmations).toEqual([]);
    expect(promptOf(h.mock, 2)).toContain("應先備份");
    expect(h.sent.at(-1)).toBe("我建議先備份再重新安裝。");
  });

  it("審核模型看得到真人客服請 AI 轉達的原文（客服單 8266，2026-12-18）", async () => {
    const seen: unknown[] = [];
    const reviewer: ActionReviewer = { review: input => { seen.push(input.staffInstructions); return Promise.resolve({ approve: true, reason: "真人指示" }); } };
    const h = harness({ mode: "live", permission: "auto", reviewer, steps: index => index === 0
      ? call("reply_to_customer", { message: "同事已確認可以重新安裝，我接著處理。" })
      : index === 1 ? call("request_server_action", { action: "reinstall", reason: "真人指示重新安裝", customer_notice: "我現在重新安裝。" })
      : call("reply_to_customer", { message: "安裝中。" }) });
    await h.coordinator.adminRelay("c1", "staff1", "幫他重新安裝，不用再問客戶");
    h.say("那就麻煩了");
    await h.coordinator.idle();
    expect(JSON.stringify(seen[0])).toContain("幫他重新安裝，不用再問客戶");
    // 只放真人寫的原文，AI 寫的提問（可能夾帶客戶的話）不放進真人指示。
    expect(JSON.stringify(seen[0])).not.toContain("回答 AI 的提問「");
    h.coordinator.dispose();
  });

  it("客戶用文字同意：引用要出自客戶原話才算", async () => {
    const h = harness({ mode: "live", steps: (index) => {
      if (index === 0) return call("request_server_action", { action: "stop", reason: "x", customer_notice: "要幫你關機嗎？" });
      const pending = h.store.pendingActions("c1")[0]!;
      if (index === 1) return call("confirm_pending_action", { action_id: pending.id, approve: true, customer_quote: "我授權你重灌" });
      if (index === 2) return call("confirm_pending_action", { action_id: pending.id, approve: true, customer_quote: "好 幫我關" });
      return call("reply_to_customer", { message: "已關機。" });
    } });
    h.say("幫我關機");
    await h.coordinator.idle();
    h.say("嗯");
    await h.coordinator.idle();
    expect(h.executed).toEqual([]);
    h.say("好，幫我關");
    await h.coordinator.idle();
    expect(h.executed).toEqual(["stop"]);
  });

  it("參數不合格的操作請求不結束這輪，讓代理修正", async () => {
    const h = harness({ mode: "live", steps: [
      call("request_server_action", { action: "write_file", params: { content: "eula=true" }, reason: "x", customer_notice: "要幫你接受 EULA 嗎？" }),
      call("request_server_action", { action: "write_file", params: { path: "/eula.txt", content: "eula=true" }, reason: "x", customer_notice: "要幫你接受 EULA 嗎？" })
    ] });
    h.say("EULA 錯誤");
    await h.coordinator.idle();
    expect(h.confirmations[0]).toMatchObject({ kind: "write_file", params: { path: "/eula.txt" } });
    expect(promptOf(h.mock, 1)).toContain("缺少 path");
  });

  it("測試模式的操作只模擬，不呼叫執行器", async () => {
    const h = harness({ steps: [
      call("request_server_action", { action: "restart", reason: "卡住", customer_notice: "請確認重啟。" }),
      call("reply_to_customer", { message: "已重啟。" })
    ] });
    h.say("卡住了");
    await h.coordinator.idle();
    expect((await h.coordinator.actionDecision(h.confirmations[0]!.id, true, { kind: "staff", id: "staff" })).ok).toBe(true);
    expect(h.executed).toEqual([]);
    expect(h.store.getAction(h.confirmations[0]!.id)?.status).toBe("simulated");
  });

  it("回饋「不好」附正確回覆時學習，每則訊息只收一次回饋", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "錯誤的回答" })] });
    h.say("問題");
    await h.coordinator.idle();
    const messageId = h.store.transcript("c1").at(-1)!.id;
    const input = { channelId: "c1", messageId, rating: "bad" as const, reason: "答錯", correction: "正確做法", staffId: "staff" };
    expect(h.coordinator.feedback(input)).toBe(true);
    expect(h.coordinator.feedback(input)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.learner.calls).toEqual(["correction:正確做法"]);
  });

  it("關閉客服單後從整段對話學習，之後的訊息不再處理", async () => {
    const h = harness({ steps: [call("reply_to_customer", { message: "好了" })] });
    h.say("問題");
    await h.coordinator.idle();
    await h.coordinator.closeTicket("c1");
    expect(h.store.getTicket("c1")?.state).toBe("CLOSED");
    expect(h.learner.calls).toEqual(["closed:2"]);
    expect(h.say("還有問題")).toBe(false);
  });
});

describe("學習與檢索", () => {
  function learnerWith(output: object) {
    const store = new AgentStore(":memory:");
    const notified: KnowledgeEntry[] = [];
    const learner = new KnowledgeLearner({ store, model: model(text(JSON.stringify(output))),
      notify: entry => { notified.push(entry); return Promise.resolve("notice-1"); } });
    return { store, learner, notified };
  }
  const ticket = { channelId: "c1", categoryLabel: "帳務" } as TicketRecord;
  const relay = { id: "r1", channelId: "c1", question: "付款後多久開通？", context: "", status: "answered" as const, answer: "約五分鐘",
    answeredBy: "s", managementMessageId: null, createdAt: 0, answeredAt: 0, urgent: false, reminders: 0, remindedAt: null, scope: "general" as const, supplements: [] as string[] };

  it("一般知識立即生效並通知，可被檢索；撤銷後檢索不到", async () => {
    const { store, learner, notified } = learnerWith({ learn: true, kind: "fact", title: "付款後開通時間",
      body: "付款完成後約 5 分鐘自動開通，客戶 test@example.com", tags: ["開通"], sensitive: false });
    const entry = await learner.fromStaffAnswer(ticket, relay);
    expect(entry).toMatchObject({ status: "active", notifyMessageId: "notice-1" });
    expect(entry!.body).not.toContain("test@example.com");
    expect(notified).toHaveLength(1);
    const retriever = new LearnedKnowledgeRetriever(store);
    expect((await retriever.search("我付款了怎麼還沒開通", 3))[0]?.title).toBe("付款後開通時間");
    store.decideKnowledge(entry!.id, ["active"], "revoked", "owner");
    expect(await retriever.search("我付款了怎麼還沒開通", 3)).toEqual([]);
    expect(await learner.fromStaffAnswer(ticket, relay)).toBeNull();
  });

  it("提問後有補充資料時，學到的知識交給擁有者審核", async () => {
    const { learner } = learnerWith({ learn: true, kind: "fact", title: "開通時間", body: "約 5 分鐘", tags: [], sensitive: false });
    expect((await learner.fromStaffAnswer(ticket, { ...relay, supplements: ["客戶補充：其實是年繳方案"] }))?.status).toBe("pending_owner");
  });

  it("敏感知識待擁有者批准，不會被檢索", async () => {
    const { store, learner } = learnerWith({ learn: true, kind: "fact", title: "退款規定", body: "七天內可退款", tags: [], sensitive: true });
    expect((await learner.fromStaffAnswer(ticket, relay))?.status).toBe("pending_owner");
    expect(await new LearnedKnowledgeRetriever(store).search("退款", 3)).toEqual([]);
  });

  it("沒有值得學的內容時不儲存", async () => {
    const { store, learner } = learnerWith({ learn: false, kind: "fact", title: "", body: "", tags: [], sensitive: false });
    expect(await learner.fromStaffAnswer(ticket, relay)).toBeNull();
    expect(store.listKnowledge()).toEqual([]);
  });

  it("規則式去除個資", () => {
    expect(scrubPersonalData("IP 1.2.3.4:25565 使用者 <@123456789012345678> 金鑰 ptlc_abcdefghijklmnopqrstuv")).toBe("IP [IP] 使用者 [使用者] 金鑰 [金鑰]");
  });
});

describe("開單問候（程式只叫 AI 查資料並打招呼）", () => {
  function greetingSetup(mode: "test" | "live", tools: CustomerTools | null = fakeTools()) {
    const store = new AgentStore(":memory:");
    const sent: string[] = [];
    const previews: { kind: string; text: string; note?: string }[] = [];
    const progress: string[] = [];
    let id = 0;
    // 第一輪：AI 自己查服務，再打招呼；之後的輪次直接回覆。
    let step = 0;
    const mock = new MockLanguageModelV4({ doGenerate: () => Promise.resolve(step++ === 0 ? call("list_my_services") : call("reply_to_customer", { message: "嗨～我來看看！" })) });
    const coordinator = new TicketCoordinator({
      store, knowledge: noKnowledge, quietMs: 0, greet: true,
      agent: new SupportAgent({ model: mock }),
      delivery: {
        sendToCustomer: (_ticket, value) => { sent.push(value); return Promise.resolve(`out-${++id}`); },
        postPreview: (_ticket, preview) => { previews.push(preview); return Promise.resolve(`preview-${++id}`); },
        postActionConfirmation: () => Promise.resolve(),
        postAccessRequest: () => Promise.resolve(),
        toolProgress: () => ({ push: event => { progress.push(`${event.name}:${event.status}`); }, finish: () => Promise.resolve() })
      },
      staff: { askStaff: () => Promise.resolve(undefined), requestApproval: () => Promise.resolve() },
      tools: () => Promise.resolve(tools ? { tools } : { tools: null, unavailableReason: "Discord 帳號尚未綁定商店帳號" })
    });
    const open = (greet: boolean) => coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", mode, serviceRef: null },
      greet ? { greet: { displayName: "小明" } } : {});
    return { store, sent, previews, progress, mock, coordinator, open };
  }

  it("開單時叫 AI 用自己的工具查資料並打招呼，查詢顯示在工具進度", async () => {
    const h = greetingSetup("live");
    h.open(true);
    await h.coordinator.idle();
    expect(h.sent).toEqual(["<@cust> 嗨～我來看看！"]);
    const prompt = promptOf(h.mock, 0);
    expect(prompt).toContain("剛開了這張客服單");
    expect(prompt).toContain("直接在這裡打字");
    expect(prompt).toContain("小明");
    expect(h.progress).toContain("list_my_services:ok");
  });

  it("客戶在處理期間先說了問題：同一輪打招呼並處理，不重複回覆", async () => {
    const h = greetingSetup("live");
    h.open(true);
    h.coordinator.customerMessage({ channelId: "c1", messageId: "m1", authorId: "cust", content: "連不上" });
    await h.coordinator.idle();
    expect(h.sent).toEqual(["嗨～我來看看！"]);
    expect(promptOf(h.mock, 0)).toContain("連不上");
  });

  it("測試模式貼到審閱討論串；帳號沒綁定時 AI 也會打招呼", async () => {
    const h = greetingSetup("test", null);
    h.open(true);
    await h.coordinator.idle();
    expect(h.sent).toEqual([]);
    expect(h.previews.at(-1)).toMatchObject({ kind: "reply", text: "嗨～我來看看！" });
    expect(promptOf(h.mock, 0)).toContain("尚未綁定");
  });

  it("重啟補登的舊單不打招呼", async () => {
    const replay = greetingSetup("live");
    replay.open(false);
    await replay.coordinator.idle();
    expect(replay.sent).toEqual([]);
  });
});

describe("可以提及的對象（2026-12-17）", () => {
  it("把可提及的人與身分組（含顯示名稱）放進提示詞", async () => {
    const store = new AgentStore(":memory:");
    const mock = new MockLanguageModelV4({ doGenerate: [call("reply_to_customer", { message: "好的" })] });
    const coordinator = new TicketCoordinator({
      store, knowledge: noKnowledge, quietMs: 0, agent: new SupportAgent({ model: mock }),
      delivery: {
        sendToCustomer: () => Promise.resolve("out-1"), postPreview: () => Promise.resolve("p-1"),
        postActionConfirmation: () => Promise.resolve(), postAccessRequest: () => Promise.resolve(),
        mentionables: () => Promise.resolve("- <@111111111111111111> 小明：客戶\n- <@&222222222222222222> 客服（客服身分組）")
      },
      staff: { askStaff: () => Promise.resolve(undefined), requestApproval: () => Promise.resolve() },
      tools: () => Promise.resolve({ tools: null })
    });
    coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "111111111111111111", mode: "live", serviceRef: null });
    coordinator.customerMessage({ channelId: "c1", messageId: "m1", authorId: "111111111111111111", content: "請叫客服來看" });
    await coordinator.idle();
    const prompt = promptOf(mock, 0);
    expect(prompt).toContain("可以提及的對象");
    expect(prompt).toContain("小明：客戶");
    expect(prompt).toContain("<@&222222222222222222>");
  });
});

describe("表情回應（2026-12-17）", () => {
  it("只接受單一個 Unicode 表情", () => {
    for (const ok of ["👍", "❤️", "🙏🏻", "👨‍💻", "🇹🇼", "1️⃣"]) expect(isSingleEmoji(ok)).toBe(true);
    for (const bad of ["好", "👍👍", "<:coffee:123456789012345678>", "", ":)"]) expect(isSingleEmoji(bad)).toBe(false);
  });

  function reactionSetup(mode: "live" | "test", steps: Step[]) {
    const store = new AgentStore(":memory:");
    const mock = new MockLanguageModelV4({ doGenerate: steps });
    const reacted: string[] = [];
    const progress: string[] = [];
    const coordinator = new TicketCoordinator({
      store, knowledge: noKnowledge, quietMs: 0, agent: new SupportAgent({ model: mock }),
      delivery: {
        sendToCustomer: () => Promise.resolve("out-1"), postPreview: () => Promise.resolve("p-1"),
        postActionConfirmation: () => Promise.resolve(), postAccessRequest: () => Promise.resolve(),
        react: (_ticket, messageId, emoji, op) => { reacted.push(`${op}:${messageId}:${emoji}`); return Promise.resolve(); },
        toolProgress: () => ({ push: event => { progress.push(event.name); }, finish: () => Promise.resolve() })
      },
      staff: { askStaff: () => Promise.resolve(undefined), requestApproval: () => Promise.resolve() },
      tools: () => Promise.resolve({ tools: null })
    });
    coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", mode, serviceRef: null });
    return { store, mock, reacted, progress, coordinator };
  }

  it("AI 呼叫時馬上加在客戶最新訊息上，不顯示在工具進度；測試模式只記錄", async () => {
    for (const mode of ["live", "test"] as const) {
      const h = reactionSetup(mode, [call("react_to_message", { emoji: "🙏" }), call("reply_to_customer", { message: "NO_REPLY" })]);
      h.coordinator.customerMessage({ channelId: "c1", messageId: "m1", authorId: "cust", content: "謝謝你！" });
      await h.coordinator.idle();
      expect(h.reacted).toEqual(mode === "live" ? ["add:m1:🙏"] : []);
      expect(h.progress).not.toContain("react_to_message");
      expect(h.store.eventsFor("c1").find(event => event.type === "reacted")?.data).toMatchObject({ messageId: "m1", emoji: "🙏", delivered: mode === "live" });
    }
  });

  it("可以移除自己加過的表情（👀 換成 ✅），下一輪看得到加過哪些；沒加過的不能移除", async () => {
    const h = reactionSetup("live", [
      call("react_to_message", { emoji: "👀" }), call("reply_to_customer", { message: "我查一下" }),
      call("remove_reaction", { emoji: "👀", message_id: "m1" }), call("react_to_message", { emoji: "✅", message_id: "m1" }),
      call("remove_reaction", { emoji: "🎉" }), call("reply_to_customer", { message: "處理好了" })]);
    h.coordinator.customerMessage({ channelId: "c1", messageId: "m1", authorId: "cust", content: "伺服器開不起來" });
    await h.coordinator.idle();
    h.coordinator.customerMessage({ channelId: "c1", messageId: "m2", authorId: "cust", content: "好了嗎" });
    await h.coordinator.idle();
    expect(h.reacted).toEqual(["add:m1:👀", "remove:m1:👀", "add:m1:✅"]);
    expect(promptOf(h.mock, 2)).toContain("message_id m1");
    expect(JSON.stringify(h.mock.doGenerateCalls[5]?.prompt)).toContain("沒有在這則訊息加過");
  });
});

describe("真人客服服務時間（2026-12-17）", () => {
  it("平日 07:00～22:00、假日 09:00～24:00（台灣時間）", () => {
    const at = (iso: string) => new Date(`${iso}+08:00`);
    expect(isServiceHours(at("2026-12-17T06:59:00"))).toBe(false); // 週四
    expect(isServiceHours(at("2026-12-17T07:00:00"))).toBe(true);
    expect(isServiceHours(at("2026-12-17T21:59:00"))).toBe(true);
    expect(isServiceHours(at("2026-12-17T22:00:00"))).toBe(false);
    expect(isServiceHours(at("2026-12-19T08:59:00"))).toBe(false); // 週六
    expect(isServiceHours(at("2026-12-19T09:00:00"))).toBe(true);
    expect(isServiceHours(at("2026-12-20T23:59:00"))).toBe(true); // 週日
    expect(isServiceHours(at("2026-12-21T06:30:00"))).toBe(false); // 週一清晨
    expect(serviceHoursLine(at("2026-12-17T23:00:00"))).toContain("目前不是真人客服服務時間");
    // 不在服務時間但同事剛回覆過（客服單 8266）：提醒 AI 同事在線上。
    expect(serviceHoursLine(at("2026-12-17T23:00:00"), at("2026-12-17T22:50:00").getTime())).toContain("同事目前在線上");
    expect(serviceHoursLine(at("2026-12-17T23:00:00"), at("2026-12-17T22:00:00").getTime())).not.toContain("同事目前在線上");
  });
});
