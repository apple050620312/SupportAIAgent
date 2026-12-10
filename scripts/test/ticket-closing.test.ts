import { describe, expect, it } from "vitest";
import { TicketCoordinator, type AgentDecision, type CloseJudge, type StaffChannel, type TicketDelivery } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";

const DAY = 24 * 60 * 60_000;

function harness(options: { mode?: "test" | "live"; decisions?: AgentDecision[]; judge?: CloseJudge; requestOpen?: boolean } = {}) {
  const clock = { value: 1_000_000 };
  const store = new AgentStore(":memory:", { now: () => clock.value });
  const sent: string[] = [];
  const previews: string[] = [];
  const requests: string[] = [];
  const forced: string[] = [];
  let id = 0;
  const delivery: TicketDelivery = {
    sendToCustomer: (_ticket, text) => { sent.push(text); return Promise.resolve(`out-${++id}`); },
    postPreview: (_ticket, preview) => { previews.push(preview.text); return Promise.resolve(`preview-${++id}`); },
    postActionConfirmation: () => Promise.resolve(),
    postAccessRequest: () => Promise.resolve(),
    requestClose: (_ticket, reason) => { requests.push(reason); return Promise.resolve(); },
    forceClose: (_ticket, reason) => { forced.push(reason); return Promise.resolve(); },
    closeRequestOpen: () => Promise.resolve(options.requestOpen ?? true)
  };
  const staff: StaffChannel = { askStaff: () => Promise.resolve("m"), requestApproval: () => Promise.resolve() };
  const decisions = [...(options.decisions ?? [])];
  const next = (): AgentDecision => decisions.shift() ?? { type: "reply", text: "已處理好了。", resolved: false };
  const coordinator = new TicketCoordinator({
    store, delivery, staff, quietMs: 0,
    agent: { run: () => Promise.resolve({ decision: next(), toolCalls: [], passages: [], rewrites: 0 }) },
    knowledge: { search: () => Promise.resolve([]) },
    tools: () => Promise.resolve({ tools: null }),
    ...(options.judge ? { closeJudge: options.judge } : {})
  });
  coordinator.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務", mode: options.mode ?? "live", serviceRef: null });
  let n = 0;
  const say = async (content: string) => {
    coordinator.customerMessage({ channelId: "c1", messageId: `m${++n}`, authorId: "cust", content, createdAt: clock.value });
    await coordinator.idle();
  };
  return { store, coordinator, clock, sent, previews, requests, forced, say };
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
    expect(h.sent.at(-1)).toContain("請按上方的「同意」");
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
