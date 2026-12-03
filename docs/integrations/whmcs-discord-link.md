# WHMCS Discord 綁定介接

本次調查查看 `AndrezzzLinkDiscord` 1.7 及 Ticket Bot、PteroAI 封存程式。addon 的 `AndrezzzLinkDiscord.php`、`functions.php`、`hooks.php`、`public.php` 與 `hooks/` 事件處理器均以 ionCube 編碼。可讀範圍包含 `whmcs.json`、Smarty 範本、第三方程式庫與原版 ZIP 的說明。下列契約以可讀資料、供應商說明及合成測試為依據，實際回應仍須人工驗證。

## 可核對的 addon 行為

- `whmcs.json` 稱此套件可綁定 WHMCS 客戶與 Discord，列出用 Discord ID 查詢、編輯、解除綁定與 Backend API。
- `templates/admin-clientsummary.tpl` 接收目前客戶的單一 `discordID` 及 `discordInfo`，顯示身分與編輯、解除綁定操作。
- `templates/linked.tpl` 顯示單一 Discord 身分的 `id`、使用者名稱、discriminator 及頭像，並可顯示通知偏好設定。
- `templates/base.tpl` 將 `Edit client` 與 `Unlink client` 送至 `addonmodules.php?module=AndrezzzLinkDiscord&ajax=1&action=...`。編輯送出 `clientID` 及 `discordID`，解綁送出 `clientID`。Discord ID 在表單中是十進位文字。
- `templates/admin.tpl` 提供 `Relink All Clients`。伺服器端可能包含身分組同步，確切操作需另行查證。

因主要 PHP 程式經編碼，OAuth、綁定回呼、資料庫讀寫、狀態與錯誤處理、Discord bot 呼叫仍無可讀證據。

## 既有呼叫契約

Ticket Bot 與 PteroAI 透過 HTTPS 呼叫 WHMCS 的 `/includes/api.php`，提供 `action=GetClientID`、`discordid`、`identifier`、`secret` 及 `responsetype=json`。兩者都讀取回傳的 `clientid`，Ticket Bot 的兩個入口另檢查 `result === "success"`。原廠 ZIP 的 `WHMCS EXTRA/includes/api/` 提供 `getclientid.php` 與 `getclientdiscordid.php`，根目錄說明記載兩種查詢方向。伺服器端實作仍以 ionCube 編碼。

```text
已驗證的 Discord 使用者 ID
  → POST /includes/api.php action=GetClientID, discordid=<ID>
  → JSON { result, clientid, ... }
  → 以回傳的 clientid 呼叫標準 WHMCS API
```

### Ticket Bot

- `src/api.js` 的 `get(action, params)` 使用 Axios POST 和空 body，將 action、憑證與參數放在 URL query。部分憑證來自封存程式的 `src/config.js`。
- `src/buttons/ticket/cat/service.js` 的 `menu` 先解析 `interaction.user.id`，再用 `res.data.clientid` 查 `GetClientsProducts`。
- `src/buttons/ticket/cat/billing/index.js` 的 `run` 檢查 `result` 為 `success`。`menu` 重新解析身分，再查產品或帳單。`billing/inquiry.js` 及 `pay.js` 也先解析身分再查 `GetInvoices`。
- `src/buttons/ticket/open/general.js` 的 `run` 於成功時查 `GetClientsDetails`，將客戶姓名及管理連結送到客服人員頻道。
- 帳務入口把非成功結果視為未綁定，一般開單略過客戶詳細資料。部分流程直接讀取 `clientid` 後繼續查詢。`src/events/interactions.js` 記錄處理器錯誤，未提供可區分的身分失敗分類。

### PteroAI

- `core/classes.py` 的 `Request.whmcs_request(data)` 從環境取得憑證，以 form POST 送往上述端點。它解析 JSON 並把 `result == "error"` 轉為空物件，未先檢查 HTTP 狀態。
- `cmds/cmd.py` 的 `Cmd.ai` 使用選填的 `uid` 或 `ctx.author.id`，查到 `clientid` 後列出有效的 Pterodactyl 服務。缺少值時回應原文 `Client not found.`。該 owner-only 函式在首行直接 `return`，封存版的查詢路徑停用。
- 同樣的空結果也可能來自認證或授權錯誤。網路、非 JSON 及 HTTP 失敗未實作明確分類。若恢復該入口，選填 `uid` 會使操作者能查詢任意 Discord 使用者。

上述呼叫處可用來核對 action、請求欄位與成功格式。Support Core 採用專用介接器重新處理憑證、資料最小化及錯誤分類。封存程式沒有足以確認部署版本或先後順序的版本資訊。

## GetClientID 暫定唯讀介接器

<a id="provisional-read-only-adapter"></a>

`packages/whmcs/src/customer-identity-resolver.ts` 的 `WhmcsCustomerIdentityResolver` 實作 `CustomerIdentityResolver` port。呼叫端從可信任 Discord 事件建立 `ActorContext`，供 `resolveActor(actorContext)` 使用 `actorContext.actor.discordUserId`。執行時由可信任程式提供 `WhmcsAdapterConfig` 所需的 `baseUrl`、`apiIdentifier` 與 `apiSecret`。測試可以注入 fetch。

- 保留 WHMCS 安裝子目錄，接上 `/includes/api.php`。要求 HTTPS，拒絕 URL 帳密、query、fragment 或把 PHP 端點直接用作安裝根址。
- 憑證放在 POST body，停用轉址及重試。請求與回應讀取受十秒逾時和 64 KiB 上限約束。
- 要求成功的 HTTP 狀態、`application/json`、有效 UTF-8 JSON，並僅接受 `result` 為 `success` 且含 `clientid` 的物件。未知欄位會拒絕。
- `clientid` 接受正的 JavaScript 安全整數或對應十進位字串，拒絕零、前置零、正負號、空白、小數及超範圍值。這是本機原型驗證規則。
- 只回傳 `{ customerRef: "whmcs:<client ID>" }` 供 Core 使用。綁定缺失、認證、上游及未知形狀目前都回傳已遮蔽的 `WhmcsIdentityResolutionError`，由 Core 對應 `UPSTREAM_UNAVAILABLE`。待驗證未綁定回應後再加入可靠的 `IDENTITY_NOT_LINKED` 對應。
- `VerifiedWhmcsCustomerResolver` 另以 `GetClientsDetails` 核對客戶存在及 `Active` 狀態。`GetClientID` 回傳單一 ID 仍需獨立驗證綁定唯一性。

Discord snowflake 由 `packages/contracts/src/discord.ts` 驗證，保留 17 至 20 位的十進位字串，只用 `BigInt` 核對 unsigned 64-bit 範圍。合成測試涵蓋請求格式、回應驗證、逾時、資料遮蔽，以及身分失敗時立即停止服務存取。 [供應商合約](read-only-providers.md) · [可信任客服單脈絡](../decisions/0004-trusted-ticket-context.md)

## 手動回應驗證

`scripts/characterize-get-client-id.ts` 在獲授權的測試環境循序發送 `application/x-www-form-urlencoded` POST，不重試。驗證案例包含已綁定、未綁定、格式錯誤、空值、無效認證及缺少認證。有既有測試資料時可選用關閉及停用帳戶案例。無效認證只在記憶體導出測試值，缺少認證案例省略兩個憑證欄位。遠端使用 HTTPS，HTTP 只允許 localhost。 [GetClientID 手動測試](../testing-get-client-id.md)

從 `.env.characterization.example` 建立 Git 忽略的 `.env.characterization`，填寫安裝網址、憑證、兩個不同的測試 Discord ID 與 `CHARACTERIZATION_ACK=I_HAVE_AUTHORIZATION`。必要設定有缺漏時，在 fetch 前退出。

```sh
corepack pnpm build
corepack pnpm characterize:get-client-id
```

輸出表格只記錄案例、HTTP 狀態、遮蔽後的 media type、JSON 解析、欄位存在與型別、經遮蔽的 `result`、對 `clientid` 的格式驗證及分類。未知欄位名稱以 `<redacted-field>` 表示。只保存經檢視的遮蔽結果，`characterization-results/` 已由 Git 忽略。正式未綁定、認證失敗和歧義回應須獨立確認後，才決定 ADR 0003。

## 儲存、唯一性與生命週期

可讀資料無法確認 Discord ID 存於客戶自訂欄位、addon 資料表、其他 metadata 或外部服務。資料表名稱、欄位型別、索引、外鍵、唯一性約束、通知偏好儲存及安裝、升級與解除安裝行為均待查證。

供應商 1.4 更新說明稱同 Discord ID 對應多客戶時會移除舊項目。1.5 說明稱僅 owner 可綁定。上述陳述無法由編碼程式驗證。仍待確認 Discord 與 WHMCS 兩方向基數、重複及歧義處理、owner 或 team member 等關係。介接器若遇歧義須拒絕操作。

管理頁面可要求編輯及解綁。元資料描述依有效服務新增或移除 Discord 身分組。是否實際替換或新增對應、刪除或標記資料列，以及失效資料、Discord 身分組或快取的清理方式仍未知。也須核對客戶刪除、合併、停用及關閉後的行為。

## 認證與安全

既有呼叫端均以 WHMCS API `identifier` 和 `secret` 驗證。Ticket Bot 將其放入 URL query，可能經由代理、存取或 Axios 錯誤日誌洩露。封存程式內的歷史憑證由操作者另行輪替。PteroAI 在 POST body 傳送憑證。WHMCS 管理頁面的 AJAX 由 `WHMCS.http.jqClient` 呼叫，伺服器端的 session、管理授權、CSRF、SQL 參數化及輸入驗證仍需查證。

管理 AJAX 接受呼叫者提供的 `clientID`，用於管理員編輯。Vercel AI SDK 代理透過 Support Core 使用最小欄位，Discord 身分僅取自可信任呼叫脈絡。所有帳戶與服務操作由 Core 驗證，管理介面和任意 SQL 均維持在自己的授權邊界內。錯誤與日誌應遮蔽上游內容、識別值和憑證。

## 介接選項

1. **既有 `GetClientID`**。優先確認這個窄介面在部署端的版本、呼叫權限、回應契約、歧義及限速。資料存取由 WHMCS 處理。
2. **addon 內的小型驗證介面**。既有 API 不適用時，需先確認擴充與升級責任。在不更動原廠保護檔案的前提下，只接受格式正確的 Discord ID，拒絕歧義並核對客戶，回傳必要的 `{ whmcsClientId, status }`。
3. **WHMCS 自訂 API action**。透過受支援的 addon 服務或有文件的 schema 進行相同查詢。限制伺服器間驗證與最小權限。
4. **直接讀取 addon 儲存**。此做法依賴私有 schema、資料庫憑證與網路存取，並可能繞過 addon 生命週期。初期使用 `CustomerIdentityResolver.resolveActor(actorContext)` 隔離資料存取。

## 待核對項目

1. 取得 `GetClientID` 支援版本、有效呼叫者、限速、成功、未綁定及認證失敗的官方說明或授權測試結果。
2. 確認部署的自訂 action 與供應商版本一致，並取得新增、編輯、查詢、解綁與客戶驗證的可讀原始碼或維護文件。
3. 視需要取得去識別化的 schema 定義，例如有索引與唯一性限制的 `SHOW CREATE TABLE`。查核重複、解綁、重新綁定、過期連結與客戶狀態。
4. 核對多 Discord 身分、owner、團隊成員、聯絡人或子帳戶是否受支援。
5. 在隔離環境審閱已遮蔽的測試結果。確立身分契約後更新介接器的最小回應和錯誤對應，加入已知各回應類型的契約測試。將上游、認證、解析及資料歧義留在安全錯誤範圍內。
