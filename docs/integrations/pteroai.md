# PteroAI 移轉與取代基準

## 調查範圍

本文件根據 `PteroAI-main.zip` 的原始 Python 程式碼整理。壓縮檔只讀，沒有把原始碼複製到本 repository，也沒有使用其中的憑證或啟動它。

檢查的主要檔案是 `bot.py`、`core/classes.py`、`cmds/cmd.py`、`cmds/event.py`、`cmds/developer.py`、`cmds/manage.py`、`cmds/context_menu.py` 與 `data/tools.json`。

## PteroAI 實際提供的能力

### 客服與伺服器流程

- `cmds/event.py` 監聽客服頻道建立及互動事件，從 Discord 元資料取得作者、Pterodactyl identifier 及 internal ID。
- `cmds/cmd.py` 的 `Cmd.ai` 會嘗試用 `GetClientID` 及 `GetClientsProducts` 找 WHMCS 服務，再讓客戶選服務。
- 提供安裝卡住、伺服器無法啟動及自訂問題等入口。
- 啟動流程會先收集 Console，然後把結果交給 `PteroAI.chat`。

### PteroAI 工具

`core/classes.py` 的 `PteroAI` 對模型暴露：

- Console WebSocket 讀取
- 檔案列表與檔案讀取
- 檔案寫入與移動
- 讀取及修改 startup 變數或 Docker image
- reinstall

另外 `cmds/event.py` 會直接呼叫 application API 做 suspend/unsuspend。這些不是單純的客服查詢，而是會改變伺服器或客戶資料的操作。

### 其他功能

- `cmds/manage.py` 有 PayUNi 交易查詢。
- `cmds/developer.py` 提供 bot owner 執行 Python `exec`、載入、卸載及重載 extension。
- `cmds/context_menu.py` 定義 Minecraft 錯誤與 MTR context menu，但目前 callback 在實際分析程式前就 `return`，因此該分析路徑在 supplied archive 中是停用的。
- `cmds/cmd.py` 的 `Cmd.ai` 也在主要流程開始處直接 `return`，所以該 hybrid command 在 supplied archive 中沒有實際執行後續流程；`event.py` 仍保留另一條互動路徑。

## PteroAI 的整合方式

`core/classes.py` 的 `Request` 直接建立 WHMCS 與 Pterodactyl HTTP 請求。WHMCS 使用 `/includes/api.php` 和 `GetClientID`、`GetClientsProducts`；Pterodactyl 同一個類別同時使用 application API key、client API key 及 WebSocket token。

`PteroAI` 建構子直接接收 Discord author、Pterodactyl identifier 及 internal ID。後續模型工具呼叫不再經過 Support Core，也沒有每次操作重新驗證 ticket、Discord actor、WHMCS client 或服務所有權。

## 已確認的安全問題

- `Cmd.ai` 接受可由呼叫者提供的 `uid`，若重新啟用，會把任意 Discord ID 帶入 `GetClientID`。這不符合可信 actor context 規則。
- 互動 custom ID 內含作者 ID、Pterodactyl identifier 及 internal ID。它是 Discord UI 資料，不是簽章的授權 capsule。
- WHMCS 與 Pterodactyl 憑證由舊 bot 直接讀取，沒有 Support Core 的 provider port boundary。錯誤回應與內容處理也沒有目前 adapter 的嚴格 schema、大小限制及靜態錯誤投影。
- 模型可提出檔案寫入、移動、startup 修改、重裝和 Console 電源操作。按鈕確認只是在 Discord UI 層，沒有把操作重新綁定到 Core 的 ownership、ticket revision 或 staff takeover 狀態。
- Console 流程可自動 stop/start 伺服器；reinstall 後還會繼續透過 Console 等待結果。這些行為不能直接暴露給新 Harness。
- `developer.py` 的 owner-only `exec` 是任意 Python 執行能力，未納入 SupportAIAgent 的工具範圍。
- `PteroAI.chat` 會把例外文字直接送到 Discord，且把模型提出的函式呼叫摘要顯示在訊息中；沒有目前流程的 raw error、token、media、async side effect 與最終回覆驗證。
- `Request.whmcs_request` 將所有 WHMCS `result=error` 摺疊成空結果，可能把認證失敗或上游錯誤誤判成沒有客戶。這是新 resolver 必須避免的行為。
- archive 的環境範例曾包含 token-like 歷史值。該值沒有被複製或使用；任何曾經暴露的舊憑證都應在環境外輪替。

## 與目前 SupportAIAgent 的比較

| 能力 | PteroAI | SupportAIAgent |
| --- | --- | --- |
| Discord → WHMCS 身分 | 在 bot 內查詢，部分流程接受任意 `uid` | 已驗證開單事件與客服單簽章憑證，由 Core 解析身分 |
| 服務歸屬 | Pterodactyl ID 傳給 AI 物件後直接使用 | Core 按可信任使用者查服務並重新驗證歸屬 |
| 伺服器狀態與資源 | 直接使用 Client API key | 試行用唯讀工具查核已選定的自有伺服器狀態 |
| 低風險恢復 | Console 可自動停止及啟動伺服器 | Core 有需確認及頻率限制的重啟原型，草稿模式不執行 |
| 客服單生命週期 | 記憶體內的作用中識別碼 | 觀察器查核 Discord 開單、權限與關閉狀態，再驗證討論串成員 |
| 代理執行 | bot 直接呼叫模型 API | Vercel AI SDK `ToolLoopAgent` 經 Core 使用四項 T0 工具 |
| 人工接手 | 由既有 bot 互動處理 | 草稿在私人討論串交由客服人員審閱及自行回覆 |
| 檔案、啟動設定、電源、重裝、暫停 | 舊程式有相關流程 | Core 離線原型及核准契約，實際操作仍待獨立接入與驗證 |
| PayUNi、開發者與一般 bot 指令 | 有其他獨立功能 | 由原有工具維護 |

## 移轉範圍

現行草稿試行涵蓋身分、資源歸屬、知識庫與唯讀診斷。實際日誌及帳單來源還待接入。寫入能力須依個別操作驗證需求、權限、人工核准、查核操作結果和收據。 [Core 操作原型](pteroai-high-risk-capabilities.md) · [PteroAI 能力盤點紀錄](../evals/pteroai-capability-audit.md)

1. 在隔離環境驗證 Vercel AI SDK 代理與 Discord 草稿流程。 [Discord 草稿試行](../testing-ticket-shadow.md)
2. 核對開單身分、WHMCS 客戶、Pterodactyl 對應及退出觀察的行為。
3. 移除同一試行客服單的 PteroAI 自動回覆入口，避免重複回覆。
4. 先完成人工測試和獨立的寫入授權設計，再逐項評估高風險操作。
