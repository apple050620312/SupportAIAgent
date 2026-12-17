import { describe, expect, it, vi } from "vitest";
import { TicketCoordinator, withRequestedMention, type AgentDecision, type CloseJudge, type NoticeWriter, type StaffChannel, type TicketDelivery } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";

const DAY = 24 * 60 * 60_000;

function harness(options: { mode?: "test" | "live"; decisions?: AgentDecision[]; judge?: CloseJudge; requestOpen?: boolean; noticeWriter?: NoticeWriter } = {}) {
  const clock = { value: Date.now() };
  const store = new AgentStore(":memory:", { now: () => clock.value });
  const sent: string[] = [];
  const replies: ({ replyTo?: string; ping?: boolean } | null)[] = [];
  const previews: string[] = [];
  const requests: string[] = [];
  const forced: string[] = [];
  let id = 0;
  const delivery: TicketDelivery = {
    sendToCustomer: (_ticket, text, options) => { sent.push(text); replies.push(options ?? null); return Promise.resolve(`out-${++id}`); },
    postPreview: (_ticket, preview) => { previews.push(preview.text); return Promise.resolve(`preview-${++id}`); },
    postActionConfirmation: () => Promise.resolve(),
    postAccessRequest: () => Promise.resolve(),
    requestClose: (_ticket, reason) => { requests.push(reason); return Promise.resolve(); },
    forceClose: (_ticket, reason) => { forced.push(reason); return Promise.resolve(); },
    closeRequestOpen: () => Promise.resolve(options.requestOpen ?? true)
  };
  const followUps: string[] = [];
  const asked: string[] = [];
  const staff: StaffChannel = { askStaff: (_ticket, relay) => { asked.push(relay.question); return Promise.resolve("m"); }, requestApproval: () => Promise.resolve(),
    followUpNeeded: (_ticket, hours, reason) => { followUps.push(`${hours}:${reason}`); return Promise.resolve(); } };
  const decisions = [...(options.decisions ?? [])];
  const next = (): AgentDecision => decisions.shift() ?? { type: "reply", text: "已處理好了。", resolved: false };
  const coordinator = new TicketCoordinator({
    store, delivery, staff, quietMs: 0,
    agent: { run: () => Promise.resolve({ decision: next(), toolCalls: [], passages: [], rewrites: 0 }) },
    knowledge: { search: () => Promise.resolve([]) },
    tools: () => Promise.resolve({ tools: null }),
    ...(options.judge ? { closeJudge: options.judge } : {}),
    ...(options.noticeWriter ? { noticeWriter: options.noticeWriter } : {})
  });
  coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務", mode: options.mode ?? "live", serviceRef: null });
  let n = 0;
  const say = async (content: string) => {
    coordinator.customerMessage({ channelId: "c1", messageId: `m${++n}`, authorId: "cust", content, createdAt: clock.value });
    await coordinator.idle();
  };
  return { store, coordinator, clock, sent, replies, previews, requests, forced, followUps, asked, say };
}

describe("AI 結單", () => {
  it("代理判斷客戶已解決時請求關閉，等待中不重複請求", async () => {
    const resolved: AgentDecision = { type: "reply", text: "不客氣！", resolved: true };
    const h = harness({ decisions: [resolved] });
    await h.say("可以了，謝謝");
    expect(h.requests).toEqual(["問題已解決"]);
    expect(h.store.getTicket("c1")?.closeRequestedAt).not.toBeNull();
    // 閒置巡查不會再請求一次。
    await h.coordinator.sweepClosable(h.clock.value + 13 * 60 * 60_000);
    expect(h.requests).toEqual(["問題已解決"]);
  });

  it("結單提醒由 AI 依情況撰寫，自動關閉時間由程式附上", async () => {
    const instructions: string[] = [];
    const h = harness({ decisions: [{ type: "reply", text: "不客氣！", resolved: true }],
      noticeWriter: input => { instructions.push(input.instruction); return Promise.resolve("伺服器應該已經恢復正常囉～沒問題的話按上方「同意」就好 🙌"); } });
    await h.say("好了");
    h.clock.value += DAY;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(instructions[0]).toContain("同意");
    expect(h.sent.at(-1)).toMatch(/^<@cust> 伺服器應該已經恢復正常囉～[\s\S]*<t:\d+:R> 自動關閉/u);
  });

  it("請求關閉後每天提醒一次，滿 3 天沒回應直接關閉", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "不客氣！", resolved: true }] });
    await h.say("好了");
    const before = h.sent.length;
    h.clock.value += DAY / 2;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.sent.length).toBe(before);
    h.clock.value += DAY / 2;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.sent.length).toBe(before + 1);
    expect(h.sent.at(-1)).toMatch(/「\*\*同意\*\*」[\s\S]*<t:\d+:R> 自動關閉/u);
    h.clock.value += DAY;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.sent.length).toBe(before + 2);
    expect(h.forced).toEqual([]);
    h.clock.value += DAY;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.forced).toHaveLength(1);
    expect(h.store.getTicket("c1")?.closeRequestedAt).toBeNull();
  });

  it("客戶回覆或按了取消就不會直接關閉", async () => {
    const replied = harness({ decisions: [{ type: "reply", text: "不客氣！", resolved: true }] });
    await replied.say("好了");
    await replied.say("等等，還有一個問題");
    expect(replied.store.getTicket("c1")?.closeRequestedAt).toBeNull();

    const cancelled = harness({ decisions: [{ type: "reply", text: "不客氣！", resolved: true }], requestOpen: false });
    await cancelled.say("好了");
    cancelled.clock.value += 4 * DAY;
    await cancelled.coordinator.sweepClosable(cancelled.clock.value);
    expect(cancelled.forced).toEqual([]);
    expect(cancelled.store.getTicket("c1")?.closeRequestedAt).toBeNull();
  });

  it("閒置的客服單交給結單判斷，同一則最後訊息只判斷一次", async () => {
    const verdicts: boolean[] = [false, true];
    let calls = 0;
    const h = harness({ judge: () => Promise.resolve({ close: verdicts[calls++] ?? false, reason: "已提供設定方式" }) });
    await h.say("怎麼改玩家上限？");
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(0);
    h.clock.value += 13 * 60 * 60_000;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(1);
    expect(h.requests).toEqual([]);
    await h.say("好的我試試");
    h.clock.value += 13 * 60 * 60_000;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(2);
    expect(h.requests).toEqual(["已提供設定方式"]);
  });

  it("測試模式只在審閱討論串預覽，不送指令給開單機器人", async () => {
    const h = harness({ mode: "test", decisions: [{ type: "reply", text: "不客氣！", resolved: true }] });
    await h.say("好了");
    expect(h.requests).toEqual([]);
    expect(h.previews.some(text => text.includes("請求關閉"))).toBe(true);
  });
});

describe("真人接手後客戶久等", () => {
  it("客戶最新訊息超過 30 分鐘沒有客服回覆，AI 接回並回覆；客服有回就不接回", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "我來接手協助你。", resolved: false }] });
    h.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "我看一下", createdAt: h.clock.value });
    h.store.updateTicket("c1", { state: "HUMAN" }); // 客服按「直接接手」（發言不再自動接手）
    expect(h.store.getTicket("c1")?.state).toBe("HUMAN");
    h.coordinator.customerMessage({ channelId: "c1", messageId: "q1", authorId: "cust", content: "請問好了嗎？", createdAt: h.clock.value });
    h.clock.value += 10 * 60_000;
    await h.coordinator.resumeIdleHuman(h.clock.value);
    expect(h.store.getTicket("c1")?.state).toBe("HUMAN");
    h.clock.value += 25 * 60_000;
    await h.coordinator.resumeIdleHuman(h.clock.value);
    await h.coordinator.idle();
    expect(h.store.getTicket("c1")?.state).toBe("AI_ACTIVE");
    expect(h.sent.at(-1)).toBe("我來接手協助你。");

    const answered = harness();
    answered.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "我看一下", createdAt: answered.clock.value });
    answered.store.updateTicket("c1", { state: "HUMAN" }); // 客服按「直接接手」（發言不再自動接手）
    answered.coordinator.customerMessage({ channelId: "c1", messageId: "q1", authorId: "cust", content: "好了嗎？", createdAt: answered.clock.value });
    answered.coordinator.staffMessage({ channelId: "c1", messageId: "s2", authorId: "staff", content: "快好了", createdAt: answered.clock.value + 60_000 });
    answered.clock.value += 60 * 60_000;
    await answered.coordinator.resumeIdleHuman(answered.clock.value);
    expect(answered.store.getTicket("c1")?.state).toBe("HUMAN");
  });
});

describe("正式模式不把測試模式的預覽當成已回覆", () => {
  it("交還給 AI 時，客戶只收到預覽（未送出）的訊息也會補回覆；AI 回覆過、最後是客服的話就等客戶", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "補上回覆。", resolved: false }] });
    h.store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "cust", content: "頭痛了", delivered: true, createdAt: h.clock.value });
    h.store.appendMessage({ id: "p1", channelId: "c1", role: "agent", authorId: null, content: "預覽回覆", delivered: false, createdAt: h.clock.value + 1 });
    h.store.updateTicket("c1", { state: "HUMAN" });
    expect(await h.coordinator.returnToAi("c1", "staff")).toBe(true);
    await h.coordinator.idle();
    expect(h.sent).toEqual(["補上回覆。"]);

    const staffLast = harness({ decisions: [{ type: "reply", text: "不該送出", resolved: false }] });
    staffLast.store.appendMessage({ id: "a0", channelId: "c1", role: "agent", authorId: null, content: "之前的回覆", delivered: true, createdAt: staffLast.clock.value - 1 });
    staffLast.store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "cust", content: "請問", delivered: true, createdAt: staffLast.clock.value });
    staffLast.store.appendMessage({ id: "s1", channelId: "c1", role: "staff", authorId: "staff", content: "不用", delivered: true, createdAt: staffLast.clock.value + 1 });
    staffLast.store.updateTicket("c1", { state: "HUMAN" });
    await staffLast.coordinator.returnToAi("c1", "staff");
    await staffLast.coordinator.idle();
    expect(staffLast.sent).toEqual([]);
  });

  it("最後是客服回覆、客戶閒置 12 小時，也會交給結單判斷", async () => {
    let calls = 0;
    const h = harness({ judge: () => { calls++; return Promise.resolve({ close: true, reason: "已回答" }); } });
    h.store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "cust", content: "請問", delivered: true, createdAt: h.clock.value });
    h.store.appendMessage({ id: "a0", channelId: "c1", role: "agent", authorId: null, content: "先前的回覆", delivered: true, createdAt: h.clock.value });
    h.store.appendMessage({ id: "s1", channelId: "c1", role: "staff", authorId: "staff", content: "不用", delivered: true, createdAt: h.clock.value + 1 });
    h.clock.value += 13 * 60 * 60_000;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(1);
    expect(h.requests).toEqual(["已回答"]);
  });
});

describe("AI 沒回覆過的客服單", () => {
  it("交還或巡查時，AI 從沒回覆過客戶就接續回覆一次，之後不重複", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "接續協助你。", resolved: false }] });
    h.store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "cust", content: "CPU 用量很高", delivered: true, createdAt: h.clock.value });
    h.store.appendMessage({ id: "s1", channelId: "c1", role: "staff", authorId: "staff", content: "我們查一下", delivered: true, createdAt: h.clock.value + 1 });
    await h.coordinator.sweepClosable(h.clock.value + 60_000);
    expect(h.sent).toEqual(["接續協助你。"]);
    await h.coordinator.sweepClosable(h.clock.value + 120_000);
    expect(h.sent).toHaveLength(1);
  });
});

describe("減少多餘的回覆", () => {
  it("重複按同一個授權選項或只是改授權時，不再多回一輪", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "收到授權，開始檢查。", resolved: false }, { type: "reply", text: "不該出現", resolved: false }] });
    expect((await h.coordinator.setPermission("c1", "ask", { kind: "customer", id: "cust" })).ok).toBe(true);
    await h.coordinator.idle();
    expect(h.sent).toEqual(["<@cust> 收到授權，開始檢查。"]);
    expect((await h.coordinator.setPermission("c1", "ask", { kind: "customer", id: "cust" })).message).toContain("目前已是");
    await h.coordinator.setPermission("c1", "auto", { kind: "customer", id: "cust" });
    await h.coordinator.idle();
    expect(h.sent).toEqual(["<@cust> 收到授權，開始檢查。"]);
    expect(h.store.getTicket("c1")?.permissionMode).toBe("auto");
  });

  it("客戶只是回好的、代理回 NO_REPLY 時不發訊息", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "NO_REPLY", resolved: false }] });
    await h.say("好的");
    expect(h.sent).toEqual([]);
  });
});

describe("網址與後面的文字分開", () => {
  it("網址後面直接接中文或全形標點時補空白，其他情況不變", async () => {
    const { separateUrls } = await import("@support-ai-agent/agent");
    expect(separateUrls("詳細說明：https://docs.coffeehost.net/docs/store/services/cancel如果你")).toBe("詳細說明：https://docs.coffeehost.net/docs/store/services/cancel 如果你");
    expect(separateUrls("請看 https://docs.coffeehost.net/docs/debug/mtr。")).toBe("請看 https://docs.coffeehost.net/docs/debug/mtr 。");
    expect(separateUrls("https://a.example/x?y=1 之後")).toBe("https://a.example/x?y=1 之後");
    expect(separateUrls("[教學](https://a.example/x)後面")).toBe("[教學](https://a.example/x) 後面");
  });
});

describe("回覆並通知客戶（reply mention）", () => {
  it("結束這輪的回覆一律回覆客戶最新的訊息並通知他（2026-12-17）", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "馬上回", resolved: false }, { type: "reply", text: "晚點回", resolved: false },
      { type: "reply", text: "操作完成", resolved: false }] });
    await h.say("問題一");
    expect(h.replies.at(-1)).toMatchObject({ ping: true });
    // 客戶的訊息等了 10 分鐘才有人處理（例如真人接手後交還）。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      h.store.updateTicket("c1", { state: "HUMAN" });
      h.store.appendMessage({ id: "old", channelId: "c1", role: "customer", authorId: "cust", content: "問題二", delivered: true, createdAt: Date.now() });
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await h.coordinator.returnToAi("c1", "staff");
      await h.coordinator.idle();
      expect(h.replies.at(-1)).toEqual({ replyTo: "old", ping: true });
    } finally { vi.useRealTimers(); }
    await h.say("問題三");
    expect(h.replies.at(-1)).toMatchObject({ ping: true });
  });
});

describe("結單缺口（2026-12-15）", () => {
  const HOUR = 60 * 60_000;

  it("真人接手的客服單：客服最後回覆後閒置 24 小時才判斷，客服再發言就取消關閉請求", async () => {
    const contexts: unknown[] = [];
    const h = harness({ judge: (_t, _m, _s, context) => { contexts.push(context); return Promise.resolve({ close: true, reason: "已說明" }); } });
    await h.say("怎麼加購？");
    h.coordinator.staffMessage({ channelId: "c1", messageId: "s1", authorId: "staff", content: "請重新開售後單", createdAt: h.clock.value });
    h.store.updateTicket("c1", { state: "HUMAN" }); // 客服按「直接接手」（發言不再自動接手）
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(contexts).toHaveLength(0);
    h.clock.value += 12 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(contexts).toEqual([expect.objectContaining({ humanHandled: true })]);
    expect(h.requests).toEqual(["已說明"]);
    expect(h.store.getTicket("c1")?.state).toBe("HUMAN");
    h.coordinator.staffMessage({ channelId: "c1", messageId: "s2", authorId: "staff", content: "還有問題嗎", createdAt: h.clock.value });
    expect(h.store.getTicket("c1")?.closeRequestedAt).toBeNull();
  });

  it("客戶一直沒回應：閒置時判斷一次、超過 48 小時再判斷一次，結果記在事件", async () => {
    const hours: number[] = [];
    const h = harness({ judge: (_t, _m, _s, context) => { hours.push(context!.idleHours); return Promise.resolve({ close: hours.length > 1, reason: "超過兩天沒有收到回覆" }); } });
    await h.say("連不上");
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    h.clock.value += 20 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(hours).toHaveLength(1);
    h.clock.value += 16 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value);
    expect(hours).toHaveLength(2);
    expect(hours[1]).toBeGreaterThanOrEqual(48);
    expect(h.requests).toEqual(["超過兩天沒有收到回覆"]);
    expect(h.store.eventsFor("c1").filter(event => event.type === "close_judged").map(event => event.data?.stage)).toEqual(["idle", "silent"]);
  });

  it("客戶最後只回好的、AI 不回覆時，也會進結單判斷", async () => {
    let calls = 0;
    const h = harness({ decisions: [{ type: "reply", text: "先買方案再開售後單。", resolved: false }, { type: "reply", text: "NO_REPLY", resolved: false }],
      judge: () => { calls++; return Promise.resolve({ close: true, reason: "已說明購買方式" }); } });
    await h.say("要怎麼買？");
    await h.say("okk");
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(1);
    expect(h.requests).toEqual(["已說明購買方式"]);
  });

  it("等客戶確認的操作超過 24 小時就失效，不再擋住結單判斷", async () => {
    let calls = 0;
    const h = harness({ judge: () => { calls++; return Promise.resolve({ close: true, reason: "超過兩天沒有收到回覆" }); } });
    await h.say("幫我重開");
    const action = h.store.createAction({ channelId: "c1", kind: "restart", serviceRef: "whmcs-service:1", params: {}, risk: "low",
      reason: "卡住", status: "pending_customer", ticketRevision: h.store.getTicket("c1")!.revision });
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(calls).toBe(0);
    expect(h.store.getAction(action.id)?.status).toBe("pending_customer");
    h.clock.value += 12 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.store.getAction(action.id)?.status).toBe("expired");
    expect(h.store.eventsFor("c1").some(event => event.type === "action_expired")).toBe(true);
    expect(calls).toBe(1);
  });

  it("結單判斷看得到問真人的內部回答；舊版規則的判斷結果會用新規則重判", async () => {
    const seen: unknown[] = [];
    const h = harness({ judge: (_t, _m, _s, context) => { seen.push(context?.staffAnswers); return Promise.resolve({ close: true, reason: "未收到資料" }); } });
    await h.say("API 連不上");
    const relay = h.store.createRelay("c1", "主機有沒有限制對外連線？", "");
    h.store.answerRelay(relay.id, "讓他給詳細資料，沒回覆就結單", "staff");
    const last = h.store.transcript("c1").at(-1)!;
    h.store.logEvent("close_judged", "c1", { messageId: last.id, stage: "idle", close: false });
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(seen).toEqual([[expect.objectContaining({ question: "主機有沒有限制對外連線？", answer: "讓他給詳細資料，沒回覆就結單" })]]);
    expect(h.requests).toEqual(["未收到資料"]);
  });

  it("超過 48 小時判斷「先不要關」時，之後每天再判斷一次，不會永遠卡住", async () => {
    const stages: number[] = [];
    const h = harness({ judge: (_t, _m, _s, context) => { stages.push(Math.round(context!.idleHours)); return Promise.resolve({ close: stages.length >= 3, reason: "超過兩天沒有收到回覆" }); } });
    await h.say("開不起來");
    h.clock.value += 49 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value + HOUR);
    expect(stages).toHaveLength(1);
    expect(h.requests).toEqual([]);
    h.clock.value += 24 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(stages).toHaveLength(2);
    h.clock.value += 24 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.requests).toEqual(["超過兩天沒有收到回覆"]);
    expect(h.store.eventsFor("c1").filter(event => event.type === "close_judged").map(event => event.data?.stage)).toEqual(["silent", "silent+1", "silent+2"]);
  });

  it("跟進提問已經有客服回答、AI 也轉達後，就算判斷仍說公司欠答覆也不再問真人", async () => {
    const h = harness({ judge: () => Promise.resolve({ close: false, reason: "仍在確認面板問題", followUp: true }) });
    await h.say("面板 500");
    const relay = h.store.createRelay("c1", "跟進：之前答應客戶會再回覆，但已經 24 小時沒有進度。", "");
    h.store.answerRelay(relay.id, "再嘗試一次", "staff");
    h.clock.value += 25 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value + HOUR);
    expect(h.asked).toEqual([]);
    expect(h.store.openRelays("c1")).toHaveLength(0);
  });

  it("答應會再回覆卻閒置超過 24 小時：AI 接回並問真人一次（真人接手的也一樣）", async () => {
    const h = harness({ judge: () => Promise.resolve({ close: false, reason: "等上游回覆維護狀態", followUp: true }) });
    await h.say("VPS 什麼時候好？");
    h.clock.value += 13 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    expect(h.followUps).toEqual([]);
    h.clock.value += 12 * HOUR;
    await h.coordinator.sweepClosable(h.clock.value);
    await h.coordinator.sweepClosable(h.clock.value + HOUR);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]).toContain("等上游回覆維護狀態");
    expect(h.store.getTicket("c1")?.state).toBe("WAITING_STAFF");
    expect(h.store.openRelays("c1")).toHaveLength(1);
    expect(h.requests).toEqual([]);
  });
});

describe("請 AI 轉達（2026-12-17）", () => {
  it("真人接手中也能請 AI 依上下文轉達，發出後仍維持真人接手；已關閉的單不處理", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "第一題的回覆", resolved: false }, { type: "reply", text: "你好，退款已經處理好了，約 3～5 個工作天入帳。", resolved: false }] });
    await h.say("退款好了嗎");
    h.store.updateTicket("c1", { state: "HUMAN" });
    const outcome = await h.coordinator.adminRelay("c1", "staff1", "退款好了 3-5天");
    expect(outcome).toContain("已發給客戶");
    expect(h.sent.at(-1)).toBe("你好，退款已經處理好了，約 3～5 個工作天入帳。");
    // 最後一則是 AI 自己的回覆，轉達的訊息仍要回覆客戶最近的訊息並通知他（客服單 8266）。
    const asked = h.store.transcript("c1").findLast(message => message.role === "customer")!;
    expect(h.replies.at(-1)).toEqual({ replyTo: asked.id, ping: true });
    expect(h.store.getTicket("c1")?.state).toBe("HUMAN");
    expect(h.store.eventsFor("c1").some(event => event.type === "staff_relayed")).toBe(true);
    h.store.updateTicket("c1", { state: "CLOSED" });
    expect(await h.coordinator.adminRelay("c1", "staff1", "再補充")).toBe("這張客服單已經關閉。");
  });
});

describe("客服要求提及（客服單 8266，2026-12-17）", () => {
  it("轉達或回答裡要求提及客戶，AI 沒寫時由程式補上；沒要求或已經寫了就不動", async () => {
    const h = harness({ decisions: [{ type: "reply", text: "收到", resolved: false }, { type: "reply", text: "退款已經處理好了。", resolved: false }] });
    await h.say("退款好了嗎");
    await h.coordinator.adminRelay("c1", "staff1", "跟他說退款好了，提及客戶");
    expect(h.sent.at(-1)).toBe("<@cust> 退款已經處理好了。");
    const reply = { type: "reply", text: "好了", resolved: false } as const;
    expect(withRequestedMention(reply, "退款好了", "cust")).toEqual(reply);
    expect(withRequestedMention({ ...reply, text: "<@cust> 好了" }, "@他一下", "cust")).toMatchObject({ text: "<@cust> 好了" });
    expect(withRequestedMention(reply, "tag 客戶", "cust")).toMatchObject({ text: "<@cust> 好了" });
  });
});
