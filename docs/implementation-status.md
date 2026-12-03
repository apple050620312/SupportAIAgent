# 實作狀態與人工驗證

SupportAIAgent 採用 Vercel AI SDK，透過 Support Core 檢查客服單脈絡、資源歸屬與操作權限。Discord 試行在私人討論串提供草稿，由客服人員審閱與回覆。 [Discord 草稿試行](testing-ticket-shadow.md)

目標環境為 WHMCS 9.0.9 與 Pterodactyl 1.15.1。評估原版 CoffeeBot 和 PteroAI 時，使用外部 ZIP 內可讀的程式碼及離線模擬。

| 項目 | 已實作 | 需人工驗證 |
| --- | --- | --- |
| Discord → WHMCS | `GetClientID` 暫定介接器、snowflake 檢查、遮蔽輸出的測試工具 | 真實綁定、未綁定、認證失敗與歧義回應，及對應唯一性 |
| 客戶狀態與服務 | `GetClientsDetails` 的 ID 與 `Active` 核對，限定客戶的服務分頁與歸屬檢查 | WHMCS 9.0.9 回應格式、空清單、分頁、服務標示及金鑰權限 |
| Pterodactyl | 依 external ID 對應服務，以完整 UUID 查詢最小化的狀態及資源資料 | 部署端的 service ID 對應與 Application／Client 金鑰權限 |
| Support Core | `/v1/me` 路由、可信任客服單憑證、使用者與資源範圍、工具權限矩陣及稽核 | 實際客服單狀態、操作政策與存取權限 |
| Vercel AI SDK 代理 | 四項 T0 唯讀工具、分隔的對話紀錄、引用與草稿驗證 | 模型草稿品質、延遲及成本，日誌與帳單資料來源 |
| Discord 觀察器 | 開單驗證、允許清單、啟動掃描、私人討論串及草稿審閱指令 | 實際 Discord 事件順序、客服分類、客服身分組與頻道的有效權限 |
| 知識庫 | Markdown 與選用語意索引、版本化文章參考值、已核准文件發佈 | 文件內容審閱、相關性及逐篇客服指引用途 |
| 操作原型 | 服務歸屬檢查、頻率限制與確認的重啟流程，及具備一次性人工核准的變更原型 | 現場重啟權限、操作結果、正式核准介面與完整流程測試 |
| 營運稽核 | 固定欄位的工具稽核及選填客服人員頻道 | 有效頻道權限、保留政策及營運審查 |

先完成 GetClientID 手動測試，再以已授權的帳戶與服務執行唯讀探測。一般 `dev` 和 `start` 提供健康檢查，離線展示和回歸測試使用合成資料。 [GetClientID 操作](testing-get-client-id.md) · [唯讀測試](testing-read-only-support.md)

正式試行使用管理 bot 的獨立觀察器。原版 ZIP 的隔離啟動器仍可手動驗證共用資料模型和草稿流程。舊 bot 的受控資料異動會撤銷該程序的 AI 納入資格，重啟須重新驗證。持久化訊息收據與跨程序發送仍需單獨驗證。 [客服單調查](integrations/ticket-bot.md) · [原版 bot 隔離測試](testing-ticket-baseline.md)

PteroAI 檔案寫入、啟動設定、電源與重裝能力須經獨立核准與結果驗證。訂單審查、退款與跨客戶操作不屬於現行草稿模式。 [PteroAI 移轉範圍](integrations/pteroai.md) · [操作核准原型](integrations/pteroai-high-risk-capabilities.md)
