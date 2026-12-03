import { Value } from "@sinclair/typebox/value";
import { isCanonicalDiscordSnowflake, OwnInvoiceSchema, type ActorContext, type CustomerIdentity, type OwnInvoice } from "@support-ai-agent/contracts";
import { count, positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import { WhmcsInvoicePermissionError, WhmcsInvoiceReadError, WhmcsReadApi } from "./read-api.js";
import { whmcsCustomerId } from "./verified-customer-resolver.js";
import type { WhmcsAdapterConfig } from "./types.js";

export const WHMCS_LATEST_INVOICE_REF = "whmcs-invoice:latest";

interface Resolver { resolveActor(actor: ActorContext): Promise<CustomerIdentity | null>; }

const statuses = new Map<string, OwnInvoice["status"]>([["Paid", "paid"], ["Unpaid", "unpaid"], ["Cancelled", "cancelled"]]);

export class WhmcsInvoiceProvider {
  #api: WhmcsReadApi;

  constructor(config: WhmcsAdapterConfig, private readonly identities: Resolver, fetchImpl: typeof fetch = fetch) {
    this.#api = new WhmcsReadApi(config, fetchImpl);
  }

  async find(invoiceRef: string, actor: ActorContext): Promise<{ customerRef: string; invoice: OwnInvoice } | null> {
    if (invoiceRef !== WHMCS_LATEST_INVOICE_REF || !isCanonicalDiscordSnowflake(actor.actor.discordUserId)) {
      throw new WhmcsInvoiceReadError("reference");
    }
    try {
      const customer = await this.identities.resolveActor(actor);
      if (!customer) return null;
      const clientId = whmcsCustomerId(customer.customerRef);
      const selected = await this.latest(clientId, "Unpaid") ?? await this.latest(clientId);
      if (!selected) return null;

      const detail = await this.#api.read("GetInvoice", { invoiceid: selected.id });
      if (positiveId(detail.userid) !== clientId) throw new WhmcsInvoiceReadError("ownership");
      if (positiveId(detail.invoiceid) !== selected.id) throw new WhmcsInvoiceReadError("response");
      const status = typeof detail.status === "string" ? statuses.get(detail.status) : undefined;
      const invoice = { status, amountMinor: toMinorUnits(detail.total, selected.currency), currency: selected.currency };
      if (!Value.Check(OwnInvoiceSchema, invoice)) throw new WhmcsInvoiceReadError("response");
      if (detail.status !== selected.status) throw new WhmcsInvoiceReadError("unavailable");
      return { customerRef: customer.customerRef, invoice };
    } catch (error: unknown) {
      if (error instanceof WhmcsInvoicePermissionError || error instanceof WhmcsInvoiceReadError) throw error;
      if (error instanceof ProviderReadError && error.reason === "response") throw new WhmcsInvoiceReadError("response");
      throw new WhmcsInvoiceReadError("unavailable");
    }
  }

  private async latest(clientId: string, status?: "Unpaid") {
    const response = await this.#api.read("GetInvoices", {
      userid: clientId, limitstart: "0", limitnum: "1", orderby: "date", order: "desc", ...(status && { status })
    });
    const total = count(response.totalresults);
    const returned = count(response.numreturned);
    const invoices = response.invoices;
    const empty = invoices === undefined || invoices === null || invoices === "" || (Array.isArray(invoices) && invoices.length === 0);
    const rows = total === 0 && empty ? [] : record(invoices).invoice;
    if (count(response.startnumber) !== 0 || returned !== Math.min(total, 1) || !Array.isArray(rows) || rows.length !== returned) {
      throw new WhmcsInvoiceReadError("response");
    }
    if (!rows.length) return null;
    const row = record(rows[0]);
    if (positiveId(row.userid) !== clientId) throw new WhmcsInvoiceReadError("ownership");
    if (typeof row.status !== "string" || !statuses.has(row.status) || (status && row.status !== status) ||
        typeof row.currencycode !== "string" || !/^[A-Z]{3}$/.test(row.currencycode)) {
      throw new WhmcsInvoiceReadError("response");
    }
    // GetInvoice 未提供幣別。幣別取自同一筆已驗證歸屬的清單資料。
    return { id: positiveId(row.id), status: row.status, currency: row.currencycode };
  }
}

function toMinorUnits(total: unknown, currency: string): number {
  const match = typeof total === "string" ? /^([0-9]+)(?:\.([0-9]+))?$/.exec(total) : null;
  if (!match) throw new WhmcsInvoiceReadError("response");
  const digits = new Intl.NumberFormat("zh-TW", { style: "currency", currency }).resolvedOptions().maximumFractionDigits!;
  const fraction = match[2] ?? "";
  const amount = Number(match[1]! + fraction.slice(0, digits).padEnd(digits, "0"));
  if (!Number.isSafeInteger(amount) || /[1-9]/.test(fraction.slice(digits))) throw new WhmcsInvoiceReadError("response");
  return amount;
}
