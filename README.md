# SupportAIAgent

SupportAIAgent 協助 Discord 客服人員處理託管服務問題。Vercel AI SDK 負責查找知識與產生草稿，Support Core 負責驗證客服單身分、資源歸屬和操作權限。

## 架構

```text
Discord 客服單 → SupportAIAgent（Vercel AI SDK）→ Support Core → WHMCS／Pterodactyl
```

Support Core 透過可信任的 Discord 身分查找綁定的 WHMCS 客戶，核對服務歸屬後才解析遊戲伺服器。供應商憑證由各介接器保管。Discord 觀察器只在私人討論串發佈草稿，由客服人員審閱並回覆。 [系統架構](docs/architecture.md) · [授權邊界](docs/security-boundaries.md)

## 專案結構

| 路徑 | 職責 |
| --- | --- |
| `apps/support-core` | 健康檢查、業務邏輯、授權和客服 API。 |
| `packages/agent-loop` | Vercel AI SDK 代理、唯讀工具、證據檢查與對話紀錄。 |
| `packages/contracts` | 共用 TypeBox schema 與 TypeScript 型別。 |
| `packages/whmcs` | Discord 綁定、客戶狀態與客戶服務查詢。 |
| `packages/pterodactyl` | Pterodactyl 服務對應、伺服器狀態及資源介面。 |
| `packages/provider-http` | 供應商介接器共用的受限 HTTP 傳輸。 |
| `packages/trusted-context` | 可信任 bot 簽發的短效客服單憑證。 |
| `packages/ticket-bridge` | 客服單生命週期、人工接手及訊息發送介面。 |
| `packages/support-tools` | 離線展示與回歸測試的 Core 工具封裝。 |
| `packages/learning` | 離線人工審閱回饋原型。 |
| `docs` | 架構、測試與操作指南、整合調查和決策紀錄。 |

## 開發與離線測試

需要 Node.js 24.16 以上版本與 pnpm。

```sh
corepack enable
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm dev
```

若環境無法安裝全域 Corepack shim，可在指令前加上 `corepack`，例如 `corepack pnpm install`。預設的 `pnpm dev` 與 `pnpm start` 提供 `GET http://127.0.0.1:3000/health`。請求日誌包含 Fastify 請求 ID，呼叫端可以用 `x-correlation-id` 串連紀錄。

```sh
pnpm demo:mock
pnpm demo:vercel
pnpm eval:mock
```

上述離線展示使用合成資料、模擬模型及 Fastify injection。測試涵蓋客戶身分、服務歸屬、唯讀診斷、受限重啟、核准變更、知識庫與人工接手。需要客服 API 時，由呼叫端透過 `buildApp({ readOnly: ... })` 提供可信任的客服單狀態、資源選擇與工具稽核。 [唯讀測試指南](docs/testing-read-only-support.md) · [Vercel AI SDK 代理](packages/agent-loop/README.md)

## 客服知識庫

將可分享給客戶且已審閱的 UTF-8 Markdown 放在 Git 忽略的 `knowledge/`，或在 `.env.ticket-support` 以 `SUPPORT_KNOWLEDGE_ROOT` 指定絕對路徑。執行 `pnpm knowledge:check` 檢查本機資料。助理透過 Core 搜尋共用知識並引用來源，資料不足時請客服人員協助。 [知識庫指南](docs/support-knowledge.md) · [文章範本](docs/examples/support-knowledge-article.md)

## Discord 草稿模式

`pnpm start:discord-management` 啟動管理 bot，並依設定掛載客服單觀察器。Vercel AI SDK 代理定義知識庫搜尋、自有伺服器狀態、已遮蔽的伺服器日誌及自有帳單四項 T0 工具。試行階段提供知識庫與狀態查詢，日誌和帳單尚無實際資料來源。 [Discord 草稿試行](docs/testing-ticket-shadow.md) · [服務復原手冊](docs/discord-management-recovery.md)

啟用帳戶查詢前，依序驗證 GetClientID、服務歸屬、Pterodactyl external ID 對應及金鑰權限。目標版本為 WHMCS 9.0.9 與 Pterodactyl 1.15.1。 [GetClientID 手動測試](docs/testing-get-client-id.md) · [供應商唯讀契約](docs/integrations/read-only-providers.md) · [實作狀態](docs/implementation-status.md)

Core 權限矩陣要求受限重啟通過確認與頻率限制，並要求高風險變更取得針對確切操作的單次人工核准。這些寫入能力目前由離線原型驗證，正式核准介面及供應商操作結果仍待驗證。 [Support Core 權限矩陣](docs/decisions/0008-support-core-permission-matrix.md) · [PteroAI 能力移轉](docs/integrations/pteroai.md)
