# SupportAIAgent 架構

## 系統關係

```mermaid
flowchart LR
  Discord["Discord 客服單"] --> Observer["超大 GPT 觀察器"]
  Observer --> Agent["SupportAIAgent（Vercel AI SDK）"]
  Agent --> Core["Support Core（授權與政策）"]
  Core --> Knowledge["共用 Markdown 知識庫"]
  Core --> WHMCS["WHMCS（客戶、帳務與服務）"]
  Core --> Pterodactyl["Pterodactyl（遊戲伺服器）"]
  Observer --> Review["私人草稿審閱討論串"]
```

`pnpm start:discord-management` 在同一個 Discord client 上提供知識庫管理與客服單觀察。觀察器依 CoffeeBot 的開單嵌入訊息及 Discord 頻道權限建立可信任的客服單脈絡。每次生成及發佈都會重新核對脈絡，草稿只送到經驗證的私人審閱討論串。客服人員審閱後自行回覆。 [Discord 草稿試行](testing-ticket-shadow.md)

## 相依方向與授權

`HostingSupportService` 透過 `CustomerIdentityResolver`、`HostingServiceProvider` 和 `GameServerProvider` 等 domain ports 使用供應商資料。介接器將上游回應轉為最小的共用資料結構。客服 API 透過 `TicketAccessProvider` 查核客服單狀態，以可信任的 Discord 身分和關聯 ID 建立 `ActorContext`。

1. 解析 Discord 使用者綁定的 WHMCS 客戶並驗證帳戶狀態。
2. 取得或選擇該客戶的託管服務，重新核對服務歸屬。
3. 透過已確認歸屬的服務解析對應的 Pterodactyl 資源。
4. 檢查當前客服單狀態、工具權限及操作政策後執行。

`serviceRef` 只能從已驗證歸屬的服務中選擇資源。客戶 ID、伺服器 UUID 和存取權限均由可信任程式解析，回應只包含操作需要的最少資料。 [授權邊界](security-boundaries.md)

## Vercel AI SDK 代理

`packages/agent-loop` 使用 `ToolLoopAgent` 和 Responses API。模型只取得四項 T0 工具。服務、日誌與帳單查詢的選擇範圍由呼叫端和 Core 決定。每輪以客服單脈絡隔離本機對話紀錄。

- `search_support_knowledge` 搜尋共用知識。
- `get_my_server_status` 讀取客服單對應的自有伺服器狀態。
- `get_server_logs` 支援讀取有大小限制且已遮蔽的伺服器日誌。
- `get_invoice` 支援讀取客服單對應的自有帳單。

試行的觀察器目前接入知識庫和狀態查詢。日誌及帳單的介面和授權已有離線測試。 [代理套件說明](../packages/agent-loop/README.md)

## Markdown 知識庫

`SupportKnowledgeService` 透過 `SupportKnowledgeProvider` 查找管理者指定的本機文件。索引支援中英文詞彙搜尋，設定後可使用官方 OpenAI 嵌入向量進行語意搜尋。Core 的 `search_support_knowledge` 與 `read_support_article` 路由接受搜尋文字或帶版本的文章參考值，每次讀取有行數上限。Vercel 代理取得可用段落，檢查草稿的引用、內容與帳戶查詢結果，資料不足時請客服人員協助。 [知識庫設定](support-knowledge.md)

## HTTP 與稽核

預設啟動提供 `GET /health`。顯式傳入 `readOnly` 相依項目後，`buildApp` 才註冊 `/v1/me` 下的身分、服務、伺服器、帳單、知識庫及人工接手路由，以及受權限約束的操作原型。客服 API 驗證 bot 簽發的憑證與請求 schema，並在耗時查詢後再次核對客服單權限才釋出資料。

預期失敗回傳穩定代碼，例如 `IDENTITY_NOT_LINKED`、`SERVICE_NOT_FOUND`、`SERVER_NOT_FOUND` 與 `UPSTREAM_UNAVAILABLE`。工具回應及操作日誌只使用經過整理的資料與錯誤。客服 API 的工具呼叫需寫入稽核，選填的營運稽核可將操作、結果及關聯 ID 送往經審查的客服人員頻道。 [權限矩陣](decisions/0008-support-core-permission-matrix.md) · [唯讀測試指南](testing-read-only-support.md)

## 操作與審閱

Core 具備受限重啟及精確變更核准原型。重啟需驗證狀態、確認及頻率限制。其他變更須由受信任的人工核准介面批准確切操作，Core 在執行前再驗證歸屬，並一次性消耗核准。試行的 Discord 觀察器以唯讀權限生成草稿。去識別化回饋與共用知識更新須經人工審閱。 [變更核准設計](decisions/0006-approved-provider-mutations-and-learning-loop.md) · [實作狀態](implementation-status.md)
