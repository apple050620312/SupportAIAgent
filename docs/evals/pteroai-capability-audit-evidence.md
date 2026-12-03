# PteroAI 能力稽核證據

2026-12-03 複審使用 PteroAI `sangege` 的 `859ae1b`，以前版 `main` 的 `79b07f0` 核對差異。SupportAIAgent 的判定固定於 `main` 的 `719e131`，以前版 `fc2fd8c` 核對部署組成與功能變動。下列行號以各段指定的提交為準。證據來自 Git 物件、原始碼、工具 schema 與測試原碼的靜態核對。 [稽核判定](pteroai-capability-audit.md)

## A. PteroAI 能力清冊

每列是一項能力，共 56 項，45 項在程式中可達，11 項停用。自訂問題、重跑安裝腳本及電源控制的共用實作各按用途計數。重新安裝的客服單入口與模型工具列為同一項，因兩者共用安裝監看。`git diff --numstat 79b07f0 859ae1b` 顯示 13 個檔案、增加 2,158 行、刪除 359 行。`core/classes.py` 增加 827 行、刪除 195 行。`tests/test_ptero_ai.py` 新增 862 行，`tests/test_discord_flows.py` 新增 84 行。

| 能力 | 狀態 | `859ae1b` 原始碼與行為 |
| --- | --- | --- |
| Discord 啟動與就緒 | 啟用 | 載入指令擴充套件，使用全部 intents，支援提及或前綴指令，記錄啟動與就緒。Slash 同步有獨立指令。`bot.py:12–30`、`cmds/developer.py:101–108` |
| 混合 AI 指令 | 停用 | Owner-only 的 slash／前綴指令已註冊，函式第一句就返回。`cmds/cmd.py:13–18` |
| WHMCS Discord 身分查詢 | 停用 | `GetClientID` 使用選填的 Discord ID 或指令發起者，唯一呼叫點在提前返回之後。`cmds/cmd.py:13–28` |
| WHMCS 客戶產品查詢 | 停用 | `GetClientsProducts` 篩出有效的 Pterodactyl 產品。HTTP helper 將 WHMCS `result=error` 摺疊成空物件。`cmds/cmd.py:29–34`、`core/classes.py:200–213` |
| WHMCS 服務選單 | 停用 | 選單包含產品資訊與到期日，只接受指令發起者操作。`cmds/cmd.py:38–64` |
| Application API 外部服務 ID 對應 | 停用 | 混合指令依選取的 WHMCS 服務查 external ID。售後入口使用開單訊息內的面板連結。`cmds/cmd.py:42–50`、`cmds/event.py:93–103,131–145` |
| Minecraft 客服選單與暫停通知 | 啟用 | 檢查客服身分組後顯示暫停通知。`cmds/context_menu.py:27–54` |
| Minecraft 訊息與文字附件分析 | 停用 | 回傳暫停通知後提前返回，後續的附件讀取與 Gemini 分析不可達。`cmds/context_menu.py:49–74` |
| MTR 客服選單與暫停通知 | 啟用 | 註冊獨立的客服選單，適用同一身分組限制。`cmds/context_menu.py:27–31,43–47,76–81` |
| MTR 訊息與圖片分析 | 停用 | 返回後才有圖片解碼及 Gemini 分析，共用串流 helper 也無可達的呼叫點。`cmds/context_menu.py:11–25,76–107` |
| 一般客服單選購指南 | 啟用 | 等待設定中的開單 bot，標題含「選購問題」時發送指南。`cmds/event.py:73–91` |
| 客服單提及警告 | 啟用 | 在設定分類向提及他人的非客服人員發出警告。`cmds/event.py:35–47` |
| 售後關鍵字回覆 | 啟用 | 包含面板密碼、SFTP、EULA、啟動日誌與延遲／MTR，MTR 連結已移至 `/docs/debug/mtr`。`cmds/event.py:49–66`、`data/config.py:9–15` |
| 關鍵字冷卻與刪除清理 | 啟用 | 每個頻道及關鍵字組用單調時鐘自本次起算 15 分鐘，避免舊截止時間累加。Discord 發送錯誤會撤回該次冷卻，刪除頻道會清除紀錄。`core/cache.py:5`、`cmds/event.py:49–71` |
| 售後開單資料與問題選單 | 啟用 | 從設定的開單 bot 取得面板連結和提及的原作者，查詢伺服器後提供三個選項。開單逾時或資料不全時保留人工客服指引。`cmds/event.py:73–129` |
| Application API UUID 查找 | 啟用 | 限定 8 字元識別碼或完整 UUID 格式，要求回傳記錄與請求值相符，並檢查 identifier 與 internal ID。Application API 路由在 `/application` endpoint 使用 `pterodactyl_application_api_key`，屬管理權限路徑。`cmds/event.py:93–103,131–145`、`core/classes.py:228–229` |
| Application API 伺服器與節點資訊 | 啟用 | 使用匹配記錄上的節點 ID 查名稱，先回覆開單訊息，顯示節點與完整 UUID，再送支援選單。節點查詢或回覆失敗仍可顯示選單。`cmds/event.py:105–129` |
| 問題分流 | 啟用 | 驗證選項、解析元件資料並比對點擊者與原提問者，再分流到重新安裝、啟動診斷或自訂問題。識別碼仍來自 Discord 元件資料，程式未重新解析 WHMCS 歸屬。`cmds/event.py:156–179,241–292` |
| 安裝修復時暫停服務 | 停用 | 呼叫只剩停用的混合指令。售後入口改成確認重跑安裝腳本，先查識別碼並拒絕已暫停伺服器。`cmds/cmd.py:13–16,90–99`、`cmds/event.py:18–33,179–229` |
| 安裝修復時解除暫停 | 停用 | 唯一呼叫在同一個停用指令。售後入口不解除暫停。`cmds/cmd.py:13–16,94–99`、`cmds/event.py:18–33` |
| 啟動診斷入口 | 啟用 | 先選模式，再以「伺服器無法啟動，請診斷原因。」開啟對話。Console 讀取依模型工具派送，舊版預先讀取 Console 的程式只留在不可達的混合指令。`cmds/event.py:241–281`、`core/classes.py:743–761`、`cmds/cmd.py:13–16,101–110` |
| 自訂問題表單 | 啟用 | 選模式後可從按鈕開啟表單，原提問者可輸入最多 4,000 字元。空白且無附件時要求補填。`cmds/event.py:278–292`、`core/classes.py:111–139,609–615` |
| 長版 AI 免責聲明與同意 | 停用 | 長版 embed 更新為 `gpt-6-luna`，按鈕檢查指令發起者，拒絕或逾時取消。整段在混合指令的提前返回之後。`cmds/cmd.py:13–16,141–175`、`core/classes.py:25–27` |
| 依伺服器防止並行處理 | 啟用 | 調用中以 identifier 對應同一個程序內的 `asyncio.Lock`，模型回合與客服單重跑安裝共用。回合以 `finally` 清除忙碌旗標，離開鎖定區段釋放鎖。選模式和上傳時尚未持有鎖。舊 `active_ptero_ai` 清單只留在停用路徑。`core/cache.py:11–15`、`cmds/event.py:147–154,211–240`、`core/classes.py:133–138,785–796`、`cmds/cmd.py:173` |
| OpenAI Responses 工具迴圈 | 啟用 | `gpt-6-luna` 搭配 10 個函式，關閉平行呼叫，逐一處理輸出。預設使用 Conversations API，遇特定工具回執錯誤可補未確認結果或切回 `previous_response_id`，重送模型輸入時沿用已記錄結果。迴圈沒有程式強制的總步數上限。`core/classes.py:401–437,666–716,809–866`、`data/tools.json:1–245` |
| 對話紀錄與 Discord 分頁 | 啟用 | 每個實例保留頁面、工具摘要與最新進度。提供首末頁、前後頁和跳頁。`core/classes.py:29–109,507–562` |
| 模型工具的逐項核准 | 啟用 | 依模式決定讀寫核准，顯示摘要與原因，長呼叫或寫入內容可附檔。只接受原提問者核准或拒絕，300 秒逾時視同拒絕，等待結束後刪除確認訊息。`core/classes.py:617–654,725–756,772–783` |
| Client API Console WebSocket | 啟用 | 認證後要求近期日誌，收集狀態與最多 12,000 字元，設靜默及總收集時間上限。部分連線失敗時保留已讀資料，或在錯誤中附上可能快取的 resources 狀態。模型呼叫僅觀察。`core/classes.py:903–1043`、`data/tools.json:1–20` |
| 獨立停止 | 啟用 | `send_power` 的 `stop` 發送獨立電源訊號。面板接受後仍要查 Console 確認實際狀態。`core/classes.py:405–410,488–493,880–901`、`data/tools.json:21–41` |
| 獨立啟動 | 啟用 | `send_power` 的 `start` 使用同一核准與發送流程。`core/classes.py:405–410,743–761,880–901` |
| Client API 列出檔案 | 啟用 | 辨識檔案、子目錄及符號連結。404 或由父目錄確認缺項的 500 可回傳結構化缺項訊息。`core/classes.py:1045–1094`、`data/tools.json:42–65` |
| Client API 讀取檔案 | 啟用 | 讀取指定檔案內容，按模式執行工具核准。`core/classes.py:743–761,1132–1142`、`data/tools.json:66–89` |
| Client API 寫入檔案 | 啟用 | 逐項核准後送出替換文字，核准請求可附完整擬寫內容。`core/classes.py:743–761,1144–1155`、`data/tools.json:90–118` |
| Client API 移動或更名 | 啟用 | 逐項核准後以伺服器檔案根目錄為基準送出移動批次。`core/classes.py:743–761,1157–1165`、`data/tools.json:119–160` |
| Client API 讀取啟動設定 | 啟用 | 回傳命令、可選映像與變數值／規則，並將寫入 schema 的選項縮至可編輯變數與 `docker_image`。`core/classes.py:1167–1193`、`data/tools.json:161–179` |
| Client API 修改啟動變數 | 啟用 | 摘要會嘗試顯示舊值，逐項核准後才送更新。可編輯選項在 schema 收窄，寫入方法本身以 key 分流。`core/classes.py:571–573,735–761,1187–1211`、`data/tools.json:199–227` |
| Client API 修改 Docker 映像 | 啟用 | 共用啟動設定工具與核准，`docker_image` 走獨立的映像更新。`core/classes.py:743–761,1195–1202`、`data/tools.json:199–227` |
| 重新安裝與結果查核 | 啟用 | 模型工具與「卡在執行安裝腳本」的直接入口皆先取得確認。直接入口核對 identifier 與暫停狀態並顯示限頻進度。共用 watcher 等 Wings 初始狀態才送 Client API reinstall，180 秒未有安裝輸出或總等待 600 秒即逾時。收到完成事件後另查 Client API 詳情，以狀態區分成功、失敗與未確認，斷線也有單獨結果。`cmds/event.py:18–33,179–240`、`core/classes.py:301–366,743–761,775–781,1213–1221` |
| PayUNi 交易費查詢 | 啟用 | 客服身分組可透過混合指令查一或多筆交易的費用與付款方式。`cmds/manage.py:10–58`、`core/classes.py:368–398` |
| 擁有者執行 Python | 啟用 | Owner-only 前綴指令回報標準輸出或錯誤。`cmds/developer.py:13–33` |
| 擁有者載入擴充套件 | 啟用 | 支援一個擴充套件或批次指令模組。`cmds/developer.py:35–53` |
| 擁有者卸載擴充套件 | 啟用 | 支援一個擴充套件或批次指令模組。`cmds/developer.py:55–73` |
| 擁有者重載擴充套件 | 啟用 | 重載共用類別及指定或已載入的指令套件。`cmds/developer.py:75–99` |
| 擁有者同步 slash 指令 | 啟用 | 同步應用指令樹並回報數量。`cmds/developer.py:101–108` |
| 指令錯誤處理 | 啟用 | 略過未知指令與自訂處理器，回報其他錯誤。同一訊息無法回覆時改送頻道。`cmds/error.py:7–16` |
| 共用 HTTP session | 啟用 | Provider 共用 session，已關閉時重建。`core/cache.py:9`、`core/classes.py:193–208,236–244`、`cmds/manage.py:34–36` |
| Gemini 初始化與快取 | 啟用 | Bot 啟動時有金鑰才初始化，分析 callback 仍停用。`bot.py:16–21`、`core/cache.py:7`、`core/classes.py:141–150` |
| JSON 工具 schema 讀取與鎖 | 啟用 | 依路徑保存鎖，每回合重新讀 schema。`core/classes.py:152–173,814–816`、`core/cache.py:4` |
| JSON 原子儲存 helper | 停用 | 暫存檔加原子置換的實作無呼叫點。`core/classes.py:175–183` |
| 每次對話的三種權限模式 | 啟用 | 原提問者為啟動診斷或自訂問題選模式，選單逾時取消。模式隨 `PteroAI` 實例沿用。`cmds/event.py:241–292`、`core/classes.py:412–425,743–753,814–840` |
| 獨立重新啟動 | 啟用 | `send_power` 的 `restart` 有逐項核准和面板接受回報。`core/classes.py:403–410,743–761,880–901` |
| 強制終止程序 | 啟用 | `send_power` 的 `terminate` 對應面板 `kill` 訊號，屬寫入工具。`core/classes.py:403–410,743–761,880–901` |
| Forge／NeoForge 安裝檢查 | 啟用 | 唯讀工具合併啟動設定、根目錄、argfile 與符號連結資訊，兩個函式庫路徑各查至多八個版本。`core/classes.py:403,466–471,1096–1130`、`data/tools.json:180–198` |
| 原提問者續談 | 啟用 | 「繼續對話」開啟同一實例的表單，按鈕與送出都核對原提問者，保留 Conversations／Responses 脈絡。`core/classes.py:39–43,111–139,609–615,809–846` |
| 圖片輸入 | 啟用 | 初次自訂問題及續談均可附一張至多 20 MB 的 PNG、JPEG、WebP 或 GIF，按附件宣告類型及大小檢查。接受僅圖片的輸入，會附在 Discord 對話訊息，並以 `input_image` 交給模型。`cmds/event.py:283–292`、`core/classes.py:111–139,817–831` |
| 跨元件診斷日誌 | 啟用 | 每個模型回合產生 trace ID，Discord 歷史頁顯示診斷 ID，同一 ID 串連 OpenAI、工具、Panel HTTP 與 Wings Console 診斷。檔案分 INFO／DEBUG 層級輪替，日誌記錄狀態、識別碼、階段與時間。`bot.py:23–30`、`core/diagnostics.py:11–79`、`core/classes.py:236–285,534–555,676–690,718–775,785–807,941–1043` |

`requirements.txt:1–7` 限定 Discord.py 及 OpenAI SDK 的版本區間。`data/config.py:1–7` 更新客服分類與開單 bot 設定。`.env.example:1–15` 的憑證欄位留空，另有非機密的日誌路徑設定。

## B. 舊版記錄與 sangege 的差異

- `79b07f0` 已在選單前回覆節點名稱。`859ae1b` 增加完整 UUID，從已配對的清單記錄取得節點 ID，且把節點查詢與主要支援選單的失敗處理隔開。`79b07f0:cmds/event.py:67–94`、`cmds/event.py:93–145`
- 舊售後流程會先讀取能自動啟停的 Console，再顯示長版免責聲明。新啟動診斷先選模式，再由模型提出唯讀 Console。電源依獨立寫入工具與逐項核准處理。`79b07f0:cmds/event.py:126–137,166–198`、`79b07f0:core/classes.py:418–481`、`cmds/event.py:241–292`、`core/classes.py:403–410,743–761,880–1043`
- 三種模式的判斷以模型函式為單位。`read_only` 過濾寫入 schema 並在派送時拒絕。`ask` 對 `READ_TOOLS` 和 `WRITE_TOOLS` 都呼叫 `ask_permission()`。`approve_for_me` 自動執行讀取，寫入仍由人逐項按按鈕。修改啟動設定時，用來產生摘要的內部唯讀查詢會先於核准執行。`core/classes.py:401–410,617–654,735–761,814–840`
- ptlc（Client API）呼叫限於客服單已解析的單一伺服器 `identifier`。`PteroAI` 將它保存為 `self.identifier`，Client API 路徑從該值建立，涵蓋電源、WebSocket、resources、檔案與啟動設定／重裝。`cmds/event.py:93–127,131–145,278–280`、`core/classes.py:223–234,288–290,301–356,412–416,880–901,903–927,1070–1075,1132–1171,1195–1221`
- 舊整合筆記的按鈕身分風險已部分收斂。售後選單、模式、表單、重裝及逐項核准驗證 Discord 操作者。實際請求仍取用 bot 憑證，元件內容未綁定 Support Core 的所有權、客服單版本或接手狀態。`cmds/event.py:116–126,156–207,264–278`、`core/classes.py:121–139,223–244,412–419,617–654`
- Pterodactyl HTTP 加入逾時、狀態與 request ID 錯誤投影，Console 有部分結果和快取狀態降級。寫入檔案的提案內容與部分上游錯誤依然可出現在 Discord。WHMCS 錯誤摺疊仍在停用路徑。`core/classes.py:200–213,236–285,641–649,662–664,725–767,903–939`、`cmds/event.py:229–231`
- `tests/test_ptero_ai.py:215–255,477–558` 的測試原碼檢查讀取差異、寫入核准與電源訊號。`tests/test_ptero_ai.py:358–424,708–843` 涵蓋相關聯的診斷、Forge、安裝等待與結果。`tests/test_discord_flows.py:14–82` 涵蓋開單降級、節點順序與冷卻。本次只查閱測試原碼。ZIP 來源及歷史憑證的說法來自舊筆記。兩份 PteroAI 提交與本工作樹的 Git 檔案清單均無原始 ZIP，無法獨立比對。 [整合筆記](../integrations/pteroai.md)

## C. SupportAIAgent main 的判定依據

| 項目 | `719e131` 程式與流程 |
| --- | --- |
| 草稿試行入口 | 管理 bot 就緒後掛載觀察器，設定可啟用指定分類及清單。開單、關閉、移動與客戶發訊資格共同約束草稿，啟動掃描可為尚未得到客服回覆的既有客服單補草稿，或沿用舊的審閱討論串。原 CoffeeBot 啟動器僅作手動測試入口。`scripts/run-discord-management.ts:22–51`、`scripts/lib/ticket-observer-runtime.ts:12–48,100–136`、`scripts/lib/ticket-observer.ts:144–160,491–545,577–599`、`docs/testing-ticket-shadow.md:69–93` |
| 可信任服務選擇與自有伺服器狀態 | 觀察器核對設定的開單 bot、唯一提及者及服務連結，透過 Core 查開單者的有效 Pterodactyl 服務。可使用吻合的提示或在無提示且只有一項時選取，歧義時留空。狀態工具從可信任的 session 取服務，Core 比對選擇、WHMCS 歸屬及 external ID 後取得狀態。`scripts/lib/ticket-observer.ts:91–127,177–207,268–278`、`packages/agent-loop/src/index.ts:614–621`、`apps/support-core/src/delivery/read-only-routes.ts:104–151,226–231`、`packages/pterodactyl/src/game-server-provider.ts:57–96` |
| 四項 T0 工具與供應商缺口 | 工具為知識搜尋、狀態、去敏日誌及自有帳單。空的帳戶工具輸入禁止模型選 ID。草稿接上 WHMCS 身分／服務與 Pterodactyl GET，但缺日誌 port。帳單另缺介接器、可信任選擇及 `invoice:read`。一般指南仍可走公開知識搜尋。`packages/agent-loop/src/index.ts:20,614–629,665–684`、`scripts/lib/ticket-support-setup.ts:57–72`、`scripts/lib/ticket-observer.ts:268–278`、`apps/support-core/src/delivery/read-only-routes.ts:137–145,184–192`、`apps/support-core/src/services/hosting-support-service.ts:50–64` |
| Core T0 檔案與啟動設定 | 有限定 DTO、檔案 port、adapter 與路由，需相同的已驗證自有服務。現行觀察器缺少該 port 組裝，也沒有相對應的 Vercel 工具。`packages/contracts/src/mutation.ts:56–68`、`apps/support-core/src/ports/index.ts:63–67`、`apps/support-core/src/delivery/read-only-routes.ts:245–255`、`apps/support-core/src/services/hosting-support-service.ts:165–180`、`packages/pterodactyl/src/game-server-provider.ts:106–152`、`scripts/lib/ticket-support-setup.ts:57–72` |
| Core T1 重新啟動 | 驗證服務綁定與 `server:restart`，需已驗證的客戶確認或操作者核准的復原例外。依伺服器／客服單保留一次嘗試，需伺服器運行中，每台伺服器有 120 秒冷卻。回讀有已知狀態才回報已請求。草稿模式的核准條件均關閉，且沒有寫入 port。`apps/support-core/src/delivery/read-only-routes.ts:143–163,239–243`、`apps/support-core/src/services/hosting-support-service.ts:207–228`、`apps/support-core/src/services/permission-matrix.ts:18,25–33`、`scripts/lib/ticket-observer.ts:268–278` |
| Core T2 操作原型 | 契約及派送包含啟動、停止、強制停止、檔案、啟動設定、重裝、暫停／解除暫停。提案指定可信任的客戶與伺服器，核准綁定操作摘要和當前客服單版本。執行重驗選擇與歸屬，獨立的持久化人工核准介面須原子消耗精確的一次性交易核准。既有 Core 回讀檢查伺服器狀態，尚缺完整的操作別驗證、核准介面及試行組裝。`packages/contracts/src/mutation.ts:19–54`、`apps/support-core/src/services/permission-matrix.ts:36–49`、`apps/support-core/src/delivery/read-only-routes.ts:256–291`、`apps/support-core/src/services/hosting-support-service.ts:184–204`、`packages/pterodactyl/src/game-server-provider.ts:154–194` |
| 工具稽核與草稿日誌 | Core 有逐次工具呼叫 ID、輸入摘要與結果，觀察器另記錄草稿階段、客服單及審閱結果。即使可用客服單關聯資料，仍缺同一診斷 ID 串連使用者畫面、模型、Panel 與 Wings。`apps/support-core/src/delivery/read-only-routes.ts:67–81,98–105,124–136`、`scripts/lib/ticket-observer.ts:252–278`、`packages/ticket-bridge/src/discord-ticket.ts:63–71,277–296` |
| 續談、私人草稿與接手 | 歷史按可信任的伺服器、頻道及開單者保存。客戶在原客服單發送文字可續談，人工回覆後也可繼續生成私人草稿。草稿發布前重新驗證審閱者、客服單及投遞狀態。草稿模式由觀察器送管理轉介，Core 的一般 handoff 路徑仍可在非草稿組成變更狀態。`packages/agent-loop/src/history.ts:5–42`、`packages/agent-loop/src/index.ts:339–350,729–747`、`packages/ticket-bridge/src/discord-ticket.ts:250–277,303–339`、`scripts/lib/ticket-observer.ts:172–191,238–266`、`apps/support-core/src/delivery/read-only-routes.ts:293–298` |
| 管理頻道轉介與教學 | 經核對客服單的轉介進入管理頻道，允許提及設定的管理身分組，已開啟的轉介會去重。已授權的管理人員回答後，Core 產生潤飾草稿，觀察器重驗客服單並發布私人草稿，適合重用者才產生教學提案。管理群也可直接教學或提議還原，由擁有者核定版本。`scripts/lib/discord-management-payloads.ts:136–146`、`scripts/lib/discord-management.ts:75–108,132–157,185–270`、`apps/support-core/src/services/relay-service.ts:51–68,80–111`、`scripts/lib/ticket-observer.ts:475–490` |
| 知識發布與讀取 | 教學綁定經審核章節與版本，可產出 Markdown 及更新語意索引的發布快照。官方 embeddings 為發布前提。讀取時檢查最新已核准的發布版本並納入教學日期，未核准提案不進入客服檢索。`apps/support-core/src/services/teaching-service.ts:87–124,147–177,187–226`、`apps/support-core/src/adapters/file-teaching-corpus.ts:37–74,85–108,135–160`、`scripts/lib/ticket-support-setup.ts:44–54` |

## D. 平行分支的影響

- `feat/whmcs-invoice-provider` 在 `59235da` 增加自有最新帳單供應商、可信任帳單選擇與 `invoice:read`。合併可補齊草稿帳單路徑，屆時仍須驗證部署的 WHMCS 權限。PayUNi 手續費是不同業務功能。`59235da:packages/whmcs/src/invoice-provider.ts:18–75`、`59235da:scripts/lib/ticket-support-setup.ts:73–85`、`59235da:scripts/lib/ticket-observer.ts:269–278`
- `feat/open-ticket-backfill` 在 `538dab5` 增加將補回草稿來源標記傳入接收介面的能力。`719e131` 已有啟動補回，該分支的差異尚未從掃描器傳入標記，也未改判 Discord 生命週期。`538dab5:packages/ticket-bridge/src/discord-ticket.ts:63–68,258–287`、`scripts/lib/ticket-observer.ts:509–515`
- `feat/pterodactyl-reads` 在 `aaecd82` 把現有 `gameServerFiles` port 接入 GET-only 組成。合併後可讓已選自有服務的檔案列表、內容與啟動設定 Core 路由工作，模型工具尚未接入，因此兩個比較列仍是部分取代。這項差異未加入 Console／Wings 日誌。`aaecd82:scripts/lib/ticket-support-setup.ts:61–72`、`apps/support-core/src/delivery/read-only-routes.ts:245–255`、`packages/agent-loop/src/index.ts:20`

面板伺服器上的影子試行已上線是複審簡報提供的部署狀態。已交叉核對版控中的服務操作文件、兩個啟動入口及觀察器組成。當前程序狀態、Discord 操作結果與供應商實際回覆須靠現場紀錄或連線確認，超出本次靜態稽核的證據。原始知識庫與索引也未出現在此工作樹，文件中的歷史政策與評分採用版控內已有的重跑報告。 [草稿試行](../testing-ticket-shadow.md) · [部署操作](../discord-management-recovery.md) · [第 14 輪報告](golden-set-step12-kb-rerun-14.md) · [第 25 輪報告](kb-rerun25.md)
