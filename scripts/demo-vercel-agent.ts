import { resolve } from "node:path";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import { createMockSupport, MOCK_SCOPE } from "./lib/mock-support.js";
import { createDemoModel, demoRunner } from "./lib/vercel-agent-demo.js";

const live = process.env.AGENT_LIVE_MODEL === "1";
console.log(live ? "已啟用線上 Responses API 模型，託管服務與 Discord 使用合成資料。" : "離線展示使用模擬模型、Support Core 與合成供應商資料。");
const harness = createMockSupport();
try {
  const runner = demoRunner(harness, resolve(".agent-history", live ? "live-demo" : "mock-demo"), live ? createLiveModel() : createDemoModel(), undefined, undefined, live ? createLiveDraftVerifier() : undefined);
  const { reply } = await runner.run({ sessionId: MOCK_SCOPE.channelId, ticketToken: await harness.bridge.contextForCustomer(MOCK_SCOPE), prompt: "status" }, new AbortController().signal);
  console.log(reply);
} catch {
  // 供應商錯誤可能含有憑證或請求內容，僅輸出固定失敗訊息。
  console.error("客服代理展示執行失敗。");
  process.exitCode = 1;
} finally { await harness.app.close(); }
