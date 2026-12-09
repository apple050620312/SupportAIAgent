# WHMCS API 可開啟權限清單

擁有者提供（2026-12-09）：這是 Coffee Host 的 WHMCS API 角色**可以開啟**的動作。清單以外的動作擁有者無法開啟，設計帳務或其他 WHMCS 功能時只能從這份清單挑選；實際要開哪些，仍需擁有者確認並在測試帳戶驗證。

標示「禁用」的動作依安全規則（密碼與登入、列出全部客戶或使用者、活動紀錄、促銷、系統設定、所有 Delete*、網域、Module*、專案管理）**永遠不開、不使用**，即使清單上有。

## Addons

- `UpdateClientAddon`

## Affiliates

- `AffiliateActivate`
- `GetAffiliates`

## Andrezzz - Link Discord

- `GetClientDiscordID`
- `GetClientID`
- `GetDiscordRoles`

## Authentication

- `CreateOAuthCredential`
- `CreateSsoToken`（禁用）
- `DeleteOAuthCredential`（禁用）
- `ListOAuthCredentials`
- `UpdateOAuthCredential`
- `ValidateLogin`（禁用）

## Billing

- `AcceptQuote`
- `AddBillableItem`
- `AddCredit`
- `AddInvoicePayment`
- `AddPayMethod`
- `AddTransaction`
- `ApplyCredit`
- `CapturePayment`
- `CreateInvoice`
- `CreateQuote`
- `DeletePayMethod`（禁用）
- `DeleteQuote`（禁用）
- `GenInvoices`
- `GetCredits`
- `GetInvoice`
- `GetInvoices`
- `GetPayMethods`
- `GetQuotes`
- `Gettransactions`
- `SendQuote`
- `UpdateInvoice`
- `UpdatePayMethod`
- `UpdateQuote`
- `UpdateTransaction`

## Client

- `AddClient`
- `AddContact`
- `CloseClient`
- `DeleteClient`（禁用）
- `DeleteContact`（禁用）
- `GetClientGroups`
- `GetClientPassword`（禁用）
- `GetClients`（禁用）
- `GetClientsAddons`
- `GetClientsDetails`
- `GetClientsDomains`
- `GetClientsProducts`
- `GetContacts`
- `GetEmails`
- `UpdateClient`
- `UpdateContact`

## Domains

- `CreateOrUpdateTLD`（禁用）
- `DomainGetLockingStatus`（禁用）
- `DomainGetNameservers`（禁用）
- `DomainGetWhoisInfo`（禁用）
- `DomainRegister`（禁用）
- `DomainRelease`（禁用）
- `DomainRenew`（禁用）
- `DomainRequestEPP`（禁用）
- `DomainToggleIdProtect`（禁用）
- `DomainTransfer`（禁用）
- `DomainUpdateLockingStatus`（禁用）
- `DomainUpdateNameservers`（禁用）
- `DomainUpdateWhoisInfo`（禁用）
- `DomainWhois`（禁用）
- `GetRegistrars`（禁用）
- `GetTLDPricing`（禁用）
- `UpdateClientDomain`（禁用）

## Module

- `ActivateModule`
- `DeactivateModule`
- `GetModuleConfigurationParameters`
- `GetModuleQueue`

## Orders

- `AcceptOrder`
- `AddOrder`
- `CancelOrder`
- `DeleteOrder`（禁用）
- `FraudOrder`
- `GetOrders`
- `GetOrderStatuses`
- `GetPromotions`（禁用）
- `OrderFraudCheck`
- `PendingOrder`

## Products

- `AddProduct`
- `GetProducts`
- `UpdateClientProduct`

## Project Management

- `AddProjectMessage`（禁用）
- `AddProjectTask`（禁用）
- `CreateProject`（禁用）
- `DeleteProjectTask`（禁用）
- `EndTaskTimer`（禁用）
- `GetProject`（禁用）
- `GetProjects`（禁用）
- `StartTaskTimer`（禁用）
- `UpdateProject`（禁用）
- `UpdateProjectTask`（禁用）

## Servers

- `GetHealthStatus`
- `GetServers`

## Service

- `ModuleChangePackage`（禁用）
- `ModuleChangePw`（禁用）
- `ModuleCreate`（禁用）
- `ModuleCustom`（禁用）
- `ModuleFunctions`（禁用）
- `ModuleSuspend`（禁用）
- `ModuleTerminate`（禁用）
- `ModuleUnsuspend`（禁用）
- `UpgradeProduct`

## Support

- `AddAnnouncement`
- `AddCancelRequest`
- `AddClientNote`
- `DeleteAnnouncement`（禁用）
- `GetAnnouncements`
- `GetCancelledPackages`
- `GetSupportDepartments`
- `GetSupportStatuses`
- `UpdateAnnouncement`

## System

- `AddBannedIp`
- `DecryptPassword`（禁用）
- `EncryptPassword`（禁用）
- `GetActivityLog`（禁用）
- `GetAdminDetails`
- `GetAdminUsers`（禁用）
- `GetAutomationLog`
- `GetConfigurationValue`（禁用）
- `GetCurrencies`
- `GetEmailTemplates`
- `GetPaymentMethods`
- `GetStaffOnline`
- `GetStats`
- `GetToDoItems`
- `GetToDoItemStatuses`
- `LogActivity`
- `SendAdminEmail`
- `SendEmail`
- `TriggerNotificationEvent`
- `UpdateAdminNotes`
- `UpdateModuleConfiguration`（禁用）
- `UpdateToDoItem`
- `WhmcsDetails`

## Tickets

- `AddTicketNote`
- `AddTicketReply`
- `BlockTicketSender`
- `DeleteTicket`（禁用）
- `DeleteTicketNote`（禁用）
- `DeleteTicketReply`（禁用）
- `GetTicket`
- `GetTicketAttachment`
- `GetTicketCounts`
- `GetTicketNotes`
- `GetTicketPredefinedCats`
- `GetTicketPredefinedReplies`
- `GetTickets`
- `MergeTicket`
- `OpenTicket`
- `UpdateTicket`
- `UpdateTicketReply`

## Users

- `AddUser`
- `CreateClientInvite`
- `DeleteUserClient`（禁用）
- `GetPermissionsList`
- `GetUserPermissions`
- `GetUsers`（禁用）
- `ResetPassword`
- `UpdateUser`
- `UpdateUserPermissions`
