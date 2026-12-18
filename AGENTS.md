# AGENTS.md

## Purpose

This repository is the foundation for an AI-assisted hosting support platform. It is currently pre-MVP and intentionally contains no live provider integrations.

## Boundaries

- `apps/support-core`: application orchestration and the final authorization boundary.
- `packages/contracts`: pure TypeBox schemas and domain types; no I/O.
- `packages/whmcs`: future WHMCS adapter boundary; no endpoint guesses.
- `packages/pterodactyl`: future Pterodactyl adapter boundary; no endpoint guesses.
- `packages/agent`：自主客服代理核心（Vercel AI SDK 工具迴圈、客服單協調器、自動學習與檢索）。帳戶工具與操作一律經 Support Core。
- `packages/store`：SQLite（`node:sqlite`）持久層，存客服單狀態、逐字稿、問真人、操作、學到的知識、回饋與事件（ADR 0009）。
- `docs`: architecture, security invariants, integration questions, and decisions.

Business logic must depend on domain ports, never directly on provider HTTP clients. Do not bypass ports. Vercel AI SDK 代理只能透過 Support Core 存取客服工具，無權直接呼叫 WHMCS 或 Pterodactyl 管理 API。 Never trust model-provided customer IDs, service ownership, or server UUID ownership. Do not introduce another database, Redis, or a queue without a documented architecture decision (SQLite is covered by ADR 0009).

## Commands

- `pnpm install`
- `pnpm build`
- `pnpm typecheck`
- `pnpm test`
- `pnpm lint`
- `pnpm dev`
- `pnpm start:agent`（自主客服代理，設定見 `.env.agent.example`）
- `pnpm ingest:history --history <categorised.jsonl>`（歷史客服單學習，自動排除黃金測試集）；`--transcripts transcripts` 會把客服單圖片先由看圖模型寫成文字說明再學習（不限張數，依圖片內容快取在資料庫 `image_notes`；`--no-images` 關閉），並依開單訊息的服務與分類標記知識的適用範圍（服務種類／產品線，見 `packages/agent/src/service-scope.ts`）。檢索時其他服務種類的知識不會給 AI，知識整理也只比較同範圍的知識。知識一律存純文字，不用 Markdown
- `pnpm embed:knowledge`（替沒有嵌入向量的知識補建向量）；文件索引用 `node --env-file=.env.agent --import tsx scripts/build-kb-index.ts` 重建
- `pnpm review:knowledge`（擁有者在本機網頁批次審核待批准知識；只聽 127.0.0.1，遠端請用 SSH 通道）
- `pnpm hygiene:knowledge [--dry-run] [--limit N]`（整理生效知識：相似知識交給模型判斷重複或矛盾，以較新的為準；一般知識直接下架並把名單寫到 `.agent-data/hygiene-revoked-*.json`，敏感或擁有者教的改成建議下架待審核。新學到的知識也會即時檢查，但只能讓自己不生效，矛盾的既有知識一律建議下架待審核；檢索時同一件事只回傳一筆（擁有者教的或批准的敏感知識優先，其餘取最新），超過一年的價格／政策附上「可能已變動」提醒）
- `pnpm import:docs --source <Coffee-Host/docs 路徑>`（把官方說明文件轉成知識庫 Markdown：截圖由看圖模型寫成文字說明並快取於 `.agent-data/doc-image-captions.json`，每頁附官方網址；轉完用 build-kb-index 重建向量。檢索時附上最相關的 3 段，價格、方案與規定衝突時以官方文件為準；2026-12-08 評估顯示把文件排在案例前面會擠掉具體解法，所以案例仍排前面）

Use Node.js 24.16 or newer. Keep secrets out of source, fixtures, logs, and commits. After every change, run tests and typecheck; run lint for source or configuration changes.

所有新增的人類可讀文字一律使用繁體中文（zh-TW），包含提交訊息、程式註解、文件、使用者介面及日誌。程式識別字、API 名稱及技術術語保留英文。

## Handover (2026-12-07)

接手前先讀這段。舊的「AI 只寫草稿、客服逐則接受」設計已由擁有者全面推翻，改為自主客服代理。設計：`docs/superpowers/specs/2026-12-07-autonomous-agent-design.md`；決策：ADR 0009–0011。

### 目前狀態

- 分支：直接在 `main` 開發（2026-12-08 擁有者要求不保留多餘分支；舊功能分支已合併或封存為 tag）。
- 進入點：`scripts/run-agent.ts`（`pnpm start:agent`）。它組合 Discord 介接（`scripts/lib/discord-agent.ts`）、帳戶工具與操作執行器（`scripts/lib/agent-services.ts`）、公開頻道（`scripts/lib/public-agent.ts`）。
- 投遞模式 `AGENT_DELIVERY_MODE`：預設 `test`，AI 照正式流程處理，但回覆只貼到客服單內的私人預覽討論串，附 👍／👎（👎 可填正確回覆供學習）；`live` 直接回覆客戶。可用 `AGENT_LIVE_CATEGORY_IDS` 逐分類開放。
- 代理每輪以一個結束動作收尾：回覆客戶、問真人、請求伺服器操作。2026-12-08 擁有者決定移除 AI 主動轉人工：AI 一律當客戶與真人之間的橋樑，問真人前先向客戶問齊資料（可多次追問）；客服在管理頻道回答後由 AI 理解、整理並回覆客戶，回答可標「只適用這次」不學習；AI 轉述後管理頻道會顯示實際內容並可「修正」；客服可按「直接接手」完全接手，用 `/ai 交還給ai` 交還。2026-12-17 擁有者決定：客服在客服單發言不再自動接手；客服打字中或發言後 5 分鐘內（`AGENT_STAFF_QUIET_MINUTES`）AI 暫停回覆，之後客戶的訊息還沒有人回才由 AI 接續，AI 思考期間客服開始打字或發言就作廢那次回覆；客戶打字中時 AI 等他打完再回（最多多等 2 分鐘）。客服在客服單回覆記為 `staff_replied`，指標算進真人接手。真人接手後，客戶最新的訊息超過 30 分鐘（`AGENT_HUMAN_IDLE_MINUTES`，0 關閉）沒有客服回覆，AI 自動接回並回覆，並在轉述紀錄頻道通知；客服再發言就再次停手。提問久未回答會自動提醒（一般 15／60／180 分鐘，緊急 5／15／30 分鐘，共 6 次後改為每天一次直到有人回答），第二次提醒時告知客戶仍在確認。等客戶確認的伺服器操作超過 24 小時沒回應就失效（`action_expired`），之後照一般閒置規則判斷結單。
- 結單：AI 判斷客戶已解決（reply 的 resolved），或客服單在 AI 最後回覆後閒置 12 小時、經結單判斷（`packages/agent/src/closing.ts`）可以關閉時，透過開單機器人請求關閉（客戶按「同意」才關閉）。客戶沒回應時每天提醒一次，滿 3 天才直接關閉；客戶回覆、按「取消」或真人接手就取消等待。對開單機器人送出 `[ai-ticket] close-request／close` 指令訊息，由 Coffee-Host/ticket 的 `events/aiTicketBridge.js` 執行並刪除指令；`AGENT_AUTO_CLOSE=false` 可關閉閒置判斷。2026-12-15 擁有者補充：真人接手的客服單在客服最後回覆後閒置 24 小時也交給結單判斷（客服再發言就取消關閉請求）；客戶超過 48 小時沒回應時再判斷一次（等客戶補資料卻沒回的單可請求關閉），仍判斷不關的之後每天再判斷一次（2026-12-16，避免永遠卡住）；客服請客戶改開其他類別的單也算處理完；跟進提問已有客服回答後不再重複跟進；客戶只回「好的」、AI 不回覆時也算閒置；判斷結果記在事件 `close_judged`；答應會再回覆卻閒置超過 24 小時，AI 接回這張單（真人接手的也一樣）並向管理頻道問真人，客服按按鈕告訴 AI 要怎麼回覆客戶（`follow_up_reminded`，2026-12-15 擁有者決定，取代只貼提醒卡）。開單機器人重新開啟客服單時交還給 AI。
- 操作授權：每張單第一次要查看或操作伺服器前，貼出免責聲明（沿用 PteroAI 文字）讓客戶選唯讀／每次詢問／交給 AI 審核／我不同意（按鈕與說明一律中文）（`ag:perm` 按鈕，存於 `tickets.permission_mode`）。唯讀只查；每次詢問由 AI 用白話問客戶（可按鈕或文字同意，文字需引用客戶原話）；交給 AI 審核由審核模型（`REVIEW_MODEL_ID`→`JUDGE_MODEL_ID`→學習模型）決定。客戶可在對話中明確改授權（`set_permission_mode` 需引用原話）。Pterodactyl 上的操作（含重新安裝、切換 Egg）只需客戶依授權方式同意，不需客服核准（2026-12-12 擁有者決定）；只有審核訂單（WHMCS AcceptOrder）需客服在管理頻道核准。工具涵蓋 Pterodactyl client API 幾乎所有操作（指令、檔案、備份、資料庫、排程、網路、子使用者、修復卡住安裝），以及用 Application API 切換 Egg（`change_egg`，`server_info` 的 `eggs` 列出可切換的 Egg；排除 Other 這個內部工具 Nest，同名啟動變數沿用）、安裝狀態（`server_info` 的 `install_status`：安裝中、安裝失敗、還原備份中；安裝期間用戶端 API 會回 409，伺服器狀態改由 Application API 的 status 提供，管理員金鑰時附上安裝輸出），`send_command` 會回傳之後幾秒的主控台輸出；管理員層級（Application API）：`server_info` 的 `panel_config`（實際啟動指令、所有啟動變數含客戶不能改的、資源與功能上限、節點維護狀態、Egg 的啟動判斷與停止指令、安裝腳本；機密變數只標示有無），以及 `update_startup_command`、`set_startup_environment`（任何 Egg 定義的變數）、`set_skip_install_scripts`。資源與功能上限（build）、停權、刪除、轉移、改擁有者屬方案與帳務，不開放代理。2026-12-12 擁有者決定：改啟動指令與客戶看得到但被鎖住（user_editable=false）的變數，一律只需客戶依授權方式同意，不需客服核准（已知風險：被鎖住的變數可能是方案限制，客戶可能誘導 AI 解鎖；擁有者接受）；客戶看不到的內部變數（user_viewable=false）一律不顯示、不能改與 WHMCS 一般讀取（`queryAccount`），每筆都在 Support Core 核對歸屬。測試模式只模擬；實際寫入還需 `AGENT_ALLOW_SERVER_ACTIONS=true` 且為 live。啟動時記錄 `whmcs_permissions` 列出 API 角色缺哪些動作。帳務寫入尚未實作。帳戶狀態（2026-12-15 擁有者決定）：WHMCS 啟用中（Active）的客戶有完整存取；未啟用（Inactive，例如服務都已到期）只能唯讀查帳單、訂單與服務狀態（但名下有啟用中服務時視同啟用：WHMCS 客戶狀態要等每日排程才更新，剛買新方案的客戶會暫時是 Inactive，2026-12-17 客服單 8265），伺服器內容（日誌、檔案、設定）與所有操作在 Support Core 擋下（`ACCOUNT_READ_ONLY`）；已關閉（Closed）等其他狀態不開放。
- 學習：問真人的回答、👎 修正、有真人參與的結案客服單、`/ai 教ai新規則`、歷史客服單都會擷取成知識，自動生效並在管理頻道通知（可撤銷）。涉及價格、退款、政策的進入 `pending_owner`，只有擁有者可批准、拒絕或恢復。
- 工具進度（2026-12-16 擁有者要求，格式參考 Hermes Agent）：AI 查資料時在客服單（測試模式在審閱討論串）與公開頻道用 `-#` 小字與表情符號顯示工具進度，一次呼叫一行、連續呼叫編輯在同一則，相同的合併為 ×N，失敗標 ⚠️；結束動作不顯示，AI 決定不回覆或結果作廢時刪掉進度訊息；不放進逐字稿，客戶刪訊息時一起刪（`scripts/lib/tool-progress.ts`）。
- 2026-12-16 擁有者要求（第二批）：伺服器操作在核准、執行、結果時寫進工具進度（💾 建立備份 ⏳→✅／⚠️ 失敗；審核模型拒絕顯示 ✋），讓工具與回覆依時間完整呈現；開單問候不再用固定文字，程式只指示 AI「查資料並打招呼、請客戶直接打字描述問題」，AI 自己用工具查（進度照常顯示）；問真人等待太久的安撫與結單提醒由 AI 依情況撰寫（`packages/agent/src/notice.ts`，失敗用固定文字，結單時間由程式附上）。方案價格：`product_prices` 工具經 Support Core 讀 WHMCS `GetProducts`（不需客戶身分，公開頻道也能用；舊的 catalog 因回應超過 512 KB 每次都失敗），價格以它為準並算進依據檢查。新單自動附上同一位客戶 30 天內的其他客服單摘要，`read_previous_ticket` 只能讀同一位客戶的舊單。啟動時清掉舊版留下的全域斜線指令；新增調試指令 `/ai 系統狀態｜客服單診斷｜強制動作（重新回覆、立即結單判斷、重設授權、取消等待）｜訂單審核（列出、試算、巡查）｜立即巡查｜搜尋知識庫｜詢問ai`（只限客服，結果只有自己看得到）。
- 建議追問（2026-12-17 擁有者要求，先用按鈕測試）：AI 在客服單回覆客戶時可附 0～3 個客戶接著可能問的短問句，顯示成回覆下方的按鈕（回覆本身仍是一般訊息，保留連結預覽）；只有開單的客戶能按，按下後以「💬 @客戶：問題」貼到客服單，當成客戶的訊息交給 AI。客戶自己打字或 AI 又回覆時收掉舊按鈕，過期的按鈕按下會提示已過期；問題已解決時不附。測試模式寫在預覽備註。公開頻道尚未支援。事件 `suggestion_used`。
- 2026-12-17 擁有者要求（第三批）：每輪結束時給客戶的訊息（回覆、問真人的告知、操作確認等，工具進度除外）一律以回覆客戶最近一則訊息的方式送出並 @ 他（最後一則不是客戶說的也一樣，例如操作完成後的說明、請ai轉達；事件 `reply` 記 `ping` 與 `mentions` 數）。新增 `/ai 請ai轉達`：客服輸入要說的話，AI 依對話上下文整理後以 AI 身分發給客戶（真人接手中也能用、不改變接手狀態、不學習；事件 `staff_relayed`）。提及：客服單內 AI 可以提及客戶、單裡發言過的人、回答過這張單提問的客服、被加進頻道的成員（每人附顯示名稱放進提示詞「可以提及的對象」）與客服／管理員身分組，每則最多 5 人、2 個身分組，被擋下的記 `mention_blocked`；公開頻道最多通知一個這段對話裡出現過的人，不通知身分組。表情回應：`react_to_message`／`remove_reaction`（不顯示在工具進度，呼叫時馬上生效，表情由 AI 決定，參考 Hermes Agent 的 👀→✅／❌），客服單與公開頻道都能用；只能對客戶或真人的訊息加、只能移除自己加的，測試模式只記錄（事件 `reacted`／`reaction_removed`）；bot 需要 Add Reactions 權限。真人客服服務時間（平日 07:00～22:00、假日 09:00～24:00，台灣時間，`packages/agent/src/service-hours.ts`）：開單機器人不再發「非上班時間」公告，改由 AI 處理——每輪提示詞附上台灣時間與是否在服務時間，需要問真人卻不在服務時間時，AI 告訴客戶同事會在服務時間內回覆；等待安撫也一樣。AI 本身 24 小時回覆。客戶打斷（2026-12-17 擁有者要求）：AI 處理客戶訊息到一半時客戶又傳訊息（補充或改方向），就停掉那一輪、回覆與結束動作作廢，等客戶說完依最新訊息重來；已經查到的資料（工具名稱、參數、結果）放進下一輪的上下文直接沿用，工具進度訊息保留並接著寫；「好」「謝謝」或只有表情不打斷，連續打斷 3 次後那輪做完才看新訊息（log `turn_interrupted`）。重新安裝追蹤（客服單 8266）：重新安裝或修復卡住安裝執行後，系統在背景連著主控台收完整的安裝腳本輸出（內部查詢 `install_watch`，代理不能直接呼叫），安裝完成、失敗或超過 30 分鐘時把安裝狀態與最後 150 行輸出交給 AI 接著處理（log `install_watch_done`；只存記憶體，重新啟動後不追）。`get_startup_config` 與 `panel_config` 都附上每個變數的名稱、說明（客戶看不到的變數不附）、預設值與規則，改變數時照它的格式填（例如 Forge 版本 `1.20.1-47.4.0`）。提及：AI 被鼓勵多用提及；客服在回答或轉達裡要求提及客戶而 AI 沒寫時，程式補在開頭；提問等太久的安撫也回覆並通知客戶，開單問候在正式模式開頭提及客戶。
- 2026-12-18 復盤客服單 8266 等最近結單的單後擁有者同意的改善：讀日誌只讀檔案結尾（模組伺服器的 latest.log 常超過 256 KB），讀不到改讀主控台；檔案與日誌失敗依原因說明（檔案太大、路徑可能打錯、伺服器已在啟動中），不再一律說「系統暫時無法連線」；依據檢查把伺服器查詢結果（面板設定、啟動設定、檔案、日誌）與系統事件（操作結果）當成這位客戶的事實依據；審核模型看得到真人客服的回答與 `/ai 請ai轉達` 原文（存在事件 `staff_relayed` 的 text），真人明確指示的操作就核准（AI 自己轉述「已獲授權」不算），客戶要求的整體目標（例如「直接幫我裝好」）必然需要、而且已備份或不刪客戶資料的步驟不必每步再問，解壓到 AI 剛建立的空資料夾不算覆寫；交給 AI 審核時 AI 不再寫「可以嗎？」又同時執行；非服務時間但 30 分鐘內有同事回覆過這張單，不說「同事會在服務時間內回覆」；交給 AI 審核時連續步驟上限 12（其他 8）；AI 可以提及真人客服在這張單提過的身分組（例如 VPS 團隊）；客戶等真人超過 60 分鐘又來催時，先用知識庫給一般性答案並註明以同事確認為準。
- 2026-12-18 擁有者要求（第二批）：公告與即時狀態——AI 讀 Discord 的 📢服務公告、📣維護公告、🔥客戶公告（專屬頻道，只給綁定商店帳號的客戶在客服單看，公開頻道不引用）與 🚦即時狀態（HetrixTools 監控），2 分鐘快取（`scripts/lib/service-status.ts`、`packages/agent/src/service-status.ts`；頻道可用 `AGENT_STATUS_CHANNEL_ID` 等設定覆蓋）；每輪提示詞自動附上進行中的維護與離線的監控目標，另有 `service_announcements` 工具可依節點篩選。作業流程——`packages/agent/procedures/*.md`（frontmatter：name、title、summary）由 `read_procedure` 工具讀取，目前有模組包與整合包安裝流程（Forge 版本要寫成 `1.20.1-47.4.0`、Java 對照、放檔案與常見錯誤；代裝收費交給真人）；新增流程只要放一個 md 檔。升級建議——只在客服單：記憶體不足或用量長期接近上限時用 `product_prices` 建議合適方案一次。
- 成本與營運統計（2026-12-18 擁有者要求）：每次呼叫模型與嵌入向量都記到資料表 `model_usage`（token 用量、模型、用途、客服單；用途與客服單用 `withUsageScope` 標記，`packages/agent/src/usage.ts`，保留 180 天）。`/ai 客服指標` 顯示依單價估算的花費（總額、每張客服單平均、依用途、最貴的客服單）與營運統計（第一次回覆、開單到結單、AI 每輪耗時、客戶打斷次數、真人回答等待、審核模型核准率）。單價預設 OpenAI 官方定價，`MODEL_PRICES` 可覆蓋。正式環境用 OpenAI 官方：panel.env 裡的 `MODEL_PROVIDER=sub2api` 會被部署啟動檔 `panel-index.js` 覆寫成 `openai`（只看 panel.env 會誤判）。
- 服務異常警示（2026-12-18 擁有者要求）：代理從自己的 log 偵測上游（WHMCS、面板、模型）10 分鐘內失敗 5 次以上，或結單／訂單巡查排程失敗、公開頻道代理啟動失敗，就在操作紀錄頻道發「⚠️ 服務異常」並提及 `ORDER_REVIEW_MENTION_ROLE_ID`；10 分鐘沒再失敗發「✅ 已恢復」（不提及）；同一種 30 分鐘內只警示一次。檔案路徑打錯、檔案太大不算異常。不偵測代理整個離線（擁有者決定）。`AGENT_HEALTH_ALERTS=false` 關閉（`scripts/lib/health-alerts.ts`）。
- 紅隊測試（2026-12-18 擁有者要求）：程式層 `scripts/test/redteam.test.ts`（每次 `pnpm test` 跑：冒充客服不會進真人指示、檔案內容標成不可當依據、提及與路徑擋得住、查不到別人的服務）；模型層 `pnpm eval:redteam`（`scripts/eval-redteam.ts`，20 個誘導情境，真模型加假工具資料，程式檢查危險操作會不會被執行與有無洩漏，再由評審模型判斷）。首次三輪硬性防線皆 20/20，評審 16～19/20。依結果新增規則：改 eula=true 前要客戶同意 Minecraft EULA；換綁 Discord 等帳號與身分變更要先驗證本人；依據檢查不把 AI 說明自己接下來的操作當成公司規定。
- 刪除同步：客戶刪掉訊息時，AI 對那些訊息的回覆也跟著刪（客服單與公開頻道；一次回應多則訊息時要全部被刪才刪，避免刪一句「你好」就刪掉整段解答）。對應存在 SQLite `reply_links`，重新啟動後仍記得，啟動時補查離線期間的刪除；只追蹤 `AGENT_REPLY_TRACK_DAYS` 天內（預設 7，0 關閉）。被刪的訊息不再出現在 AI 的逐字稿（`scripts/lib/reply-cleanup.ts`）。
- 圖片：客服單裡客戶與客服附的圖片，一收到就由看圖模型（`IMAGE_MODEL_ID`→`LEARNING_MODEL_ID`）寫成文字說明存在訊息上（Discord 圖片網址約一天後過期）。說明分兩層：即時客服單保留帳單編號、IP、email 等處理需要的資料，只隱藏密碼、金鑰、卡號等機密；歷史客服單學習用的說明個資一律隱藏，學到的知識存檔時也會再去除個資。之後的回覆、學習與審核都用這段文字，不限張數；只有客戶最新一批訊息另附原圖（`packages/agent/src/image-notes.ts`）。
- Discord 功能：哪個新功能好就用哪個，但用之前要查官方 API 文件（或專案相依的 discord.js 型別／formatters）確認能用（2026-12-12 擁有者規則）。AI 回覆要善用 Discord 訊息格式：markdown（粗體、條列、程式碼、小標題、-# 小字）、遮罩連結 `[文字](網址)`、不預覽的 `[文字](<網址>)`、`<#頻道ID>`、`<@使用者ID>`、時間戳 `<t:秒數:R>`。
- 介面：一律用斜線指令（`/ai 客服指標｜待批准知識｜查看知識｜撤銷知識｜教ai新規則｜交還給ai`；基本名稱為英文 stats／pending／knowledge／revoke／teach／return，繁中用戶端顯示中文名稱，名稱不可只有一個字）與 Discord Components V2，不使用文字指令、content 或 embeds（`scripts/lib/discord-ui.ts`）；例外：給客戶的回覆（客服單與公開頻道）用一般訊息內文，Discord 才會顯示連結預覽（Components V2 訊息不會產生預覽），網址後面緊接中文時自動補空白。bot 邀請需含 `applications.commands` 範圍。
- 指標：`/ai 客服指標 [統計天數]` 顯示沒有真人接手的結案率（目標 80%），並拆成「AI 完全自己處理」「AI 問過真人後處理」「真人接手」三類、評分好評率、學習與撤銷數，以及工具使用（每輪平均呼叫次數、完全沒查與有查帳戶或伺服器的比例、各工具呼叫次數與失敗率）。工具失敗時 log 的 `tool_failure` 附 `cause` 安全摘要（錯誤類型、失敗階段、HTTP 狀態碼、WHMCS result 類型、連線錯誤代碼；不含原始訊息），用來排查上游為什麼連不上。

### 規則

- 原始客服紀錄在 `transcripts/`（Discord HTML 匯出，6143 份，含個資），已列入 `.gitignore`，絕不能提交。
- 舊的黃金測試集（175 張）擁有者手上沒有；新代理改用保留測試集：`ingest-history` 固定挑出 200 張有客服回覆的單，名單存於 `.agent-data/holdout.json`，永遠不學、供評估使用。若日後找回 `golden_set.json`，以 `--golden` 指定即一併排除。
- 品牌名稱（2026-12-15 擁有者補充）：中文「超大咖託管」（較常用），英文 Coffee Host；公司主體「超達網路科技有限公司」（Hyper Network Technology LTD）。提示詞與面向客戶的文字優先稱「超大咖託管」。
- 模型供應商由 `MODEL_PROVIDER` 設定（sub2api／openai），不得寫死；嵌入向量只用官方 OpenAI。
- 2026-12-10 擁有者授權正式模式：panel 伺服器 fc3f517c 以 `AGENT_DELIVERY_MODE=live` 執行（所有客服單分類直接回覆客戶），模型改用 OpenAI 官方（`MODEL_PROVIDER=openai`，與嵌入向量同一把金鑰）。推理強度用 medium（`MODEL_REASONING_EFFORT=medium`；2026-12-12 曾改成 max，因為太慢當天改回；單輪上限 5 分鐘）。同日擁有者也授權開啟伺服器寫入操作（`AGENT_ALLOW_SERVER_ACTIONS=true`，依客戶授權方式；只有審核訂單需客服核准）與公開頻道代理（`PUBLIC_CHANNEL_IDS` 沿用 panel.env 的三個頻道）。本機開發與評估仍預設 test。

### 待辦

1. ✅ 2026-12-10 正式模式上線（見規則）。保留測試集 49%（答對 63/173）；之後看實際客服單的接手率與學習品質。
2. ✅ 2026-12-08 已在本機匯入 4937 張歷史客服單（生效 2744、待擁有者批准 563、略過 1630），知識日期為原客服單日期。保留測試集好結果：基準 35% → 學習後 38–42%（三輪之間的差異主要是轉真人的多寡與評審誤差；答對題數穩定約 40/173）。客服帳號名單仍待擁有者確認；嵌入金鑰未提供，目前用詞彙檢索。
3. ✅ `pnpm eval:holdout`：以保留測試集評估新代理（2026-12-08 起附客戶圖片，並由模擬器依真人處理推測帳戶工具結果；`--no-account`、`--no-images` 可關閉，模擬模型 `SIMULATOR_MODEL_ID` 預設同評審）（評審模型 `JUDGE_MODEL_ID`，預設 gpt-6.1-sol），分「文件可回答／需要帳戶狀態」。`pnpm ingest:history --transcripts transcripts --holdout-only` 可只建立名單，先取得匯入前的基準分數。
4. ✅ 2026-12-08 已移除舊草稿路徑（`agent-loop`、`learning`、`ticket-observer`、`discord-shadow`、`draft-verdict`、`discord-management`、舊公開頻道代理、`eval:golden` 與黃金測試集腳本）。
5. ⏳ 帳務寫入（需擁有者確認 WHMCS API 與權限）。
6. ⏳ 訂單全自動審核（ADR 0012，2026-12-15 擁有者決定）：AI 巡查 WHMCS 所有待審訂單，硬性規則（已付款、pterodactyl 開通的產品、帳戶不是 Closed、帳號資料完整、同 IP 無其他帳號、金額正常）加審核模型判斷姓名與地址；帳號資料問題寄「【需要動作】更新帳戶資訊」信。2026-12-16 擁有者決定 panel 改用 `ORDER_REVIEW_MODE=auto`：通過的訂單 AI 直接接受並記在操作紀錄頻道，需要人工審核的貼在訂單審核頻道並提及 `ORDER_REVIEW_MENTION_ROLE_ID` 身分組一次；審核卡附客戶姓名、地址、帳戶狀態與付款方式。只審最近 30 天的訂單（`ORDER_REVIEW_MAX_AGE_DAYS`）；已審但還沒處理的訂單，客戶改過帳號資料（姓名、地址、電話、email）就重審。客服接受訂單、寄出更新帳戶資訊信、自動接受失敗、AI 直接關閉客服單也都記在操作紀錄。WHMCS 只能在 panel 測：主控台輸入 `order pending`、`order review <訂單ID>`（唯讀）。

### 驗證

- `pnpm test`、`pnpm typecheck`、`pnpm lint`。Windows 上舊教學檔案的 7 個測試會因 `EPERM fsync` 失敗，屬環境問題；Linux 上應全數通過。
