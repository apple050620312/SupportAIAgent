# PteroAI 高風險能力與 Support Core 核准原型

Support Core 提供 Pterodactyl 檔案、啟動設定等受限讀取介面，以及檔案寫入、移動、startup variable、Docker image、電源、重裝及暫停相關的操作原型。現行 Vercel AI SDK 草稿模式只使用 T0 唯讀工具。

變更由 `propose_mutation` 建立具體操作提案。Core 重新解析可信任的 Discord 使用者、WHMCS 客戶、託管服務與 Pterodactyl 伺服器，將操作綁定客服單範圍、版本、摘要、短期期限及一次性核准。受信任的客服人員透過獨立介面核准後，才能呼叫 `execute_approved_mutation`。

核准過期或已使用、客服單接手、版本或資源歸屬變更、供應商回應不明或結果驗證失敗，都會拒絕或停止執行。Core 從可信任的程式介面取得客戶 ID、伺服器 UUID 與憑證。

核准原型存於單一程序的記憶體，重啟即失效。正式多程序部署仍需要可原子消耗的持久化核准與收據，以及受信任的人工核准介面。 [操作核准設計](../decisions/0006-approved-provider-mutations-and-learning-loop.md)
