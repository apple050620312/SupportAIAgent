# 唯讀客服原型測試

這份指南的目標環境為 WHMCS 9.0.9 與 Pterodactyl 1.15.1。

先以合成資料驗證唯讀流程，再由操作者核對實際供應商契約和 Discord 權限。

## 先看離線展示

```powershell
corepack pnpm demo:mock
corepack pnpm eval:mock
```

展示透過工具封裝與 Support Core 路由查詢合成的客戶、服務及伺服器，並測試人工接手後阻止投遞。所有供應商及 Discord 事件都以離線模擬提供。

Evals 是程式流程與安全規則的回歸測試，不是 LLM 任務成功率、延遲或成本的實驗結果。正式的 Harness 比較仍需實際模型與客服單測試環境。

## 第一關 GetClientID

先完成 [GetClientID 操作指南](testing-get-client-id.md)。只回傳工具產生的遮蔽表格，不要提供 `.env`、客戶識別碼或原始回應。

要人工核對 linked 案例確實指向預期測試客戶。若 no-match 與驗證失敗無法區分，維持未知，不把它們都判定為未綁定。單一 clientid 也不能證明綁定唯一。

這一關尚未完成，不要直接跳到正式客服部署。

## 第二關 唯讀 provider 流程

只有在你已審查 GetClientID 的結果，且明確批准下一階段測試後，才準備 `.env.support-probe`。它是 Git 忽略的本機檔案，可從 `.env.support-probe.example` 複製。若已有檔案，先確認內容，不要覆蓋。

| 變數 | 內容 |
| --- | --- |
| `SUPPORT_PROBE_ACK` | 授權測試後填入 `I_HAVE_AUTHORIZATION` |
| `GETCLIENTID_REVIEW_ACK` | 審查後填入 `I_HAVE_REVIEWED_IDENTITY_CONTRACT` |
| `PTERODACTYL_EXTERNAL_ID_ACK` | 確認部署用 WHMCS service ID 作 external ID 後填入 `WHMCS_SERVICE_ID` |
| `WHMCS_BASE_URL` | HTTPS WHMCS 安裝根網址 |
| `WHMCS_API_IDENTIFIER` / `WHMCS_API_SECRET` | 有必要唯讀權限的測試憑證 |
| `PTERODACTYL_BASE_URL` | HTTPS panel 安裝根網址，不加 `/api` |
| `PTERODACTYL_APPLICATION_API_KEY` | 允許讀取指定 server 的 Application key |
| `PTERODACTYL_CLIENT_API_KEY` | 允許讀取測試 server resources 的 Client key |
| `TEST_LINKED_DISCORD_ID` | 已知已綁定的測試 Discord ID |
| `TEST_OWNED_SERVICE_ID` | 該客戶確實擁有的活躍 Pterodactyl WHMCS service ID |

可選填 `TEST_OTHER_CUSTOMER_SERVICE_ID`，只使用你已知道且允許測試的其他客戶服務 fixture。不隨機產生編號，不查找客戶，不枚舉服務 ID。

確認忽略規則，再由你手動執行

```powershell
git check-ignore .env.support-probe characterization-results/read-only-support.txt
corepack pnpm probe:read-only
```

這個命令會真的連線。它只會用固定的 `GetClientID`、`GetClientsDetails`、`GetClientsProducts`，以及 Pterodactyl external lookup 和 resources GET。它不使用 WHMCS Tickets、不讀檔、不用 WebSocket、不改設定，也不啟動或停止伺服器。

每個客戶操作都重新確認身分，產品查詢只限定同一客戶。服務清單按頁讀取，最多 1000 筆，查詢次數取決於該客戶的服務頁數，不固定為六次。未知結果立即停止，沒有自動重試。

輸出只有階段、成功或失敗、固定錯誤碼、受控的伺服器狀態與是否取得 resources。不包含識別碼、名稱、憑證或原始 provider 資料。失敗會退出並回報非零 exit code，不宣稱未綁定或已修復。

請回傳遮蔽表格，並在本機確認實際測試客戶、服務與 panel server 確實是同一條關係。即使探測成功，也不能據此認定所有資料都唯一或權限都正確。

## 第三關 Discord 草稿流程

在隔離測試伺服器或獲授權的試行範圍驗證 Discord 觀察器。模型由 Vercel AI SDK 執行，只取得四項 T0 工具。客服人員於私人討論串審閱草稿。 [Discord 草稿試行](testing-ticket-shadow.md)

`packages/ticket-bridge` 處理客服單脈絡、人工接手及生命週期。客服單的建立者、伺服器及頻道來自已驗證的 Discord 事件與客服單資料。觀察器會在生成與發佈前核對是否仍具資格。用於客戶投遞的介接器須以 `TicketStore.compareAndSet`、`TicketMessenger.sendIfCurrent` 等介面在狀態變更與發送之間進行序列化核對。

憑證由 `TicketContextTokens` 簽發。正式簽章金鑰至少 32 個隨機位元組，保留在可信任 bot 與 Core。憑證透過受保護的程式傳輸層送往 Core，請勿將金鑰或憑證放進提示詞、工具參數、URL 或日誌。

`packages/support-tools` 提供離線測試用的 `createHostingTools`，透過模擬資料驗證服務、知識庫、受限重啟與人工接手。Core 一律重新核對資源歸屬、操作狀態與權限。原版 bot 的共享資料模型方案仍可隔離測試。 [原版 bot 隔離測試](testing-ticket-baseline.md) · [客服單調查](integrations/ticket-bot.md)

可用相同合成案例比較草稿內容、交班品質、脈絡隔離、延遲與成本。流程回歸測試與模型品質實驗分別記錄。 [評估案例](harness-evaluation.md)

## 測試通過的條件

1. GetClientID 的 linked 與失敗行為有真實且經人工核對的證據，未知的 no-match 不被當成未綁定
2. 客戶存在與狀態政策、服務分頁、欄位形狀、external ID 對應和 key 權限在實際版本成立
3. A 客戶無法選到 B 客戶服務，provider 失敗時不繼續查伺服器
4. 人工接手、關閉及 context 過期立即阻止後續客戶操作，生成中的回覆也無法送出
5. 交班投遞失敗可安全重試，沒有跨客服單傳送、重複通知或模型指定 mentions
6. 觀察器開單驗證、草稿審閱權限及重新啟動後的行為有隔離環境測試紀錄

這些結果審查後才決定 ADR 0003 與正式啟用。Order Agent、退款、終止、console、檔案及 startup 寫入仍不屬於目前範圍；重啟是唯一已加入的低風險受限操作，仍需真實權限與結果驗證。
