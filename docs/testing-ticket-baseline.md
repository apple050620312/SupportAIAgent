# 原版客服單 bot 隔離測試

`pnpm start:ticket-support` 是 `ticket-main.zip` 原版 bot 的手動測試入口。它沿用同一個 Discord client 與 Mongoose 模型，透過 Vercel AI SDK 和 Support Core 產生私人審閱草稿。現行試行使用管理 bot 的獨立觀察器。 [Discord 草稿試行](testing-ticket-shadow.md)

## 準備環境

先核對 GetClientID 的辨識結果及 Pterodactyl external ID 對應。使用已獲授權的隔離 Discord 伺服器、bot 及客服單。把 ZIP 解壓至專案外的測試目錄，依原本方式安裝相依套件並檢查測試憑證。此入口在一個程序內共用模型，測試時須確認沒有其他程序或外部寫入者同時更動測試客服單。 [GetClientID 指南](testing-get-client-id.md) · [唯讀測試指南](testing-read-only-support.md) · [原版 bot 接入調查](integrations/ticket-bot.md)

從 `.env.ticket-support.example` 建立 Git 忽略的 `.env.ticket-support`。共用的供應商、模型與知識庫設定見試行指南。隔離測試可額外設定以下項目。 [觀察器設定](testing-ticket-shadow.md#觀察器設定)

| 變數 | 用途 |
| --- | --- |
| `TICKET_BOT_ROOT` | 解壓後含 `package.json` 的原版 bot 絕對路徑。 |
| `TICKET_BASELINE_REVIEW_ACK` | 核對原版 bot 設定後填入 `I_HAVE_REVIEWED_BASELINE_CONFIGURATION`。 |
| `TICKET_SUPPORT_ACK` | 取得測試授權後填入 `I_HAVE_AUTHORIZATION`。 |
| `GETCLIENTID_REVIEW_ACK` | 核對身分契約後填入 `I_HAVE_REVIEWED_IDENTITY_CONTRACT`。 |
| `PTERODACTYL_EXTERNAL_ID_ACK` | 確認對應後填入 `WHMCS_SERVICE_ID`。 |
| `TEST_TICKET_GUILD_ID` | 隔離測試伺服器。 |
| `SHADOW_AUTO_ADMIT`、`SHADOW_TICKET_CHANNEL_IDS` | 測試指定客服單時，關閉自動納入並填寫以逗號分隔的頻道 ID。 |
| `SHADOW_AUTO_ADMIT_CATEGORY_IDS` | 選填。可用分類限制自動納入範圍。 |
| `TICKET_STAFF_USER_IDS`、`TICKET_STAFF_ROLE_IDS` | 至少填一項，以逗號分隔客服人員或身分組 ID。 |
| `TICKET_AUDIT_CHANNEL_ID`、`TICKET_AUDIT_REVIEW_ACK` | 選填。指定獨立客服人員頻道時，須填入 `I_HAVE_REVIEWED_STAFF_ONLY_CHANNEL`。 |
| `TICKET_CONTEXT_KEY` | 至少 32 位元組的隨機簽章金鑰，留在可信任程序內。 |
| `SUPPORT_CORE_PORT` | 本機 Core 連接埠，預設為 `3001`。 |

啟動器先核對設定和已審閱的知識庫，再包覆共用模型的資料異動，最後才載入原版 `src/index.js`。若設定營運稽核，啟動時會檢查頻道屬於同一伺服器，且僅對指定客服成員及 bot 開放。稽核只保存固定操作、結果與關聯 ID。

## 手動啟動與驗收

以下指令會在已授權的測試環境啟動原版 bot 並進行實際查詢。

```sh
git check-ignore .env.ticket-support
pnpm start:ticket-support
```

1. 由指定客服單的客戶發送訊息。核對讀到的服務確實屬於該客戶，並確認草稿只出現在私人審閱討論串。
2. 發送兩輪訊息並檢查對話脈絡只屬於該客服單。以其他頻道、訪客和 bot 訊息核對拒絕行為。
3. 使用原版的關閉、刪除、重開與成員異動路徑，確認資料異動撤銷當前的 AI 納入資格。核對憑證過期或撤銷發佈資格後不會送出草稿。
4. 重新啟動隔離環境後，核對候選客服單重新驗證且舊草稿指令無法使用。對發送結果不明的情況，以 Discord 內可見紀錄人工核對。
5. 客服人員在私人討論串審閱後自行回覆客戶。測試同一客服單時，先移除 PteroAI 的自動回覆入口。
