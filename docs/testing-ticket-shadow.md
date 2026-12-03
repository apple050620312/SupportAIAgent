# Discord 客服草稿試行

超大 GPT（`1527630462590128128`）使用同一個 Discord client 與 Gateway 登入，在管理伺服器（`1369659107375841340`）處理管理流程，在主伺服器（`1209854332741222490`）觀察客服單。SupportAIAgent 在已納入客服單的私人審閱討論串發佈草稿，客服人員審閱後自行回覆。CoffeeBot 繼續處理正式客服單。

## 首次啟用前

1. 確認超大 GPT 已加入主伺服器。操作者已於 2026-12-01 確認。
2. 在 Discord Developer Portal 核對 **Message Content Intent** 與 **Server Members Intent**。前者用於讀取客服單文字、嵌入訊息和審閱指令，後者用於列出客服身分組成員及驗證討論串成員。啟動器還會要求 **Guilds** 與 **Guild Messages**。
3. 核對 bot 在各分類新建文字頻道的實際權限，包括客服單 bot 對個別頻道的權限覆寫。

   | 客服單分類 | ID |
   | --- | --- |
   | 一般支援 | `1503929149625209033` |
   | 帳務支援 | `1503929210748801148` |
   | 售後支援 | `1503929271301967943` |

   授予 **View Channel** 和 **Read Message History** 以讀取開單嵌入訊息與客戶訊息。授予 **Create Private Threads**、**Send Messages in Threads** 和 **Manage Threads** 以建立及查詢私人審閱討論串並發佈草稿。上層頻道維持禁止 **Send Messages**。個別頻道的權限覆寫可能影響分類所授予的權限。觀察器從頻道建立時就須能存取，才能接收開單事件。
4. 核對客服身分組 `1211252450066169948` 成員的 **View Channel**、**Read Message History** 與 **Send Messages in Threads** 權限。伺服器擁有者與具備 **Administrator** 或 **Manage Threads** 權限者可檢視私人討論串。將這些權限限於可信任的客服人員與觀察器。透過客服身分組授予上層頻道的權限，移除身分組時也能撤銷既有草稿的存取權。
5. 由操作者檢查並輪替 CoffeeBot 原版程式內的 Pterodactyl 金鑰，確認觀察器設定的 Panel 憑證仍有效。

## 啟動與驗證服務

透過 `support-ai-discord-management.service` 執行觀察器。啟動腳本在專案根目錄執行 `pnpm start:discord-management`，讀取權限為 `0600` 的 `~/.config/support-ai-agent/discord-bot-token`，並沿用 sub2api 金鑰載入腳本和 Discord REST 預載設定。這個 bot token 供該 systemd 程序專用。 [服務復原手冊](discord-management-recovery.md)

若要先檢查連線與存取權限，在 `~/.config/support-ai-agent/support-ai-discord-management.service` 的 `[Service]` 區段填入以下設定。

```ini
Environment=TICKET_OBSERVER_ENABLED=true
Environment=SHADOW_AUTO_ADMIT=false
Environment=SHADOW_TICKET_CHANNEL_IDS=
```

啟動器會載入權限為 `0600` 的 `.env.ticket-support`，服務單元的納入設定優先。健康檢查啟動管理與觀察兩個介面，確認可讀取管理頻道與三個客服分類，此時客服單納入維持暫停。

```bash
# 若 /etc 的 overlay 已重建，先恢復服務註冊。
systemctl enable ~/.config/support-ai-agent/support-ai-discord-management.service
systemctl daemon-reload
systemctl restart support-ai-discord-management.service
systemctl status support-ai-discord-management.service --no-pager
invocation_id=$(systemctl show support-ai-discord-management.service -p InvocationID --value)
journalctl --utc "_SYSTEMD_INVOCATION_ID=$invocation_id" \
  --grep='^Discord 管理 bot 已就緒|^客服單觀察器已就緒' --no-pager
```

在就緒日誌確認管理頻道 `1577250837955350628` 可存取、三個客服分類 ID 正確，且顯示「客服單納入已暫停」。新建客服單的實際權限及開單事件另行核對。若要恢復只有管理功能，移除服務單元的 `TICKET_OBSERVER_ENABLED` 後重新載入及重啟。

操作者確認權限並授權後，在 `.env.ticket-support` 設定 `SHADOW_AUTO_ADMIT=true`、將 `SHADOW_TICKET_CHANNEL_IDS` 留空，以納入三個分類的新客服單。從服務單元移除兩項覆寫，再重新載入、重啟並確認日誌顯示「客服單納入已啟用」。要暫停納入時，恢復覆寫後重新載入及重啟。

若只試行個別客服單，在 `.env.ticket-support` 設定 `SHADOW_AUTO_ADMIT=false` 並填入 `SHADOW_TICKET_CHANNEL_IDS`。

## 觀察器設定

| 設定 | 用途 |
| --- | --- |
| `TEST_TICKET_GUILD_ID` | 主伺服器 ID `1209854332741222490`。 |
| `SHADOW_AUTO_ADMIT` | 預設 `true`，觀察新建文字頻道並掃描現有客服單。設為 `false` 且允許清單為空時暫停納入。 |
| `SHADOW_AUTO_ADMIT_CATEGORY_IDS` | 必填。填入上表以逗號分隔的分類 ID。 |
| `SHADOW_TICKET_CHANNEL_IDS` | 選填。以逗號分隔頻道 ID。已存在的客服單須有可辨識的置頂開單訊息，客戶也須仍可發送訊息。 |
| `TICKET_STAFF_ROLE_IDS` | 必填。以逗號分隔審閱者身分組 ID。試行使用 `1211252450066169948`。 |
| `TICKET_CONTEXT_KEY` | 簽發有效期 60 秒的客服單憑證。 |
| `TICKET_SUPPORT_ACK`、`GETCLIENTID_REVIEW_ACK`、`PTERODACTYL_EXTERNAL_ID_ACK` | 客服單授權、身分契約與服務對應的確認設定。 |
| `WHMCS_BASE_URL`、`WHMCS_API_IDENTIFIER`、`WHMCS_API_SECRET` | WHMCS 安裝根網址與唯讀憑證。 |
| `PTERODACTYL_BASE_URL`、`PTERODACTYL_APPLICATION_API_KEY`、`PTERODACTYL_CLIENT_API_KEY` | Panel 安裝根網址 `https://panel.coffeehost.net`，以及用於查詢 external ID 與資源的金鑰。 |
| `AGENT_LIVE_MODEL`、`MODEL_PROVIDER`、`MODEL_ID` | 設定 `AGENT_LIVE_MODEL=1` 啟用線上模型。試行使用 `MODEL_PROVIDER=sub2api`，可用 `MODEL_ID` 指定模型。 |
| `SUPPORT_CORE_PORT` | 選填。本機連接埠預設 `3001`。 |
| `SUPPORT_KNOWLEDGE_ROOT`、`KB_INDEX_PATH`、`EMBEDDING_PROVIDER` | 共用知識庫設定。可直接使用本機 Markdown，或用官方 OpenAI 嵌入向量進行語意搜尋。 |

## 客服單與帳戶查詢

頻道建立後，觀察器最多等待 30 秒，查找 CoffeeBot（`1484835764184547368`）發送且只提及一位客戶的開單嵌入訊息。只有該客戶的訊息可以觸發草稿。生成與發佈前都會核對客戶在頻道的直接權限及上層分類。客服人員回覆後，下一則客戶訊息仍會在同一個討論串產生草稿。關閉或刪除頻道、移動分類、刪除開單訊息、客戶失去發訊權限或 Discord 斷線，都會撤銷當前資格。重啟會清除待審草稿 ID。

啟用自動納入且允許清單為空時，觀察器在啟動時及之後每 30 分鐘掃描設定的客服分類。缺少開單嵌入訊息時，會用可驗證的首則客戶訊息作者辨識客戶。無法驗證作者時會記錄並留給人工處理。

每次掃描最多為每張客服單補回一份草稿，處理最新且尚未回答的客戶訊息。補回的草稿在 `shadow_draft` 日誌中帶有 `source` 值 `backfill`。補稿沿用即時訊息的草稿與人工轉介流程，也會沿用既有私人審閱討論串，包括仍使用舊名稱的討論串。

觀察器在執行代理前將要處理的訊息 ID 寫入 `.ticket-shadow/started/` 的各客服單紀錄，重啟後依 ID 跳過已處理的訊息。舊版空白開始標記或舊對話檔沒有訊息 ID，掃描會依現有草稿的發佈時間辨識已處理的歷史訊息。若只有舊版紀錄且找不到已發佈草稿，會等待下一則客戶訊息。

Support Core 以已驗證的 Discord 使用者作為查詢身分。它呼叫 WHMCS 的 `GetClientID` 和 `GetClientsDetails` 確認客戶為有效狀態，再以 `GetClientsProducts` 列出服務。開單訊息中的 WHMCS 服務連結須對應客戶擁有且有效的 Pterodactyl 服務。若無服務提示而只有一項符合條件的服務，可直接選用。有多項時則維持未選擇狀態。Core 核對歸屬後才透過 external ID 查詢 Pterodactyl，且只送出 GET 請求。

Vercel AI SDK 代理透過 Core 取得共用知識、已驗證的伺服器狀態與自有帳單。帳單查詢的正式環境驗證仍待確認 WHMCS 角色權限。WHMCS 查詢失敗時，已納入的客服單仍可查詢共用知識。試行的日誌工具尚無實際資料來源。啟動器讀取已發佈的 Markdown 和既有索引，索引建置由其他指令處理。 [供應商唯讀契約](integrations/read-only-providers.md) · [PteroAI 能力盤點](evals/pteroai-capability-audit.md)

觀察器透過已驗證的 Discord 事件與開單訊息建立客服單脈絡，納入狀態留在記憶體。帳戶與伺服器資料由 WHMCS 和 Pterodactyl 提供，無須讀取 CoffeeBot 的 MongoDB。離線測試使用模擬的 Gateway、HTTP 供應商與模型驗證流程。 [觀察器程式](../scripts/lib/ticket-observer.ts) · [離線測試](../scripts/test/ticket-observer.test.ts)

## 審閱草稿

機器人建立「客服草稿審閱」私人討論串後，先掃描身分組的全部成員，再送出「正在初始化討論串...」，並把同一則訊息編輯成逐一提及每位成員（`<@USER_ID>`，以空格分隔）後保留。這個順序用於避免發送提及通知；不使用身分組提及，因為它在私人頻道會跳過部分成員。請在 `TICKET_STAFF_ROLE_IDS` 設定這個身分組。每次發佈前，觀察器會向 Discord 查詢討論串成員。至少一位通過驗證且可檢視上層頻道的客服人員已加入時，才會發佈草稿。`openThread.individualMentions` 記錄編輯結果（含提及人數），`openThread.reviewers` 在取得身分組名單時記錄未加入的成員 ID。`publish.reviewers` 在無符合條件者時記錄發佈失敗及客服單頻道 ID，並保留討論串。

在私人討論串依草稿 ID 使用 `!draft <id> accept`（直接採用）、`!draft <id> edit <replacement>`（修改後採用）或 `!draft <id> reject`（拒絕）。客服單資格撤銷時，觀察器會讓待審草稿失效並嘗試移除草稿訊息。程序結束後，客服人員可移除過期的討論串。

`.ticket-shadow/verdicts.jsonl` 保存時間、客服單頻道 ID、審閱結果與客服人員 ID，草稿及改寫文字不會寫入此檔。分別統計直接採用、修改後採用及拒絕的筆數。採用率為前兩項加總除以審閱總數。

使用 `pnpm eval:mock` 離線驗證頻道建立、開單身分、服務歸屬、知識庫搜尋、Panel 唯讀 GET、私人草稿發佈、憑證過期與審閱紀錄。正式 Discord 事件及有效權限由操作者核對。

## 原版 bot 測試入口

`pnpm start:ticket-support` 提供原版 CoffeeBot 的手動測試入口，會載入原 bot 的 token 與 Mongoose 模型。現行試行使用上方的 systemd 服務。 [原版 bot 隔離測試指南](testing-ticket-baseline.md)
