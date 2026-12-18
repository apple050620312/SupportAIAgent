import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { AgentStore } from "@support-ai-agent/store";
import { SupportAgent, activeStatusSummary, expandTimestamps, loadProcedures, monitorStates, parseNotice, statusReport, type StatusMessage } from "@support-ai-agent/agent";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
let callId = 0;
const call = (name: string, input: unknown = {}) => ({ content: [{ type: "tool-call" as const, toolCallId: `c${++callId}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] });

const now = Date.parse("2026-12-18T12:00:00Z");
const hetrix = (target: string, state: "UP" | "DOWN", at: number): StatusMessage => ({ channelId: "status", kind: "status", at, content: "",
  embeds: [{ title: null, description: `${target} is now ${state}\nDowntime: 5 hr 34 min\nTarget: Server Agent` }] });
const seconds = (ms: number) => Math.floor(ms / 1000);
const maintenance = (status: string, start: number, end: number, kind: StatusMessage["kind"] = "maintenance"): StatusMessage => ({
  channelId: kind === "customer" ? "customer" : "maint", kind, at: start - 3_600_000,
  content: `# 維護排程\n我們將進行日常維護與節點設備更新。\n- 維護原因：日常維護\n- 影響服務：TW-VPS 系列服務。\n- 維護時間：<t:${seconds(start)}:F> ~ <t:${seconds(end)}:f>（提早結束不另行通知）\n- 維護狀態：__**${status}**__`,
  embeds: [] });

describe("公告與即時狀態（2026-12-18）", () => {
  it("即時狀態每個監控目標只留最新一則", () => {
    const states = monitorStates([hetrix("TW-Extreme-B", "DOWN", now - 7_200_000), hetrix("TW-Extreme-B", "UP", now - 3_600_000), hetrix("Store", "DOWN", now - 600_000)]);
    expect(states.find(state => state.target === "TW-Extreme-B")?.up).toBe(true);
    expect(states.find(state => state.target === "Store")?.up).toBe(false);
  });

  it("維護公告解析出影響服務、時間與狀態；時間戳換成台灣時間", () => {
    const notice = parseNotice(maintenance("🟡 進行中", now - 3_600_000, now + 3_600_000))!;
    expect(notice).toMatchObject({ title: "維護排程", affected: "TW-VPS 系列服務。", finished: false });
    expect(expandTimestamps(`<t:${seconds(now)}:F>`)).toBe("12-18 20:00（台灣時間）");
  });

  it("只有離線的目標與進行中的維護會自動附上；公開頻道不含客戶公告", () => {
    const messages = [hetrix("Store", "DOWN", now - 600_000), hetrix("TW-Light-A", "UP", now - 600_000),
      maintenance("🟡 進行中", now - 3_600_000, now + 3_600_000), maintenance("🟢 已完成", now - 9_000_000, now - 7_200_000),
      maintenance("🟡 進行中", now - 3_600_000, now + 3_600_000, "customer")];
    const ticket = activeStatusSummary(messages, now, true)!;
    expect(ticket).toContain("Store 目前離線");
    expect(ticket).not.toContain("TW-Light-A");
    expect(ticket.match(/維護排程/gu)?.length).toBe(2);
    const publicView = activeStatusSummary(messages.filter(message => message.kind !== "customer"), now, false)!;
    expect(publicView.match(/維護排程/gu)?.length).toBe(1);
    expect(activeStatusSummary([maintenance("🟢 已完成", now - 9_000_000, now - 7_200_000)], now, true)).toBeUndefined();
  });

  it("工具內容可依節點篩選，並標示進行中或已完成", () => {
    const report = statusReport([hetrix("TW-Extreme-B", "UP", now - 600_000), hetrix("Store", "UP", now - 600_000),
      maintenance("🟢 已完成", now - 9_000_000, now - 7_200_000)], now, true, "extreme");
    expect(report).toContain("TW-Extreme-B：正常");
    expect(report).not.toContain("Store：");
    expect(statusReport([maintenance("🟢 已完成", now - 9_000_000, now - 7_200_000)], now, true)).toContain("已完成");
  });

  it("代理每輪看得到進行中的維護，也能用工具查公告", async () => {
    const reads: (string | undefined)[] = [];
    const mock = new MockLanguageModelV4({ doGenerate: [call("service_announcements", { keyword: "TW-VPS" }), call("reply_to_customer", { message: "目前 VPS 正在維護。" })] });
    const store = new AgentStore(":memory:");
    const ticket = store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務 - 伺服器問題", mode: "test" });
    await new SupportAgent({ model: mock }).run({ ticket, transcript: [], tools: null, knowledge: { search: () => Promise.resolve([]) },
      activeStatus: "- 維護排程｜影響：TW-VPS 系列服務", readStatus: keyword => { reads.push(keyword); return Promise.resolve("即時狀態：正常"); } });
    expect(JSON.stringify(mock.doGenerateCalls[0]?.prompt)).toContain("目前進行中的維護與異常");
    expect(reads).toEqual(["TW-VPS"]);
  });
});

describe("內部作業流程（2026-12-18）", () => {
  it("內建模組包安裝流程讀得到，Forge 版本格式寫清楚", async () => {
    const procedures = await loadProcedures();
    const modpack = procedures.find(procedure => procedure.name === "modpack-install");
    expect(modpack?.text).toContain("1.20.1-47.4.0");
    expect(modpack?.text).toContain("ask_staff");
  });

  it("read_procedure 回傳流程內容，工具說明列出可讀的流程", async () => {
    const mock = new MockLanguageModelV4({ doGenerate: [call("read_procedure", { name: "modpack-install" }), call("reply_to_customer", { message: "我照流程處理。" })] });
    const store = new AgentStore(":memory:");
    const ticket = store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務 - 伺服器問題", mode: "test" });
    await new SupportAgent({ model: mock, procedures: await loadProcedures() }).run({ ticket, transcript: [], tools: null, knowledge: { search: () => Promise.resolve([]) } });
    expect(JSON.stringify(mock.doGenerateCalls[0]?.tools)).toContain("modpack-install");
    expect(JSON.stringify(mock.doGenerateCalls[1]?.prompt)).toContain("FORGE_VERSION");
  });
});
