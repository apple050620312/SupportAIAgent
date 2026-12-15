# ADR 0012：訂單全自動審核

- 狀態：已採用（先以建議模式上線）
- 日期：2026-12-15

## 背景

WHMCS 的待審（Pending）訂單原本全靠客服手動檢查後按接受。AI 只在客戶開單說「已付款但沒開通」時，才會送 `accept_order` 給客服核准。擁有者希望由 AI 巡查所有待審訂單，照客服平常的標準審核，通過就自動接受並開通。

## 決策

**巡查**：代理每 5 分鐘（`ORDER_REVIEW_INTERVAL_MINUTES`）讀一次 WHMCS 的 Pending 訂單，啟動時也先跑一次。所有讀寫都經 Support Core 的 `OrderReviewService` 與 `PendingOrderProvider` port，WHMCS 介接在 `packages/whmcs/src/order-desk.ts`。

**硬性規則**（純程式判斷；任一條不通過就交給人工，不呼叫模型）：

- 帳單沒付款（金額不是 0）：先跳過、不通知，付款後下一輪再審。
- 產品依 WHMCS 的開通模組分類（擁有者 2026-12-15 決定）：只有 `pterodactyl` 開通的產品可以自動接受。`convoy`（VPS）、`directadmin`、沒有開通模組的產品（抗攻擊服務、代裝、贊助等），以及產品目錄找不到的項目一律轉人工。`ORDER_MANUAL_PRODUCT_IDS` 可再指定個別產品轉人工。
- 客戶帳戶不是 Active 或 Inactive（例如 Closed）。WHMCS 會把沒有啟用中服務的客戶自動改成 Inactive，第一次下單的新客戶也是，所以 Inactive 可以審。
- 帳號資料缺欄位：名字、姓氏、地址、城市、郵遞區號、國家、電話。
- 台灣（TW）客戶的姓名沒有中文字（擁有者 2026-12-15 規定）：歸類為帳號資料問題，寄「更新帳戶資訊」信。
- 同一個下單 IP 出現在最近 200 筆訂單中其他帳號的訂單（只算數量，不讀其他帳號的資料）。
- 付款異常：帳單不是 Paid、還有未付餘額、已付金額加餘額少於總額；金額為 0 且用了優惠碼。

**升級、降級與變更配置選項**（擁有者 2026-12-15 決定不需人工確認）：整張訂單都是既有服務的異動時，只檢查已付款（或免費）、帳戶不是 Closed；方案升降級另外確認目標方案是 pterodactyl 開通的產品。不檢查帳號資料、同 IP，也不呼叫模型。

**審核模型**（`createOrderJudge`，模型沿用 `REVIEW_MODEL_ID` → `JUDGE_MODEL_ID` → 學習模型）：判斷姓名是否像真名、地址是否合理且與國家相符。模型對邊界案例的判斷不穩定，所以連續兩次都說接受才算接受。只送姓名、公司、地址欄位、帳號建立日期、email 是否驗證、訂單項目、金額、付款方式、優惠碼；不送 email、電話號碼或其他帳號的資料。

**帳號資料問題**（缺欄位，或模型判斷姓名、地址有問題）：寄出 WHMCS 信件範本「【需要動作】更新帳戶資訊」（`ORDER_PROFILE_EMAIL_TEMPLATE`）。同一張訂單只寄一次；之後每 2 小時比對帳號資料雜湊，資料變了就重審。

**模式**（`ORDER_REVIEW_MODE`）：

- `off`（預設）：不巡查。
- `suggest`：每張已付款訂單在訂單審核頻道（`ORDER_REVIEW_CHANNEL_ID`，沒設定時用核准頻道）貼審核卡（建議接受或轉人工、理由、WHMCS 後台連結），附「接受訂單並開通」按鈕；帳號資料問題附「寄送更新帳戶資訊信」按鈕。由客服決定。
- `auto`：可自動接受的直接 `AcceptOrder`（接受前重查仍是 Pending 且已付款），在訂單審核頻道記一筆；帳號資料問題自動寄信；其他貼審核卡。另外需要 `AGENT_DELIVERY_MODE=live` 與 `AGENT_ALLOW_SERVER_ACTIONS=true`，否則退回建議模式。

**訂單審核頻道保持乾淨**：頻道只放還要人處理的訂單；自動接受的紀錄發到操作紀錄頻道。每 10 分鐘刪掉頻道裡 bot 發的、已經沒有在追蹤的訊息，所以所有訂單處理完時頻道是空的（客服自己的訊息不動）。規則改版（`ORDER_RULES_VERSION`）時，還沒有結果的訂單照新規則重審。

**結果追蹤**：已審過、還沒有結果的訂單，一旦不在 Pending 清單就查實際狀態（Active／Cancelled／Fraud），記為客服的決定；審核卡隨即自動刪除。等人工的訂單比照問真人提醒（15／60／180 分鐘，之後每天）。

**上線門檻**：先跑建議模式。`/ai 客服指標` 會顯示一致率，以及最重要的「AI 說接受、客服卻取消」件數；擁有者看過後再切 `auto`。

## 影響

- 新增 SQLite 資料表 `order_reviews` 與事件 `order_reviewed`、`order_auto_accepted`、`order_profile_email_sent`、`order_outcome`（沿用 ADR 0009）。
- 使用的 WHMCS 動作：`GetOrders`、`GetClientsDetails`、`GetInvoice`、`GetProducts`、`AcceptOrder`、`SendEmail`、`GetEmailTemplates`，都在權限清單內。
- WHMCS API 有 IP 限制，只能在 panel 測：主控台指令 `order pending`、`order review <訂單ID>`（唯讀，不接受、不寄信、不記錄）。
