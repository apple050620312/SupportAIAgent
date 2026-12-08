import { Type, type Static } from "@sinclair/typebox";

/**
 * 客戶帳戶（WHMCS）的唯讀查詢。客戶一律取自已驗證的身分，查詢內容不能指定客戶；
 * 單筆帳單與升級選項會再核對歸屬。
 */
export const AccountQuerySchema = Type.Union([
  Type.Object({
    topic: Type.Union([Type.Literal("profile"), Type.Literal("services"), Type.Literal("invoices"), Type.Literal("orders"),
      Type.Literal("transactions"), Type.Literal("domains"), Type.Literal("addons"), Type.Literal("credits"), Type.Literal("quotes"),
      Type.Literal("emails"), Type.Literal("catalog"), Type.Literal("payment_methods")])
  }, { additionalProperties: false }),
  Type.Object({ topic: Type.Literal("invoice"), invoiceId: Type.String({ pattern: "^[1-9][0-9]{0,15}$" }) }, { additionalProperties: false }),
  Type.Object({ topic: Type.Literal("upgrade_options"), serviceRef: Type.String({ pattern: "^whmcs-service:[1-9][0-9]{0,15}$" }) },
    { additionalProperties: false })
]);
export type AccountQuery = Static<typeof AccountQuerySchema>;
export const ACCOUNT_TOPICS = ["profile", "services", "invoices", "invoice", "orders", "transactions", "domains", "addons", "credits", "quotes",
  "emails", "catalog", "payment_methods", "upgrade_options"] as const;
