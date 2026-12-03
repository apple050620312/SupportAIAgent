# Vercel AI SDK 客服代理

`createVercelTicketRunner` 使用 Vercel AI SDK 7 的 `ToolLoopAgent`，供 Discord 客服單觀察器、離線展示及評測使用。模型只呼叫下列 T0 工具，身分、服務歸屬、操作權限與工具稽核由 Support Core 負責。 [Discord 草稿試行](../../docs/testing-ticket-shadow.md) · [授權與安全邊界](../../docs/security-boundaries.md)

| 工具 | 範圍 |
| --- | --- |
| `search_support_knowledge` | 經審閱的共用知識庫片段，標示為參考資料。 |
| `get_my_server_status` | 可信任客服單指定的自有伺服器。 |
| `get_server_logs` | 已遮蔽且有大小上限的自有伺服器日誌，內容視為未信任資料。 |
| `get_invoice` | 可信任客服單所對應的自有帳單。 |

狀態、日誌及帳單工具只接受空物件 `{}`。資源由可信任呼叫端指定，Core 每次重新核對。Discord 試行可查共用知識與伺服器狀態，日誌及帳單介面使用合成資料測試。草稿模式標示需要人工協助，由客服人員自行回覆。離線測試也涵蓋應用程式呼叫 Core 的 `handoff_to_staff` 路由。

## 執行展示

```sh
pnpm demo:vercel
```

預設以 `MockLanguageModelV4`、合成供應商資料和 Fastify injection 執行。對話存於 Git 忽略的 `.agent-history/`。需要測試真實模型時，先在執行環境配置對應金鑰，再執行下方指令。帳戶查詢與 Discord 的展示資料仍使用模擬。

```sh
AGENT_LIVE_MODEL=1 pnpm demo:vercel
```

`MODEL_PROVIDER` 預設為 `sub2api`，使用 `SUB2API_API_KEY`。使用官方 Responses API 時，設為 `openai` 並提供 `OPENAI_API_KEY`。`MODEL_ID` 預設為 `gpt-6-luna`。Luna 使用 Fast tier 與 `max` 推理強度，若供應商明確拒絕該強度，才依序嘗試支援的較低值。官方聊天 API 路徑以建構測試驗證。

## 代理執行與證據檢查

- 使用 `ai` 7.0.172 與 `@ai-sdk/openai` 4.0.110。temperature 為 0.2，最多 10 步，工具循序執行，模型請求的 SDK 重試次數設為 0。每輪最多 60 秒，Core 請求最多 10 秒。
- 驗證呼叫端、客服單與頻道。每次 Core 請求前及查詢結果釋出前，重新檢查當前資格。
- 使用可信任的伺服器、頻道及使用者 ID 產生 SHA-256 對話檔名。只保留客戶與助理的最終文字，最多 40 則，每則最多 6,000 字元。已知金鑰及客服單憑證會遮蔽，檔案與目錄分別要求 `0600` 和 `0700` 權限。
- 對話以原子替換寫入，競爭時以跨程序鎖拒絕並行寫入。若有未釋放的鎖檔，由操作者先確認沒有執行中的對話再移除。此儲存方式適用於單台主機。
- 每輪重新搜尋知識庫。離線詞彙檢查接受查詢重疊率至少 0.20 的段落，或重疊率至少 0.10 的最佳段落。中英文分別使用中文字詞及英文詞彙。啟用語意檢查時改用相關度門檻。
- 草稿引用已採用的段落，最終引用採 `[來源:起始行-結束行]`。獨立的 `gpt-6.1-sol` 審閱器在同一輪期限內核對重要陳述、必要步驟與限制，證據來自引用段落及已驗證帳戶查詢。證據不足、工具輸入不合法、審閱失敗或步數用盡時請客服人員協助。

模型產生的回覆遵循客戶語言，程式固定的草稿補充與人工協助訊息使用繁體中文。測試涵蓋擁有者與跨客戶拒絕、引用及人工接手。 [Vercel 代理回歸測試](../../scripts/test/vercel-agent.test.ts)

## 語意搜尋

聊天模型與嵌入向量可分開設定。語意搜尋設定 `EMBEDDING_PROVIDER=openai` 與 `EMBEDDING_MODEL=text-embedding-3-small`，使用環境中的官方 OpenAI 金鑰，請求 `https://api.openai.com/v1/embeddings`。離線模擬使用詞彙搜尋。已啟用語意檢查時，語意請求失敗會停止該次語意採用。

更新 `knowledge/` 後，可重新建置包含內容指紋的 Git 忽略索引。

```sh
pnpm build
EMBEDDING_PROVIDER=openai EMBEDDING_MODEL=text-embedding-3-small node --import tsx scripts/build-kb-index.ts
```

索引預設為 `.kb-index/passages.json`，可用 `KB_INDEX_PATH` 指定。建置時每批最多 32 個段落，段落包含標題和最多 800 字元摘要。語意搜尋以原始客戶訊息前 300 字元選出八個候選段落，採用門檻為與完整原始問題的餘弦相似度 0.40。載入時核對語料指紋、模型與向量有效性。 [OpenAI 嵌入向量指南](https://developers.openai.com/api/docs/guides/embeddings) · [知識庫指南](../../docs/support-knowledge.md)

## 評測

`GOLDEN_LIVE_MODEL=1 pnpm eval:golden --limit 10` 使用設定的真實模型、經審閱的 Markdown 及合成 Core 資料。測試資料隔離、評分、各類別覆蓋與已知限制見歷次實驗紀錄。 [客服案例評測](../../docs/evals/golden-set-step3.md)
