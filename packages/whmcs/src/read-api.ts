import { httpsInstallationBase, ProviderReadError, readJson, record } from "@support-ai-agent/provider-http";
import type { WhmcsAdapterConfig } from "./types.js";

type InvoiceReadAction = "GetInvoices" | "GetInvoice";

export class WhmcsInvoicePermissionError extends Error {
  constructor(readonly action: InvoiceReadAction) {
    super(`WHMCS 拒絕 ${action} 帳單查詢操作`);
    this.name = "WhmcsInvoicePermissionError";
  }
}

/** 客服用到的其他 WHMCS API 動作（一般讀取查詢與審核訂單）。 */
export const WHMCS_ACCOUNT_ACTIONS = ["GetOrders", "GetTransactions", "GetClientsDomains", "GetClientsAddons", "GetCredits", "GetQuotes",
  "GetEmails", "GetProducts", "GetPaymentMethods", "GetAnnouncements", "GetContacts", "GetCancelledPackages", "AcceptOrder",
  "GetEmailTemplates", "SendEmail"] as const;
export type WhmcsAccountAction = typeof WHMCS_ACCOUNT_ACTIONS[number];

/** WHMCS API 角色沒有開放這個動作。 */
export class WhmcsPermissionError extends Error {
  constructor(readonly action: string) {
    super(`WHMCS 未開放 ${action} 權限`);
    this.name = "WhmcsPermissionError";
  }
}

const invoiceErrors = {
  reference: "WHMCS 帳單查詢需要有效的客服單選擇條件",
  ownership: "WHMCS 回傳的帳單不屬於已驗證的客戶",
  response: "WHMCS 帳單回應格式無效或含有不支援的欄位值",
  unavailable: "目前無法使用 WHMCS 帳單查詢"
} as const;

export class WhmcsInvoiceReadError extends Error {
  constructor(reason: keyof typeof invoiceErrors) {
    super(invoiceErrors[reason]);
    this.name = "WhmcsInvoiceReadError";
  }
}

/** Internal fixed read actions, not an agent-facing generic WHMCS client. */
export class WhmcsReadApi {
  #endpoint: URL;
  #identifier: string;
  #secret: string;
  #fetch: typeof fetch;

  constructor(config: WhmcsAdapterConfig, fetchImpl: typeof fetch) {
    this.#endpoint = new URL("includes/api.php", httpsInstallationBase(config.baseUrl));
    if (!config.apiIdentifier.trim() || !config.apiSecret.trim()) throw new ProviderReadError("configuration");
    this.#identifier = config.apiIdentifier;
    this.#secret = config.apiSecret;
    this.#fetch = fetchImpl;
  }

  /** maxBytes：回應大小上限（預設 512 KB；產品目錄含所有產品的說明與價格，需要較大）。 */
  async read(action: "GetClientsDetails" | "GetClientsProducts" | InvoiceReadAction | WhmcsAccountAction, parameters: Record<string, string>, maxBytes?: number) {
    const body = new URLSearchParams({
      ...parameters, action, identifier: this.#identifier, secret: this.#secret, responsetype: "json"
    });
    const invoiceRead = action === "GetInvoices" || action === "GetInvoice";
    const accountRead = (WHMCS_ACCOUNT_ACTIONS as readonly string[]).includes(action);
    const result = record(await readJson(this.#fetch, this.#endpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body
    // 大型清單與接受訂單（會同時開通服務）比較慢，給 60 秒；其他維持 10 秒。
    }, false, maxBytes, maxBytes !== undefined || action === "AcceptOrder" ? 60_000 : 10_000).catch((error: unknown) => {
      if (invoiceRead && error instanceof ProviderReadError && (error.httpStatus === 401 || error.httpStatus === 403)) {
        throw new WhmcsInvoicePermissionError(action);
      }
      if (accountRead && error instanceof ProviderReadError && (error.httpStatus === 401 || error.httpStatus === 403)) {
        throw new WhmcsPermissionError(action);
      }
      throw error;
    }));
    const permissionDenied = typeof result.message === "string" && /^(?:invalid permissions|permission denied|access denied)\b/i.test(result.message.trim());
    if (invoiceRead && result.result === "error") {
      if (permissionDenied) throw new WhmcsInvoicePermissionError(action);
      throw new WhmcsInvoiceReadError("unavailable");
    }
    if (accountRead && result.result === "error") {
      if (permissionDenied) throw new WhmcsPermissionError(action);
      throw new ProviderReadError("http", undefined, typeof result.message === "string" ? result.message : undefined);
    }
    if (result.result !== "success") throw new ProviderReadError("response");
    return result;
  }
}
