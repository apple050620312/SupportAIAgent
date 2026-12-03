import { httpsInstallationBase, ProviderReadError, readJson, record } from "@support-ai-agent/provider-http";
import type { WhmcsAdapterConfig } from "./types.js";

type InvoiceReadAction = "GetInvoices" | "GetInvoice";

export class WhmcsInvoicePermissionError extends Error {
  constructor(readonly action: InvoiceReadAction) {
    super(`WHMCS 拒絕 ${action} 帳單查詢操作`);
    this.name = "WhmcsInvoicePermissionError";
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

  async read(action: "GetClientsDetails" | "GetClientsProducts" | InvoiceReadAction, parameters: Record<string, string>) {
    const body = new URLSearchParams({
      ...parameters, action, identifier: this.#identifier, secret: this.#secret, responsetype: "json"
    });
    const invoiceRead = action === "GetInvoices" || action === "GetInvoice";
    const result = record(await readJson(this.#fetch, this.#endpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body
    }).catch((error: unknown) => {
      if (invoiceRead && error instanceof ProviderReadError && (error.httpStatus === 401 || error.httpStatus === 403)) {
        throw new WhmcsInvoicePermissionError(action);
      }
      throw error;
    }));
    if (invoiceRead && result.result === "error") {
      if (typeof result.message === "string" && /^(?:invalid permissions|permission denied|access denied)\b/i.test(result.message.trim())) {
        throw new WhmcsInvoicePermissionError(action);
      }
      throw new WhmcsInvoiceReadError("unavailable");
    }
    if (result.result !== "success") throw new ProviderReadError("response");
    return result;
  }
}
