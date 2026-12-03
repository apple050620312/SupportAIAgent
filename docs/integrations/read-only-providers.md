# 供應商唯讀契約

## 目標版本

操作者提供的版本為 WHMCS **9.0.9**、Pterodactyl **1.15.1**。以下記錄官方文件、可讀程式碼與離線測試可核對的契約，實際部署回應由操作者驗證。

## WHMCS

原版 Ticket Bot 與 PteroAI 的停用路徑使用已解析的 `clientid` 呼叫 `GetClientsProducts`。可讀呼叫處使用 `products.product`、`id`、`name`、`clientid`、`status` 與 `servername`。PteroAI 篩選 `Pterodactyl` 標示，Ticket Bot 也支援其他後端。

官方 `GetClientsProducts` 文件列出 POST action、`clientid`、`limitstart`、`limitnum`、分頁計數及巢狀產品清單。`GetClientsDetails` 的巢狀 `client` 物件提供 `id` 與 `status`。介接器使用這些既有 action API 欄位。 [GetClientsProducts](https://developers.whmcs.com/api-reference/getclientsproducts/) · [GetClientsDetails](https://developers.whmcs.com/api-reference/getclientsdetails/)

- `VerifiedWhmcsCustomerResolver` 在 `GetClientID` 後呼叫一次 `GetClientsDetails`，要求客戶 ID 一致，依原型政策僅允許 `Active`。介接器不讀取選填統計或保存姓名與電子郵件。狀態政策須經操作者審閱。
- `WhmcsHostingServiceProvider` 固定帶入解析後的 `clientid`。逐頁核對計數、總數及每筆資料的客戶 ID，拒絕重複服務。每頁最多 50 筆，總數上限 1,000 筆。超出或不一致時回報失敗。
- domain 資料包含 `serviceRef`、`customerRef`、`displayName`、對應狀態及選填的 `runtimeProvider: pterodactyl`。原始資料列、密碼、帳務資料、地址和自訂欄位在介接器內捨棄。
- `findByReference` 重新解析呼叫者，只查該呼叫者的清單。若客戶身分在兩次解析之間改變，Core 的歸屬比對會拒絕操作。
- 客戶關閉、停用或不存在回報安全的上游失敗。`GetClientID` 的歧義與未綁定行為仍待驗證。 [WHMCS Discord 綁定契約](whmcs-discord-link.md)

內部參考格式為 `whmcs:<client ID>` 與 `whmcs-service:<service ID>`。模型介面只接觸服務參考值。正整數 ID 使用安全整數的標準字串格式，Discord snowflake 另採 unsigned 64-bit 字串規則。

帳單介接器以已驗證的客戶 ID 呼叫 `GetInvoices`，依帳單日期取最新的未付款帳單，查無未付款帳單時改取最新的帳單。介接器核對清單與 `GetInvoice` 明細的客戶歸屬，只回傳狀態、幣別與以最小貨幣單位表示的帳單總額。正式環境驗證仍待確認 `SupportAIAgent` 角色具有兩項帳單 API 權限。 [GetInvoices](https://developers.whmcs.com/api-reference/getinvoices/) · [GetInvoice](https://developers.whmcs.com/api-reference/getinvoice/)

## Pterodactyl 1.15.1

PteroAI 的 `Cmd.ai` 以所選 WHMCS 產品的 `id` 查詢 `/application/servers/external/<service ID>`，再讀取伺服器識別值。該函式在封存程式中已停用，可供核對對應慣例。

- Application 路由使用 `GET /api/application/servers/external/{external_id}` 按 external ID 查詢，未找到時由 `firstOrFail` 回應。 [路由](https://github.com/pterodactyl/panel/blob/v1.15.1/routes/api-application.php) · [ExternalServerController](https://github.com/pterodactyl/panel/blob/v1.15.1/app/Http/Controllers/Api/Application/Servers/ExternalServerController.php)
- 回應包含 `id`、`external_id`、`uuid`、名稱、狀態、暫停標記及記憶體與磁碟上限。容器環境等敏感欄位保留在介接器內。 [ServerTransformer](https://github.com/pterodactyl/panel/blob/v1.15.1/app/Transformers/Api/Application/ServerTransformer.php)
- Client 路由使用 `GET /api/client/servers/{server}/resources`。介接器使用 Application 查詢回傳的完整 UUID。 [路由](https://github.com/pterodactyl/panel/blob/v1.15.1/routes/api-client.php) · [SubstituteClientBindings](https://github.com/pterodactyl/panel/blob/v1.15.1/app/Http/Middleware/Api/Client/SubstituteClientBindings.php)
- 資源回應包含 `current_state`、`is_suspended` 與 `resources.memory_bytes`、`cpu_absolute`、`disk_bytes`。記憶體和磁碟上限以 1024 進位從 MiB 轉為位元組。 [StatsTransformer](https://github.com/pterodactyl/panel/blob/v1.15.1/app/Transformers/Api/Client/StatsTransformer.php) · [ServerDetailsBlock](https://github.com/pterodactyl/panel/blob/v1.15.1/resources/scripts/components/server/console/ServerDetailsBlock.tsx)
- 伺服器資料模型宣告 external ID 唯一性驗證規則。部署資料庫限制及 WHMCS Discord 綁定唯一性需要各自核對。 [Server model](https://github.com/pterodactyl/panel/blob/v1.15.1/app/Models/Server.php)

`PterodactylGameServerProvider` 需要操作者確認 `externalIdStrategy: whmcs-service-id`。只對已驗證歸屬及有效的服務查詢伺服器，核對回傳的 external ID 和 UUID。Application 與 Client API 憑證分別在 Authorization header 使用。

Application 查詢的 404 表示找不到對應伺服器。401、403、429、5xx 及 Client 資源查詢的 404 都視為上游失敗。暫停、安裝或轉移中的伺服器停止處理，未知執行狀態維持 `unknown`。資源值須為非負且可安全表示。CPU 可超過 100%，零值上限視為不限制。

## 傳輸與現場核對

`packages/provider-http` 是介接器共用的內部模組。要求 HTTPS 安裝根網址、十秒逾時、最多 512 KiB 的串流 JSON，並停用轉址與重試。錯誤僅保留固定分類，Core 透過 domain ports 使用供應商功能。

現場須核對 WHMCS 9.0.9 資料結構、空清單與分頁、後端標記、external ID 對應、Pterodactyl 金鑰的最小權限及狀態政策。Discord 觀察器的 Panel 傳輸只允許 GET。 [唯讀測試指南](../testing-read-only-support.md)
