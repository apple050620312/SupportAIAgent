import { Type } from "@sinclair/typebox";
import type { Static } from "@sinclair/typebox";

export const CustomerIdentitySchema = Type.Object(
  {
    customerRef: Type.String({ minLength: 1 }),
    displayName: Type.Optional(Type.String({ minLength: 1 })),
    /** read_only：帳戶不是啟用中（WHMCS Inactive），只能查帳單、訂單與服務狀態，不能查看伺服器內容或做任何操作。 */
    access: Type.Optional(Type.Literal("read_only"))
  },
  { additionalProperties: false }
);

export type CustomerIdentity = Static<typeof CustomerIdentitySchema>;
