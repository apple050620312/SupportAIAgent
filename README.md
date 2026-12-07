# SupportAIAgent

SupportAIAgent 是 Discord 上的自主託管客服代理：它讀完整張客服單、自己查帳戶與伺服器、回覆客戶、在需要時執行操作，不會時問真人並記住答案。Support Core 負責驗證客服單身分、資源歸屬和操作權限。

## 架構

```text
Discord 客服單 → 客服單協調器 → 代理（Vercel AI SDK）→ Support Core → WHMCS／Pterodactyl
                     ↕ 管理頻道（問真人、核准、學習通知）　↕ SQLite（狀態、逐字稿、知識）
```

Support Core 透過可信任的 Discord 身分查找綁定的 WHMCS 客戶，核對服務歸屬後才解析遊戲伺服器。供應商憑證由各介接器保管。測試模式下回覆只貼到私人預覽討論串，正式模式直接回覆客戶。 [系統架構](docs/architecture.md) · [授權邊界](docs/security-boundaries.md)

## 專案結構

| 路徑 | 職責 |
| --- | --- |
| `apps/support-core` | 健康檢查、業務邏輯、授權和客服 API。 |
| `packages/agent` | 自主客服代理：工具迴圈、客服單協調器、自動學習與檢索。 |
| `packages/store` | SQLite 持久層：客服單、逐字稿、操作、知識、回饋、指標。 |
| `packages/agent-loop` | 舊版草稿代理（僅供舊評估腳本使用，將移除）。 |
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

## 自主客服代理

```bash
cp .env.agent.example .env.agent   # 填入設定
pnpm start:agent
```

- **測試模式**（`AGENT_DELIVERY_MODE=test`，預設）：AI 照正式流程處理，但回覆只貼到客服單內的私人「AI 測試模式預覽」討論串，客服可按 👍／👎 並填寫正確回覆，AI 會從中學習。客戶看不到任何東西。
- **正式模式**（`live`）：直接回覆客戶，可用 `AGENT_LIVE_CATEGORY_IDS` 逐分類開放。
- **問真人**：AI 不確定時告知客戶「正在確認」，在管理頻道提問；客服按「回答」後，AI 用答案續答客戶並記住通用的部分。
- **接手**：客服在客服單發言時 AI 自動讓出；輸入 `!ai` 或按「交還 AI」恢復。
- **操作**：重啟、開關機由客戶本人按確認；重灌、改設定、寫檔由客服在管理頻道核准。
- **學習**：自動生效並在管理頻道通知，可一鍵撤銷；價格、退款、政策類需擁有者批准。
- **管理頻道指令**：`!ai 狀態 [天數]`、`!ai 待批准`、`!ai 教 <規定>`。
- **歷史學習**：`pnpm ingest:history --history <categorised.jsonl>`，自動排除黃金測試集。

設計與決策：[自主代理設計](docs/superpowers/specs/2026-12-07-autonomous-agent-design.md) · [ADR 0009](docs/decisions/0009-sqlite-agent-store.md) · [ADR 0010](docs/decisions/0010-autonomous-replies-and-test-mode.md) · [ADR 0011](docs/decisions/0011-automatic-learning.md)

啟用帳戶查詢前，依序驗證 GetClientID、服務歸屬、Pterodactyl external ID 對應及金鑰權限。目標版本為 WHMCS 9.0.9 與 Pterodactyl 1.15.1。 [GetClientID 手動測試](docs/testing-get-client-id.md) · [供應商唯讀契約](docs/integrations/read-only-providers.md) · [實作狀態](docs/implementation-status.md)

Core 權限矩陣要求受限重啟通過確認與頻率限制，並要求高風險變更取得針對確切操作的單次人工核准。這些寫入能力目前由離線原型驗證，正式核准介面及供應商操作結果仍待驗證。 [Support Core 權限矩陣](docs/decisions/0008-support-core-permission-matrix.md) · [PteroAI 能力移轉](docs/integrations/pteroai.md)
