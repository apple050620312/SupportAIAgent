import type { ActorContext, CustomerIdentity } from "@support-ai-agent/contracts";
import { positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import type { WhmcsAdapterConfig } from "./types.js";
import { WhmcsReadApi } from "./read-api.js";

interface IdentityCandidateResolver {
  resolveActor(actor: ActorContext): Promise<CustomerIdentity | null>;
}

/** Provisional policy: only existing Active clients receive read-only support access. */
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
    if (client.status !== "Active") {
      // 帳戶不是啟用中（例如服務都已到期被 WHMCS 改成 Inactive）：照政策不開放帳戶工具，
      // 但要讓代理知道真正原因，不要誤以為系統故障。狀態只回報 WHMCS 的固定值。
      const status = client.status === "Inactive" ? "未啟用（Inactive）" : client.status === "Closed" ? "已關閉（Closed）" : "不明";
      throw new ProviderReadError("policy", undefined,
        `這位客戶的帳戶狀態是${status}，不是啟用中，帳戶與伺服器工具無法使用（常見原因是服務都已到期或停用）。請改問真人確認帳戶狀態與後續處理。`);
    }
    for (const alias of ["client_id", "userid"]) {
      if (Object.hasOwn(client, alias) && positiveId(client[alias]) !== id) throw new ProviderReadError("response");
    }
    return { customerRef: customer.customerRef };
  }
}

export function whmcsCustomerId(customerRef: string): string {
  if (!customerRef.startsWith("whmcs:")) throw new ProviderReadError("policy");
  return positiveId(customerRef.slice("whmcs:".length));
}
