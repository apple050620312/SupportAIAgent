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
