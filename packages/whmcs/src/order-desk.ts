import { createHash } from "node:crypto";
import { positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import { rows, text } from "./account-reader.js";
import { WhmcsReadApi } from "./read-api.js";
import type { WhmcsAdapterConfig } from "./types.js";

/** 訂單審核用的 WHMCS 介接（2026-12-15 擁有者決定訂單全自動審核）。只使用權限清單內、未禁用的動作。 */

export interface PendingOrderItem {
  readonly name: string | null;
  /** 開通模組（產品目錄對照；認不出時是 null）。 */
  readonly module: string | null;
  readonly productId: string | null;
  readonly itemType: string | null;
  readonly cycle: string | null;
  readonly amount: string | null;
}

export interface PendingOrderSummary {
  readonly orderId: string;
  readonly number: string | null;
  readonly clientId: string;
  readonly date: string | null;
  readonly amount: string | null;
  readonly paymentStatus: string | null;
  readonly invoiceId: string | null;
  readonly promoCode: string | null;
  readonly items: readonly PendingOrderItem[];
}

export interface OrderReviewContext extends PendingOrderSummary {
  readonly status: string | null;
  readonly client: {
    readonly status: string | null; readonly firstName: string | null; readonly lastName: string | null; readonly company: string | null;
    readonly address1: string | null; readonly address2: string | null; readonly city: string | null; readonly state: string | null;
    readonly postcode: string | null; readonly country: string | null; readonly hasPhone: boolean; readonly emailVerified: boolean | null;
    readonly createdDate: string | null;
  };
  readonly invoice: {
    readonly status: string | null; readonly total: string | null; readonly balance: string | null; readonly credit: string | null;
    readonly paymentMethod: string | null; readonly paidAmount: string | null; readonly transactions: number;
  } | null;
  /** 最近訂單中，同一個下單 IP 屬於其他客戶帳號的數量（只回報數量，不回傳其他帳號的任何資料）。 */
  readonly sameIpOtherClients: number;
  /** 帳號資料（姓名、地址、電話）的雜湊；客戶更新資料後會改變，用來決定要不要重審。 */
  readonly profileHash: string;
}

const PRODUCT_CACHE_MS = 60 * 60_000;
const RECENT_ORDERS = 200;
const BIG = 16 * 1024 * 1024;

function flag(value: unknown): boolean | null {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

function money(value: unknown): number {
  const parsed = Number.parseFloat(typeof value === "number" ? String(value) : typeof value === "string" ? value.replace(/[^0-9.-]/gu, "") : "");
  return Number.isFinite(parsed) ? parsed : 0;
}

export class WhmcsOrderDesk {
  readonly #api: WhmcsReadApi;
  #products: { at: number; byName: Map<string, { productId: string | null; module: string | null }> } | null = null;
  /** 最近 200 筆訂單（同 IP 檢查用），同一輪巡查共用，快取 5 分鐘。 */
  #recent: { at: number; orders: Record<string, unknown>[] } | null = null;

  constructor(config: WhmcsAdapterConfig, fetchImpl: typeof fetch = fetch, private readonly now: () => number = Date.now) {
    this.#api = new WhmcsReadApi(config, fetchImpl);
  }

  /** 產品名稱 → 開通模組（快取 1 小時）。 */
  async #productIndex(): Promise<Map<string, { productId: string | null; module: string | null }>> {
    if (this.#products && this.now() - this.#products.at < PRODUCT_CACHE_MS) return this.#products.byName;
    const response = await this.#api.read("GetProducts", {}, BIG);
    const wrapper = response.products;
    const inner = wrapper && typeof wrapper === "object" ? (wrapper as Record<string, unknown>).product : undefined;
    const items = Array.isArray(inner) ? inner : inner && typeof inner === "object" ? Object.values(inner) : [];
    const byName = new Map<string, { productId: string | null; module: string | null }>();
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const product = item as Record<string, unknown>;
      const name = text(product.name);
      if (name) byName.set(name.toLowerCase(), { productId: text(product.pid), module: text(product.module) ?? "" });
    }
    this.#products = { at: this.now(), byName };
    return byName;
  }

  /** 產品名稱 → 開通模組（找不到回傳 null；沒有開通模組回傳空字串）。 */
  async moduleOf(productName: string): Promise<string | null> {
    return WhmcsOrderDesk.matchProduct(await this.#productIndex(), productName)?.module ?? null;
  }

  /** 訂單項目的產品名稱常帶群組前綴（「群組 - 產品」），取最長的相符產品名稱。 */
  static matchProduct(index: ReadonlyMap<string, { productId: string | null; module: string | null }>, name: string | null) {
    if (!name) return null;
    const lower = name.trim().toLowerCase();
    let best: { productId: string | null; module: string | null } | null = null;
    let length = 0;
    for (const [productName, product] of index) {
      if ((lower === productName || lower.endsWith(` - ${productName}`)) && productName.length > length) { best = product; length = productName.length; }
    }
    return best;
  }

  #summary(order: Record<string, unknown>, index: ReadonlyMap<string, { productId: string | null; module: string | null }>): PendingOrderSummary {
    const items = rows(order, "lineitems", "lineitem").map(line => {
      // 升級與配置選項的項目名稱含 HTML（<br>），先去掉。
      const raw = typeof line.product === "string" ? line.product.replace(/<br\s*\/?>/giu, " ").replace(/<[^>]*>/gu, "").replace(/\s+/gu, " ").trim() : line.product;
      const name = text(raw);
      const product = WhmcsOrderDesk.matchProduct(index, name);
      return { name, module: product?.module ?? null, productId: product?.productId ?? null, itemType: text(line.type),
        cycle: text(line.billingcycle), amount: text(line.amount) };
    });
    return { orderId: positiveId(order.id), number: text(order.ordernum), clientId: positiveId(order.userid), date: text(order.date),
      amount: text(order.amount), paymentStatus: text(order.paymentstatus), invoiceId: text(order.invoiceid), promoCode: text(order.promocode), items };
  }

  /** 待審（Pending）訂單，最新的在前，最多 50 筆。 */
  async pendingOrders(): Promise<PendingOrderSummary[]> {
    const index = await this.#productIndex();
    const response = await this.#api.read("GetOrders", { status: "Pending", limitstart: "0", limitnum: "50" }, BIG);
    return rows(response, "orders", "order").flatMap(order => {
      try { return [this.#summary(order, index)]; } catch { return []; }
    });
  }

  async #order(orderId: string): Promise<Record<string, unknown>> {
    const id = positiveId(orderId);
    const order = rows(await this.#api.read("GetOrders", { id }), "orders", "order").find(item => text(item.id) === id);
    if (!order) throw new ProviderReadError("policy");
    return order;
  }

  /** 訂單目前狀態（Pending、Active、Cancelled、Fraud…）。 */
  async orderStatus(orderId: string): Promise<string | null> {
    return text((await this.#order(orderId)).status);
  }

  /** 審核一張訂單需要的資料（只取需要的欄位，不回傳 email、完整電話或其他客戶的資料）。 */
  async reviewContext(orderId: string): Promise<OrderReviewContext> {
    const index = await this.#productIndex();
    const order = await this.#order(orderId);
    const summary = this.#summary(order, index);
    const client = record((await this.#api.read("GetClientsDetails", { clientid: summary.clientId })).client);
    if (positiveId(client.id) !== summary.clientId) throw new ProviderReadError("policy");
    let invoice: OrderReviewContext["invoice"] = null;
    if (summary.invoiceId && summary.invoiceId !== "0") {
      const raw = await this.#api.read("GetInvoice", { invoiceid: summary.invoiceId });
      if (raw.userid !== undefined && positiveId(raw.userid) !== summary.clientId) throw new ProviderReadError("policy");
      const transactions = rows(raw, "transactions", "transaction");
      invoice = { status: text(raw.status), total: text(raw.total), balance: text(raw.balance), credit: text(raw.credit),
        paymentMethod: text(raw.paymentmethod), paidAmount: String(transactions.reduce((sum, item) => sum + money(item.amountin), 0)),
        transactions: transactions.length };
    }
    // 同一個下單 IP 是否出現在其他帳號的訂單（只算數量）。
    const ip = text(order.ipaddress);
    let sameIpOtherClients = 0;
    if (ip) {
      // 快取裡沒有這張訂單（快取之後才下的單），就重新讀取，避免漏掉之後才出現的同 IP 訂單。
      const cachedThisOrder = this.#recent?.orders.some(item => text(item.id) === summary.orderId) ?? false;
      if (!this.#recent || !cachedThisOrder || this.now() - this.#recent.at >= 5 * 60_000) {
        this.#recent = { at: this.now(), orders: rows(await this.#api.read("GetOrders", { limitstart: "0", limitnum: String(RECENT_ORDERS) }, BIG), "orders", "order") };
      }
      const recent = this.#recent.orders;
      sameIpOtherClients = new Set(recent.filter(item => text(item.ipaddress) === ip && text(item.userid) !== summary.clientId).map(item => text(item.userid))).size;
    }
    const profile = {
      status: text(client.status), firstName: text(client.firstname), lastName: text(client.lastname), company: text(client.companyname),
      address1: text(client.address1), address2: text(client.address2), city: text(client.city), state: text(client.state),
      postcode: text(client.postcode), country: text(client.countrycode) ?? text(client.country), hasPhone: !!text(client.phonenumber),
      emailVerified: flag(client.email_verified), createdDate: text(client.datecreated)
    };
    const profileHash = createHash("sha256").update(JSON.stringify([profile.firstName, profile.lastName, profile.company, profile.address1,
      profile.address2, profile.city, profile.state, profile.postcode, profile.country, text(client.phonenumber), text(client.email), profile.emailVerified]))
      .digest("hex").slice(0, 16);
    return { ...summary, status: text(order.status), client: profile, invoice, sameIpOtherClients, profileHash };
  }

  /** 接受訂單並開通：接受前再確認仍是 Pending 且帳單已付款（或免費）。 */
  async acceptPendingOrder(orderId: string): Promise<{ orderId: string; status: string | null }> {
    const order = await this.#order(orderId);
    if (text(order.status) !== "Pending") throw new ProviderReadError("http", 409, `訂單狀態是 ${text(order.status) ?? "未知"}，只有待處理（Pending）的訂單可以接受`);
    if (text(order.paymentstatus) !== "Paid" && money(order.amount) > 0) throw new ProviderReadError("http", 409, "訂單的帳單還沒付款");
    await this.#api.read("AcceptOrder", { orderid: positiveId(order.id), autosetup: "true", sendemail: "true" });
    return { orderId: positiveId(order.id), status: await this.orderStatus(orderId) };
  }

  /** 寄 WHMCS 信件範本給訂單的客戶（例如「更新帳戶資訊」）。 */
  async sendTemplateEmail(orderId: string, template: string): Promise<void> {
    const order = await this.#order(orderId);
    await this.#api.read("SendEmail", { messagename: template, id: positiveId(order.userid) });
  }
}
