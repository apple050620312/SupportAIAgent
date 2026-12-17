import type { ActorContext, CustomerIdentity } from "@support-ai-agent/contracts";
import { positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import type { WhmcsAdapterConfig } from "./types.js";
import { WhmcsReadApi } from "./read-api.js";
import { rows } from "./account-reader.js";

interface IdentityCandidateResolver {
  resolveActor(actor: ActorContext): Promise<CustomerIdentity | null>;
}

/**
 * 政策：啟用中（Active）的客戶有完整的客服存取；未啟用（Inactive，例如服務都已到期）的客戶
 * 只能唯讀查詢帳單、訂單與服務狀態（2026-12-15 擁有者決定）；其他狀態（Closed 等）不開放。
 * WHMCS 的客戶狀態要等每日排程才更新：剛買新方案的客戶服務已經 Active，客戶狀態卻還是 Inactive（客服單 8265），
 * 所以 Inactive 但名下有啟用中的服務時，視同啟用中。
 */
export class VerifiedWhmcsCustomerResolver {
  #api: WhmcsReadApi;
  constructor(
    private readonly candidates: IdentityCandidateResolver,
    config: WhmcsAdapterConfig,
    fetchImpl: typeof fetch = fetch
  ) { this.#api = new WhmcsReadApi(config, fetchImpl); }

  async resolveActor(actor: ActorContext): Promise<CustomerIdentity | null> {
    const customer = await this.candidates.resolveActor(actor);
    if (customer === null) return null;
    const id = whmcsCustomerId(customer.customerRef);
    const response = await this.#api.read("GetClientsDetails", { clientid: id });
    const client = record(response.client);
    if (positiveId(client.id) !== id) throw new ProviderReadError("policy");
    for (const alias of ["client_id", "userid"]) {
      if (Object.hasOwn(client, alias) && positiveId(client[alias]) !== id) throw new ProviderReadError("response");
    }
    if (client.status === "Inactive") {
      return await this.#hasActiveService(id) ? { customerRef: customer.customerRef } : { customerRef: customer.customerRef, access: "read_only" };
    }
    if (client.status !== "Active") {
      // 已關閉或狀態不明的帳戶：照政策不開放帳戶工具，
      // 但要讓代理知道真正原因，不要誤以為系統故障。狀態只回報 WHMCS 的固定值。
      const status = client.status === "Closed" ? "已關閉（Closed）" : "不明";
      throw new ProviderReadError("policy", undefined,
        `這位客戶的帳戶狀態是${status}，不是啟用中，帳戶與伺服器工具無法使用。請改問真人確認帳戶狀態與後續處理。`);
    }
    return { customerRef: customer.customerRef };
  }

  /** 名下是否有啟用中的服務（只採信屬於這位客戶的資料列）。 */
  async #hasActiveService(clientId: string): Promise<boolean> {
    const products = rows(await this.#api.read("GetClientsProducts", { clientid: clientId, limitnum: "100" }), "products", "product");
    return products.some(product => positiveId(product.clientid) === clientId && product.status === "Active");
  }
}

export function whmcsCustomerId(customerRef: string): string {
  if (!customerRef.startsWith("whmcs:")) throw new ProviderReadError("policy");
  return positiveId(customerRef.slice("whmcs:".length));
}
