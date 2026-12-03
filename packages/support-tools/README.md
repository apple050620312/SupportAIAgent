# Support Core 離線測試工具

`@support-ai-agent/support-tools` 提供 `createHostingTools`，供 `pnpm demo:mock` 與離線回歸測試呼叫 Support Core。工具依 `@support-ai-agent/contracts` 驗證輸入與輸出，透過可信任的客服單憑證存取 Core。Core 自行驗證身分、服務歸屬及操作權限。

Discord 草稿流程使用 [Vercel AI SDK 代理](../agent-loop/README.md) 提供的四項 T0 唯讀工具。
