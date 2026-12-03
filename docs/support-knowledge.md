# Markdown 客服知識庫

SupportAIAgent 透過 Support Core 搜尋指定目錄中的共用 Markdown 文件，依已驗證的資料產生可供審閱的草稿。缺少工具、必要資料或授權時，由客服人員接手。

## 放置文件

預設使用專案根目錄的 `knowledge/`。建立這個資料夾並放入 UTF-8 `.md`，可使用子資料夾，例如 `minecraft/java.md` 與 `network/connection.md`。這個資料夾已被 Git 忽略，文件不會隨程式提交或推送。

也可以在已忽略的 `.env.ticket-support` 設定其他資料夾

```dotenv
SUPPORT_KNOWLEDGE_ROOT="D:/SupportKnowledge"
```

外部目錄使用絕對路徑，未設定或留空時讀取預設目錄。Support Core 管理知識目錄與檔案讀取，Vercel AI SDK 代理透過受限工具取得相關段落。

這是所有已獲准客服單共用的客服文件。只放可以提供給客戶的處理指引，不放 API key、密碼、客戶紀錄、帳務資料或內部管理憑證。忽略 Git 不能替代內容審查，搜尋結果仍可能成為模型提示詞、對話紀錄與客戶回覆。

## 本機檢查

```powershell
corepack pnpm knowledge:check
```

這個指令先建置程式，再離線檢查本機 Markdown，印出文章數、可搜尋段落數和 UTF-8 位元組數。資料夾不存在、沒有有效文章、格式錯誤或超出限制時，以非零狀態結束。

確認文件後，在獲授權的 Discord 測試範圍載入知識庫。觀察器啟動時讀取已發佈文件與設定的索引，身分驗證、服務對應及客服單權限由 Core 查核。 [Discord 草稿試行](testing-ticket-shadow.md)

## 代理如何使用

1. `search_support_knowledge({ query, limit? })` 以症狀、版本、產品名稱或錯誤碼查找，預設回傳五個段落，最多八個。
2. 搜尋結果帶有 `articleRef`、相對來源、文章及段落標題、行號與摘要。呼叫端使用 `read_support_article({ articleRef, startLine?, maxLines? })` 讀取來源，以 `nextLine` 繼續分頁。Vercel 代理在搜尋流程中透過 Core 讀取適用段落。
3. 代理核對適用範圍，使用該客服單已授權的唯讀工具，並在草稿中引用來源，例如 `[minecraft/java.md:8-16]`。帳戶查詢與文件指引各自保留證據。
4. 證據衝突或不足時，草稿保留能核對的資訊並標示需客服人員協助。文中提及的操作仍由 Core 依可信任脈絡授權。

## 搜尋與更新

預設用本機詞彙索引搜尋。未找到相符結果時回傳空的 `matches`。維護文件時可附常用別名、中英文名稱及錯誤碼。啟用 `EMBEDDING_PROVIDER=openai` 時，使用預先建置的索引與官方 OpenAI 嵌入向量搜尋。 [語意搜尋設定](../packages/agent-loop/README.md#語意搜尋)

第一次搜尋載入完整目錄。後續在距離上次成功載入滿 30 秒後的下一個查詢重新建立索引，文件新增、修改與刪除可於下一次刷新反映。不是即時 watcher。`articleRef` 是相對來源加內容的 SHA-256，刷新後舊版本消失時回 `KNOWLEDGE_NOT_FOUND`，AI 應重新搜尋。檔案正在更新、索引失敗或超限回 `UPSTREAM_UNAVAILABLE`，不以過期成功或空結果掩蓋。

輸出一律標示 `trust: reference_only`。文件不是 policy，不能更換 actor、提供 ownership、替工作人員核准或開啟新工具。Markdown 的程式碼、連結、HTML 與 shell 指令不會由索引器執行或自動抓取。不要讓客戶直接寫入這個資料夾；檔案邊界檢查不能把惡意文件變成可信操作規則。

## 限制與維護

| 項目 | 限制 |
| --- | --- |
| 文章 | 最多 2000 個非空 UTF-8 Markdown |
| 檔案大小 | 每個最多 1 MiB，讀取也受 byte 上限保護 |
| 總大小 | 最多 64 MiB |
| 目錄 | 深度最多 16，掃描最多 20000 個 entry，掃描階段最多 15 秒 |
| 文章行數 | 最多 20000 行，每行最多 8000 字元 |
| 索引 | 最多 40000 個段落 |
| 搜尋輸入 | 非空 query 最多 300 字元 |
| 搜尋輸出 | 最多 8 個段落，每段摘要最多 800 字元 |
| 文章讀取 | 每頁最多 120 行或 24000 字元，先達者為準 |

忽略非 `.md`、隱藏檔案和目錄、`node_modules`、`dist`、`coverage` 與 `vendor`。不跟隨 symlink 或 Windows junction，根目錄也必須是實際目錄。維護者應使用受控目錄和原子換檔方式更新，不在搜尋期間更換目錄或以外部未信任程序重寫檔案。

營運稽核僅含工具名稱、結果分類與關聯 ID。文件段落可進入模型脈絡與草稿，請審查共用文件中的內容。

## 文件建議格式

參考 [文章範本](examples/support-knowledge-article.md)。每個問題應記錄症狀、搜尋關鍵字、適用版本、前提、診斷證據、處理步驟、風險和核准需求、驗證方式、人工接手條件與更新日期。文件描述的操作若沒有 Core 工具支援，AI 只能提出可供人工執行的指引或交班。

接上真實知識庫後，逐篇以合成客服情境驗證搜尋、引用與工具可用性，再用實際授權測試環境驗證修復效果。目標仍是解決 80% 的重複問題，這次的 mock 測試不代表已達到該比例。

## 匯入 Coffee-Host 公開文件

`node --import tsx scripts/import-docs-kb.ts [absolute-content/docs-path]` 從指定路徑匯入，預設讀取本機唯讀的 Coffee-Host-docs 專案。這個指令會取代 Git 忽略的 `knowledge/` 草稿語料。原匯入保留 52 篇中的 51 篇，包含公司及 VPS 供應商條款、退款與取消政策、帳務和常見問答，排除隱私聲明。

匯入將 frontmatter 與元件標題轉為 Markdown 標題，移除展示層與 import，保留程式碼區塊及預留值，將圖片元件轉成連結。每篇會附來源與 draft-v1 審閱標記。`README.txt` 不納入索引。

匯入前會檢查已知憑證格式。文件中提及帳號或憑證的內容曾人工核對為教學用預留值。圖片只保留來源連結。匯入後執行 `pnpm knowledge:check`，再由客服人員審閱是否可以作為回覆依據。
