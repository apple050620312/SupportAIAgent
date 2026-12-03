# PteroAI 能力稽核

2026-12-03 複審｜PteroAI `sangege` `859ae1b`，SupportAIAgent `main` `719e131`。以原始碼、工具 schema 與測試原碼進行靜態核對，未啟動 bot、呼叫模型或連線供應商。面板伺服器上的影子試行已上線是業主提供的部署資訊，版控可核對啟動入口與草稿組成。 [能力清冊與原始碼證據](pteroai-capability-audit-evidence.md) · [草稿試行](../testing-ticket-shadow.md)

## 與前版 main 稽核的差異

- 2026-11-24 稽核以 PteroAI `main` `79b07f0` 及 SupportAIAgent `main` `fc2fd8c` 為基準。PteroAI 的 `sangege` 改動 13 個檔案，增加 2,158 行、刪除 359 行。啟動診斷與自訂問題新增三模式，逐項核准驗證原提問者。Console 工具改為唯讀，電源訊號改由獨立寫入工具派送。`859ae1b:cmds/event.py:241–292`、`859ae1b:core/classes.py:401–410,617–654,743–761,880–1043`
- 原本在售後入口串接的暫停及解除暫停，已換成經原提問者確認的重跑安裝腳本，並追蹤 Wings 事件及面板結果。長版免責聲明只留在提前返回的混合指令。兩版皆在支援選單前回報節點，`sangege` 加上完整 UUID，並讓節點查詢失敗時仍可顯示選單。`79b07f0:cmds/event.py:67–94,115–125,166–198`、`859ae1b:cmds/event.py:18–33,93–145,179–240`、`859ae1b:cmds/cmd.py:13–16,90–99,143–171`、`859ae1b:core/classes.py:301–366`
- SupportAIAgent 在 `719e131` 已可從可信任的開單脈絡選定自有服務並查其伺服器狀態。管理頻道轉介、人工答覆潤飾成私人草稿及可重用教學提案已串接。影子試行使用唯讀供應商組成。`719e131:scripts/lib/ticket-observer.ts:91–127,177–207,238–278`、`719e131:scripts/lib/discord-management.ts:132–157,185–270`、`719e131:scripts/lib/ticket-support-setup.ts:57–72`

## 能力比較

括號為能力項數。**已取代**表示程式已有等效客服功能。**部分取代**表示已有部分客服功能，或完整的受限 Core 路徑尚待接進草稿組成。**未取代**表示缺少等效客服流程，或只有契約與操作原型。**有意不取代**表示該能力在客服代理的移轉範圍之外。停用能力位於下方清冊。

| 能力 | PteroAI `859ae1b` | SupportAIAgent `719e131` | 判定 |
| --- | --- | --- | --- |
| Discord 生命週期及指令錯誤回報（2） | Bot 就緒後處理指令與開單事件，指令錯誤可改送頻道。`859ae1b:bot.py:12–30`、`859ae1b:cmds/error.py:7–16` | 管理 bot 啟動觀察器，監看開單、移動、刪除與訊息事件，並記錄處理錯誤。通用指令派送及備援回覆由其他 bot 流程處理。`719e131:scripts/run-discord-management.ts:22–51`、`719e131:scripts/lib/ticket-observer.ts:491–545,577–599` | 部分取代 |
| Minecraft 與 MTR 客服選單（2） | 兩個選單均回報功能暫停。`859ae1b:cmds/context_menu.py:27–54,76–81` | 客服人員在私人討論串審閱草稿。暫停通知屬舊選單。 | 有意不取代 |
| 一般客服單選購指南（1） | 在開單時依標題發送選購指南。`859ae1b:cmds/event.py:73–91` | 客戶提問後可檢索知識庫並產生草稿。開單時缺少自動指南。 | 部分取代 |
| 客服單提及警告（1） | 在指定分類提醒提及他人的非客服人員。`859ae1b:cmds/event.py:35–47` | 屬 Discord 管理功能。 | 有意不取代 |
| 售後關鍵字回覆、冷卻與清理（2） | 固定詞組發送指南。各頻道及詞組的 15 分鐘冷卻自本次重算，發送失敗撤回、頻道刪除清理。`859ae1b:cmds/event.py:49–71` | 知識檢索涵蓋相關問題，觀察器處理客服單退出。缺少關鍵字自動回覆及專用冷卻。 | 部分取代 |
| 開單資料、問題選單與分流（2） | 售後選單辨識開單者與伺服器，限原提問者分流。`859ae1b:cmds/event.py:73–129,156–179,241–292` | 核對開單 bot、開單者與服務提示，從 Core 查到的自有服務中選取。缺少三選項的客戶操作入口。`719e131:scripts/lib/ticket-observer.ts:91–127,177–207` | 部分取代 |
| UUID 查找與客服單伺服器對應（1） | 驗證連結中的 UUID 或短識別碼，挑選精確吻合的 Application API 記錄。`859ae1b:cmds/event.py:93–103,131–145` | 客服單已有等效的自有伺服器對應。Core 由可信任的 WHMCS 服務查 external ID，驗證對應後查狀態。服務選擇有歧義時留空。`719e131:scripts/lib/ticket-observer.ts:177–207`、`719e131:packages/pterodactyl/src/game-server-provider.ts:57–96` | 已取代 |
| 伺服器詳細資料與節點名稱（1） | 從吻合的伺服器記錄查節點名稱，先回覆節點名稱與完整 UUID，再顯示選單。`859ae1b:cmds/event.py:105–129` | Core 可查自有伺服器狀態與資源。草稿沒接節點查詢，也缺少開單時的節點與 UUID 貼文。`719e131:apps/support-core/src/delivery/read-only-routes.ts:221–237` | 部分取代 |
| 啟動診斷（1） | 選模式後由模型透過含 Console 在內的唯讀工具查證。`859ae1b:cmds/event.py:241–281`、`859ae1b:core/classes.py:401–410,743–761` | 草稿能結合知識與已選自有伺服器狀態。日誌 port 與專用診斷入口仍有缺口。`719e131:packages/agent-loop/src/index.ts:614–622`、`719e131:scripts/lib/ticket-support-setup.ts:57–72` | 部分取代 |
| 伺服器診斷日誌擷取（1） | 透過 Client API 取得 Wings socket 憑證，限時收集 Console 日誌與狀態，部分故障可回傳既有資料。`859ae1b:core/classes.py:903–1043` | 去敏日誌工具已定義，部署組成缺日誌 port，沒有 Console WebSocket 擷取。`719e131:apps/support-core/src/services/hosting-support-service.ts:59–64`、`719e131:scripts/lib/ticket-support-setup.ts:57–72` | 未取代 |
| 自訂問題表單（1） | 原提問者可在表單輸入文字並附圖片。`859ae1b:cmds/event.py:278–292`、`859ae1b:core/classes.py:111–139,609–615` | 已驗證開單者的客服單文字可產生私人草稿。缺少專用表單。`719e131:packages/ticket-bridge/src/discord-ticket.ts:256–277,314–320` | 部分取代 |
| 同一伺服器防止並行 AI 操作（1） | 依伺服器 identifier 加鎖，模型回合與直接重裝入口共用。`859ae1b:core/cache.py:11–15`、`859ae1b:cmds/event.py:211–240`、`859ae1b:core/classes.py:785–796` | 客服單內有排程與投遞保護。跨客服單的同一伺服器保留尚缺。`719e131:packages/ticket-bridge/src/discord-ticket.ts:277–298` | 部分取代 |
| 模型工具迴圈（1） | Responses 串行呼叫工具，維持 Conversations 脈絡，可切換至 `previous_response_id` 並重送已記錄的工具結果。`859ae1b:core/classes.py:666–716,809–866` | Vercel AI SDK `ToolLoopAgent` 串行經 Core 使用四項 T0 工具，每輪最多 10 步。各操作的可用性另見對應列。`719e131:packages/agent-loop/src/index.ts:20,614–629,665–684` | 已取代 |
| 對話紀錄與 Discord 分頁（1） | 每次對話保留模型回應、工具摘要及分頁控制。`859ae1b:core/classes.py:29–109,507–562` | 有範圍受限的檔案對話歷史與私人草稿審閱。缺工具紀錄的 Discord 分頁。`719e131:packages/agent-loop/src/history.ts:5–42` | 部分取代 |
| 模型工具逐項核准（1） | 依模式顯示摘要、原因與可選附件，由原提問者決定。`859ae1b:core/classes.py:617–654,743–783` | Core 可提出具體操作並消耗核准。缺持久化交易核准實作、逐項 Discord 介面及草稿寫入組成。`719e131:apps/support-core/src/delivery/read-only-routes.ts:254–291` | 部分取代 |
| 獨立停止及啟動（2） | `send_power` 將停止及啟動各自送為須核准的訊號。`859ae1b:core/classes.py:403–410,743–761,880–901` | Core 有兩個 T2 操作原型，缺可用的核准及執行流程。`719e131:packages/contracts/src/mutation.ts:19–54` | 未取代 |
| 檔案列表及讀取（2） | Client API 區分檔案、目錄與符號連結，並可讀取指定檔案。`859ae1b:core/classes.py:1045–1094,1132–1142` | 有自有伺服器的 Core 路由及受限介接器。草稿缺檔案 port 與對應模型工具。`719e131:apps/support-core/src/delivery/read-only-routes.ts:245–250`、`719e131:scripts/lib/ticket-support-setup.ts:57–72` | 部分取代 |
| 檔案寫入及移動／更名（2） | 寫入前可附擬寫文字供原提問者核准，移動及更名共用批次工具。`859ae1b:core/classes.py:743–761,1144–1165` | 有 T2 契約與派送，缺操作預覽、完整核准及變更結果驗證。`719e131:packages/pterodactyl/src/game-server-provider.ts:154–194` | 未取代 |
| 讀取啟動設定（1） | 取得啟動命令、映像與變數，依可編輯欄位收窄寫入 schema。`859ae1b:core/classes.py:1167–1193` | 有 Core 讀取路由及受限介接器。草稿缺該 port 與對應模型工具。`719e131:apps/support-core/src/delivery/read-only-routes.ts:251–253`、`719e131:scripts/lib/ticket-support-setup.ts:57–72` | 部分取代 |
| 修改啟動變數及 Docker 映像（2） | 共用逐項核准，映像與變數分別由 Client API 更新。`859ae1b:core/classes.py:735–761,1195–1211` | 有 T2 契約及派送。缺完整核准與實際設定回讀流程。`719e131:apps/support-core/src/services/hosting-support-service.ts:184–204` | 未取代 |
| 重跑安裝腳本與結果查核（1） | 直接入口與模型工具皆需確認。Wings 開始監看後送重裝請求，收到結束事件再查面板狀態，區分完成、失敗、逾時、斷線與未確認。`859ae1b:cmds/event.py:18–33,179–240`、`859ae1b:core/classes.py:301–366,743–761,1213–1221` | 有 T2 重裝原型，缺端到端核准、安裝進度與完成確認。`719e131:packages/contracts/src/mutation.ts:19–54`、`719e131:packages/pterodactyl/src/game-server-provider.ts:154–194` | 未取代 |
| PayUNi 交易費查詢（1） | 客服身分組查交易手續費和付款方式。`859ae1b:cmds/manage.py:10–58` | 交易費查詢維持既有工具，WHMCS 自有帳單用於回答客戶的帳單狀態。 | 有意不取代 |
| 擁有者執行 Python、載入／卸載／重載擴充套件及同步 slash 指令（5） | 擁有者可維護 bot 程序與指令。`859ae1b:cmds/developer.py:13–108` | 屬 bot 管理。 | 有意不取代 |
| 共用 HTTP session、Gemini 初始化及 JSON schema 讀取鎖（3） | 程序共用 session 與 Gemini 客戶端，讀 schema 時按路徑加鎖。`859ae1b:bot.py:16–21`、`859ae1b:core/cache.py:4–9`、`859ae1b:core/classes.py:141–173,193–208,236–244,814–816` | Provider transport、Vercel 模型設定及型別化 schema 承擔其功能。舊程序的特定實作在移轉範圍之外。 | 有意不取代 |
| 每次對話選擇三種權限模式（1） | 原提問者選定模式，後續回合沿用。`859ae1b:cmds/event.py:241–292`、`859ae1b:core/classes.py:412–425,814–840` | 沒有客戶在客服單選定模式的介面與狀態。 | 未取代 |
| 獨立重新啟動（1） | `restart` 是獨立寫入訊號，取得核准後向面板提出請求。`859ae1b:core/classes.py:403–410,743–761,880–901` | T1 有確認、限頻和回讀的 Core 路徑。草稿的核准條件關閉，且缺寫入 port 與 Vercel 工具。`719e131:apps/support-core/src/delivery/read-only-routes.ts:143–163,239–243`、`719e131:apps/support-core/src/services/hosting-support-service.ts:207–228`、`719e131:scripts/lib/ticket-observer.ts:268–278` | 部分取代 |
| 強制終止程序（1） | `terminate` 經核准後送 `kill` 訊號。`859ae1b:core/classes.py:403–410,743–761,880–901` | 有 T2 強制停止原型，缺可用的操作流程。`719e131:packages/contracts/src/mutation.ts:19–54` | 未取代 |
| Forge／NeoForge 安裝檢查（1） | 專用唯讀工具比對啟動設定、根目錄、argfile 與連結。`859ae1b:core/classes.py:403,1096–1130`、`859ae1b:data/tools.json:180–198` | 草稿可引用安裝文件，缺從已選伺服器查驗安裝內容的工具。`719e131:packages/agent-loop/src/index.ts:20,614–629` | 未取代 |
| 原提問者續談（1） | 原提問者開啟同一對話的表單，沿用實例及模型脈絡。`859ae1b:core/classes.py:39–43,111–139,609–615,809–846` | 同一客服單的開單者可持續發送文字，沿用按可信任身分隔離的歷史。回覆以私人草稿供客服審閱。`719e131:packages/ticket-bridge/src/discord-ticket.ts:256–277,314–320`、`719e131:packages/agent-loop/src/index.ts:339–351,729–747` | 已取代 |
| 圖片輸入（1） | 首次自訂問題及續談可送一張至多 20 MB 的支援格式圖片，接受純圖片輸入。`859ae1b:cmds/event.py:283–292`、`859ae1b:core/classes.py:111–139,817–831` | 草稿入口以客服單文字做模型輸入，缺圖片分析。`719e131:packages/ticket-bridge/src/discord-ticket.ts:277,314–320` | 未取代 |
| 跨元件診斷日誌（1） | 回合的 trace ID 串連 Discord 顯示、模型、工具、Panel HTTP 與 Wings。`859ae1b:bot.py:23–30`、`859ae1b:core/diagnostics.py:11–79`、`859ae1b:core/classes.py:534–555,718–807,941–1043` | Core 有呼叫 ID 與結果，草稿有按客服單查找的處理階段及審閱紀錄，缺跨上述元件的共用診斷 ID。`719e131:apps/support-core/src/delivery/read-only-routes.ts:67–81,98–105,124–136`、`719e131:scripts/lib/ticket-observer.ts:252–278` | 部分取代 |

| `859ae1b` 停用能力 | 項數 | 依據 |
| --- | ---: | --- |
| 混合 AI 指令、WHMCS 身分／產品／服務選擇與 external ID 對應 | 5 | 混合指令開頭即返回。`859ae1b:cmds/cmd.py:13–64` |
| Minecraft 文字分析、MTR 圖片分析及 JSON 原子儲存 | 3 | 分析程式在返回之後，儲存 helper 無呼叫點。`859ae1b:cmds/context_menu.py:49–74,76–107`、`859ae1b:core/classes.py:175–183` |
| 安裝修復時暫停及解除暫停 | 2 | 兩筆呼叫只留在停用的混合指令。售後入口改用重跑安裝腳本。`859ae1b:cmds/cmd.py:13–16,90–99`、`859ae1b:cmds/event.py:18–33,179–240` |
| 長版 AI 免責聲明與同意 | 1 | 同意介面留在提前返回之後。啟用的模式選單顯示簡短備份提醒。`859ae1b:cmds/cmd.py:13–16,143–171`、`859ae1b:cmds/event.py:241–278` |

**56 項能力**，其中 45 項啟用，判定為已取代 3、部分取代 18、未取代 12、有意不取代 12。另有 11 項停用。前版有 4 列涉及判定變更。依能力計，自有伺服器對應由「部分取代」升為「已取代」，診斷日誌擷取由「部分取代」改為「未取代」，暫停、解除暫停及長版免責聲明三項轉停用。另新增 7 項啟用能力。

## 三種權限模式與逐項核准

### PteroAI sangege 的現行行為

選擇「伺服器無法啟動」或「其他伺服器設定項問題」時，會顯示「PteroAI 權限設定」。只有原提問者可在 300 秒內操作，逾時顯示「操作已取消」並移除選單。選定值保存在本次 `PteroAI` 實例，續談沿用。「卡在執行安裝腳本」有獨立的確認，原提問者須在 300 秒內按「重新執行安裝腳本」，取消或逾時會結束該流程。`859ae1b:cmds/event.py:156–208,241–292`、`859ae1b:core/classes.py:111–139,412–425,609–615`

`READ_TOOLS` 包含 `console`、`list_files`、`read_file`、`get_startup_config` 與 `inspect_forge_installation`。`WRITE_TOOLS` 包含 `send_power`、`edit_file`、`move_file`、`update_startup_config` 與 `reinstall_server`。`859ae1b:core/classes.py:401–410`

| 模式 | sangege 顯示文字 | 執行時的核准條件 |
| --- | --- | --- |
| `read_only` | Read only（僅讀取檔案與設定） | 讀取直接執行。寫入 schema 被移除，派送層也拒絕寫入。 |
| `ask` | Ask for approval（每項診斷與修改前詢問） | 每項讀取與寫入的模型工具呼叫都要原提問者核准。 |
| `approve_for_me` | Approve for me（自動診斷，修改前說明並詢問） | 讀取自動執行。模型提示要求說明診斷依據與擬改內容。每項寫入仍由原提問者核准。 |

模式以模型函式為單位執行。構造啟動設定變更摘要時，內部會先嘗試讀取舊值。`859ae1b:cmds/event.py:249–270`、`859ae1b:core/classes.py:735–761,814–840`

`ask_permission()` 回覆「是否允許以下操作？」並附摘要、原因及選用的詳細資料檔，寫入檔案時可附擬寫內容。`approve_for_me` 在有近期動作時會附最近兩項診斷摘要。只有原提問者可以點 ✅「允許」或 ✖️「拒絕」。預設為拒絕，等待上限 300 秒。等待結束後程式刪除確認訊息。拒絕或逾時會略過該工具，顯示「操作未執行」，以 `Operation denied.` 回傳工具結果，模型仍可繼續處理該輪。`859ae1b:core/classes.py:617–654,743–783,858–866`

長版聲明位於已停用的混合指令，該指令的按鈕只接受指令發起者操作，使用 `View_Extension` 的 60 秒預設逾時。啟用的三模式選單顯示備份提醒，選定 `approve_for_me` 後直接建立實例。`859ae1b:cmds/cmd.py:13–16,143–175`、`859ae1b:core/classes.py:25–27`、`859ae1b:cmds/event.py:241–292`

### SupportAIAgent 的導入要求

由經驗證的開單者**每張客服單選一次**，續談沿用。模式及同意狀態綁定可信任的客服單脈絡。選單標籤、說明、核准與取消提示全面使用繁體中文。下表的中文標籤為建議用語。

| 模式 | 建議標籤 | 業主於 2026-12-03 21:43 確認的行為 |
| --- | --- | --- |
| `read_only` | 僅讀取 | 執行獲授權的讀取，拒絕寫入。 |
| `ask` | 寫入前詢問 | 讀取直接執行。只對寫入逐項詢問，由開單者決定。 |
| `approve_for_me` | 由 AI 代為審核 | 由模型審查擬執行的操作。模型放行、符合 Core 政策且無異常的例行操作可自動執行，無須再詢問人員。未通過審查或有異常的操作停在執行前，依既有轉介流程處理。 |

**21:43 的模式差異**包括 `ask` 免去 sangege 對讀取的逐項核准，以及 `approve_for_me` 對符合 Core 政策的操作採用模型審查。sangege 的寫入仍由原提問者逐項核准。`859ae1b:core/classes.py:617–654,743–761,814–840`

**依業主 21:44 的要求**，客戶選 `approve_for_me` 時，啟用模式前先顯示長版「⚠️｜免責聲明與使用警告」。內容須說明除錯與維護操作由 AI 自動生成並執行，模型為 `gpt-6-luna`，可能誤判或誤操作，建議先完整備份。超大咖託管（Coffee Host）對 AI 操作衍生的任何結果（包含資料遺失、檔案損壞、設定錯誤及服務中斷）免責，繼續使用即表示已閱讀並同意自行承擔風險。由開單者點 ✅「我已閱讀並同意上述內容」才可啟用模式。點 ✖️「我不同意上述內容」或逾時時取消本次流程，顯示「❌｜操作已取消」並移除按鈕。`859ae1b:cmds/cmd.py:143–171`

**依業主 21:48 的要求**，使用 ptla（Application API 金鑰）的操作以管理權限執行，須加設額外檢查。**切換啟動指令、變更 egg、變更 Docker 映像、解除映像鎖定**是四項常見用途，使用 ptla 時豁免額外關卡，依所選模式走一般流程。例外仍適用 Core 的服務歸屬與操作政策。額外關卡的核准方式尚待設計。sangege 的 `/application` 路由選取 Application API 金鑰，現有模型工具的 Docker 映像更新走 Client API。`859ae1b:core/classes.py:228–229,1195–1202`

**依業主 2026-12-03 21:59 的要求**，使用 ptlc（Client API 金鑰）的操作必須嚴格限制在該客戶自己的伺服器範圍內，範圍內可執行任何操作。sangege 的客服單流程先解析並查得該伺服器的 `identifier`，再將它傳入同一個 `PteroAI` 實例。實例的 Client API 呼叫均以 `self.identifier` 組成單一伺服器路徑，涵蓋電源、WebSocket 憑證、resources、檔案列表／內容／寫入／更名、啟動設定與重裝。`859ae1b:cmds/event.py:93–127,131–145,278–280`、`859ae1b:core/classes.py:223–234,288–290,301–356,412–416,880–901,903–927,1070–1075,1132–1171,1195–1221`

導入需補齊可信任的 Discord 選擇與核准介面、客服單的模式及同意紀錄、Core 的逐項政策與模型審查結果、經驗證的 provider port、操作回讀及收據。Core 驗證開單者、當前客服單版本、接手狀態、已選自有服務及操作的精確輸入，並在執行前重新核對。模式與同意提供流程狀態，模型審查提供操作判斷，最終授權由 Core 執行。T1 重新啟動仍須有已驗證的客戶確認或操作者核准的復原例外，同一客服單及伺服器限一次嘗試，每台伺服器冷卻 120 秒，回讀狀態後才回報已提出請求。T2 仍須持久化、精確綁定交易且可原子消耗的一次性人工核准。T3 跨客戶操作及憑證輪替保留在代理範圍之外。`719e131:apps/support-core/src/services/permission-matrix.ts:18–49`、`719e131:apps/support-core/src/delivery/read-only-routes.ts:143–163,239–243,254–291`、`719e131:apps/support-core/src/services/hosting-support-service.ts:207–228` [操作核准設計](../decisions/0006-approved-provider-mutations-and-learning-loop.md)

## 基準外的平行工作

- **WHMCS 帳單供應商**（`feat/whmcs-invoice-provider`，`59235da`）已在較新的本地 `main`。納入該提交後，自有帳單會從可信任的客服單選擇經 `invoice:read` 查詢本人帳單，可補齊 `719e131` 草稿缺的 T0 路徑。現場仍需可用的 WHMCS 設定及金鑰權限。PayUNi 交易費查詢維持「有意不取代」。`59235da:packages/whmcs/src/invoice-provider.ts:18–75`、`59235da:scripts/lib/ticket-support-setup.ts:73–85`、`59235da:scripts/lib/ticket-observer.ts:269–278`
- **既有客服單補回草稿**（`feat/open-ticket-backfill`，`e6edbe6`）擴大啟動掃描納入的客服單範圍。`719e131` 已可處理有可信任開單嵌入訊息、近期尚無客服回覆的既有客服單。分支在缺少該訊息時，查驗最早符合條件、具直接頻道權限的非客服作者。合併可補足生命週期及開單資料覆蓋，兩列仍為「部分取代」。`719e131:scripts/lib/ticket-observer.ts:365–435,509–515`、`e6edbe6:scripts/lib/ticket-observer.ts:365–425,533–539`
- **Pterodactyl 唯讀介面**（`feat/pterodactyl-reads`，`aaecd82`、`7e62186`）將檔案及啟動設定 port 組入 GET-only 部署，並接上既有日誌工具。合併可讓 Core 的自有伺服器檔案及啟動設定路由取得資料，兩列的模型工具仍有缺口，維持「部分取代」。`get_server_logs` 可讀取並去敏 `/logs/latest.log`，使「伺服器診斷日誌擷取」由「未取代」升為「部分取代」。Wings 即時日誌與狀態事件仍待介接。`aaecd82:scripts/lib/ticket-support-setup.ts:61–72`、`7e62186:scripts/lib/ticket-support-setup.ts:61–74`、`7e62186:packages/pterodactyl/src/game-server-provider.ts:133–136`、`7e62186:packages/pterodactyl/src/server-log-lines.ts:13–41`、`859ae1b:core/classes.py:903–1043`

## 操作缺口與完成條件

- **帳戶資料與診斷。** `719e131` 的草稿接通知識檢索與自有伺服器狀態。去敏日誌缺少 provider，自有帳單另缺可信任選擇與 `invoice:read`。要接通檔案、啟動設定或 Console，須按已驗證的服務範圍限制路徑、大小與等待時間，對內容去敏，並在資料欠缺或結果無法確認時轉介客服。節點及伺服器資訊須依使用對象提供必要欄位。`719e131:scripts/lib/ticket-observer.ts:268–278`、`719e131:apps/support-core/src/services/hosting-support-service.ts:50–64,165–180`
- **執行及結果驗證。** Core 的 T2 提案與核准原型已綁定經驗證的客戶、伺服器、客服單版本與操作摘要。完整流程仍需使用限縮的 Core port、可信任核准、操作預覽、結果查核及範圍受限的收據。檔案寫入與移動需查核內容或來源及目的地。啟動變數與映像需回讀實際設定。電源操作需查核最終狀態。重裝需確認安裝結果。操作執行或投遞結果不明時應交由客服處理，避免盲目重試。`719e131:apps/support-core/src/delivery/read-only-routes.ts:254–291`、`719e131:apps/support-core/src/services/hosting-support-service.ts:184–228` [Core 操作原型](../integrations/pteroai-high-risk-capabilities.md)
- **Discord 與知識。** 主動指南與關鍵字回覆若納入客服流程，需根據可信任分類與已核准文件投遞，並遵循客服單狀態、冷卻及去重。客服審閱所需的工具紀錄可由去敏摘要與結果收據提供。面板上傳上限依業主裁定為 100 MB，較大的檔案及資料夾以 SFTP 處理。既有客服單的重複開單政策已收入知識庫。 [第 14 輪重跑報告](golden-set-step12-kb-rerun-14.md)

## 業主營運流程

- **管理群教學。** 已授權的管理人員可在管理群提交教學或還原提案，修改限已審核的章節，擁有者核定版本。發布時重建語意索引，客服的知識檢索讀取最近已核准的發布版本，並可引用教學日期。官方 embeddings 為發布所需。`719e131:scripts/lib/discord-management.ts:75–108,185–203`、`719e131:apps/support-core/src/services/teaching-service.ts:87–124,147–177,187–226`、`719e131:apps/support-core/src/adapters/file-teaching-corpus.ts:37–74,85–108,135–160`、`719e131:scripts/lib/ticket-support-setup.ts:44–54`
- **提及管理人員及回送人工答覆。** 觀察器可把已查驗的客服單轉介管理頻道，提及設定的管理身分組。已授權人員回答後，Core 潤飾答覆，觀察器重驗客服單再投遞私人草稿，由客服人員審閱和回覆。適合跨客服單重用的答覆會建立教學提案。`719e131:scripts/lib/discord-management-payloads.ts:136–146`、`719e131:scripts/lib/discord-management.ts:132–157,185–270`、`719e131:apps/support-core/src/services/relay-service.ts:51–68,80–111`、`719e131:scripts/lib/ticket-observer.ts:475–490`
- **續談與長期知識。** 同一客服單可透過範圍受限的對話歷史續談。長期教學由版本化發布流程提供，供之後的客服單檢索，待審內容仍在提案中。`719e131:packages/agent-loop/src/history.ts:5–42`、`719e131:packages/agent-loop/src/index.ts:339–351`、`719e131:apps/support-core/src/adapters/file-teaching-corpus.ts:135–160`

業主的目標約為 40% 工具或 API 解決、40% 文件回答、20% 轉介管理人員。工具解決比重仍受限於帳戶資料介接及可驗證的操作流程。第 25 輪文件題重跑的 13 題有 5 題正確、7 題錯誤、1 題未評分，已評分題目中有 7 題轉介。這批文件題評量提供文件回答表現，實際客服單分流比例仍需現場觀測。 [第 25 輪重跑報告](kb-rerun25.md)

本次依固定提交核對可達路徑，部署程序現況、Discord 實際投遞、模型行為、供應商回應與操作完成狀態均待現場驗證。歷史 ZIP 與本機知識庫原文未隨提交提供，相關舊版記載及政策依據見整合筆記與版控內重跑報告。 [整合筆記](../integrations/pteroai.md) · [能力稽核證據](pteroai-capability-audit-evidence.md)
