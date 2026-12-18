import { afterEach, describe, expect, it } from "vitest";
import { generateText, wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { AgentStore } from "@support-ai-agent/store";
import { modelPrices, setUsageSink, usageCost, usageMiddleware, withUsageScope, type UsageRecord } from "@support-ai-agent/agent";

const usage = { inputTokens: { total: 1000, noCache: 800, cacheRead: 200, cacheWrite: 0 }, outputTokens: { total: 300, text: 100, reasoning: 200 } };
const reply = { content: [{ type: "text" as const, text: "好" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] };

afterEach(() => setUsageSink(null));

describe("模型用量與成本統計（2026-12-18）", () => {
  it("中介層記下 token 用量、模型、用途與客服單；內層用途覆蓋外層、客服單沿用", async () => {
    const records: UsageRecord[] = [];
    setUsageSink(record => records.push(record));
    const model = wrapLanguageModel({ model: new MockLanguageModelV4({ doGenerate: [reply, reply] }), middleware: [usageMiddleware("gpt-6-luna")] });
    await withUsageScope({ channelId: "c1" }, () => withUsageScope({ purpose: "grounding" }, () => generateText({ model, prompt: "hi" })));
    await generateText({ model, prompt: "hi" });
    expect(records[0]).toMatchObject({ channelId: "c1", purpose: "grounding", model: "gpt-6-luna", input: 1000, cached: 200, output: 300, reasoning: 200 });
    expect(records[1]).toMatchObject({ channelId: null, purpose: "other" });
  });

  it("依官方單價計算花費，快取輸入用較低單價；沒有單價的模型回傳 null；MODEL_PRICES 可覆蓋", () => {
    const prices = modelPrices({});
    // 800 一般輸入 × 0.10 + 200 快取 × 0.01 + 300 輸出 × 0.50（每百萬 token 美金）
    expect(usageCost(prices, { model: "gpt-6-luna", input: 1000, cached: 200, output: 300 })).toBeCloseTo((800 * 0.10 + 200 * 0.01 + 300 * 0.50) / 1e6, 12);
    expect(usageCost(prices, { model: "unknown", input: 1, cached: 0, output: 1 })).toBeNull();
    expect(modelPrices({ MODEL_PRICES: '{"gpt-6-luna":{"input":1,"output":2}}' })["gpt-6-luna"]).toEqual({ input: 1, output: 2 });
    expect(modelPrices({ MODEL_PRICES: "壞掉的 JSON" })["gpt-6-luna"]?.input).toBe(0.10);
  });

  it("資料庫依用途、模型與客服單彙總用量，營運統計算出回覆速度與真人等待", () => {
    const store = new AgentStore(":memory:");
    const now = Date.now();
    store.recordUsage({ at: now, channelId: "c1", purpose: "agent", model: "gpt-6-luna", input: 100, cached: 0, output: 10, reasoning: 0 });
    store.recordUsage({ at: now, channelId: "c1", purpose: "agent", model: "gpt-6-luna", input: 50, cached: 10, output: 5, reasoning: 1 });
    expect(store.usageRows(now - 1000)).toEqual([{ purpose: "agent", model: "gpt-6-luna", channelId: "c1", calls: 2, input: 150, cached: 10, output: 15, reasoning: 1 }]);
    store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "x", mode: "live" });
    store.logEvent("ticket_opened", "c1", {});
    store.logEvent("reply", "c1", {});
    store.logEvent("turn_interrupted", "c1", {});
    const stats = store.serviceStats(now - 1000);
    expect(stats.firstReplyMedianMs).not.toBeNull();
    expect(stats.interruptions).toBe(1);
  });
});
