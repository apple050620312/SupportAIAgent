import { describe, expect, it } from "vitest";
import { liveProvider } from "@support-ai-agent/agent";

describe("模型供應商", () => {
  it("官方 OpenAI 端點只限正式模式；其他情況要用 sub2api", () => {
    const base = { AGENT_LIVE_MODEL: "1", OPENAI_API_KEY: "sk-test", SUB2API_API_KEY: "sub-test" };
    expect(() => liveProvider({ ...base, MODEL_PROVIDER: "openai" })).toThrow(/只限正式環境的正式模式/u);
    expect(() => liveProvider({ ...base, MODEL_PROVIDER: "openai", AGENT_DELIVERY_MODE: "test" })).toThrow(/只限正式環境的正式模式/u);
    expect(() => liveProvider({ ...base, MODEL_PROVIDER: "openai", AGENT_DELIVERY_MODE: "live" })).not.toThrow();
    expect(() => liveProvider({ ...base, MODEL_PROVIDER: "sub2api" })).not.toThrow();
  });
});

describe("串流送出", () => {
  it("用串流送出請求，組回完整的文字、推理、工具呼叫與用量", async () => {
    const { generateText, simulateReadableStream, wrapLanguageModel } = await import("ai");
    const { MockLanguageModelV4 } = await import("ai/test");
    const { streamingMiddleware } = await import("@support-ai-agent/agent");
    const usage = { inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 7, text: 3, reasoning: 4 } };
    let streamed = 0;
    const model = new MockLanguageModelV4({
      doGenerate: () => { throw new Error("不應該用同步請求"); },
      doStream: () => {
        streamed++;
        return Promise.resolve({ stream: simulateReadableStream({ chunks: [
          { type: "stream-start", warnings: [] },
          { type: "reasoning-start", id: "r1" }, { type: "reasoning-delta", id: "r1", delta: "想一下" },
          { type: "reasoning-end", id: "r1", providerMetadata: { openai: { itemId: "rs_1" } } },
          { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: "答案" }, { type: "text-delta", id: "t1", delta: "是 42" }, { type: "text-end", id: "t1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage }
        ] as never[] }) });
      }
    });
    const result = await generateText({ model: wrapLanguageModel({ model, middleware: streamingMiddleware() }), prompt: "?" });
    expect(streamed).toBe(1);
    expect(result.text).toBe("答案是 42");
    expect(result.reasoningText).toBe("想一下");
    expect(result.usage.outputTokens).toBe(7);
  });
});
