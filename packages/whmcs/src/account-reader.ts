import { Value } from "@sinclair/typebox/value";
import { AccountQuerySchema, isCanonicalDiscordSnowflake, type AccountQuery, type ActorContext, type CustomerIdentity } from "@support-ai-agent/contracts";
import { positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import { WhmcsReadApi } from "./read-api.js";
import { whmcsCustomerId } from "./verified-customer-resolver.js";
import type { WhmcsAdapterConfig } from "./types.js";

/** 每類查詢最多回傳的筆數（最新的在前）。 */
const LIMIT = 10;

export function text(value: unknown, limit = 200): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = String(value).replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  return cleaned ? cleaned.slice(0, limit) : null;
}

/** WHMCS 清單的外層包裝：{ products: { product: [...] } }；沒有資料時常是空字串或缺欄位。 */
export function rows(response: Record<string, unknown>, outer: string, inner: string): Record<string, unknown>[] {
  const wrapper = response[outer];
  if (wrapper === undefined || wrapper === null || wrapper === "" || (Array.isArray(wrapper) && wrapper.length === 0)) return [];
  const items = record(wrapper)[inner];
  if (items === undefined || items === "") return [];
  if (!Array.isArray(items)) throw new ProviderReadError("response");
  return items.map(item => record(item));
}

/** 確認每一筆資料都屬於這位客戶；有任何一筆不是就整個拒絕。 */
function owned(items: Record<string, unknown>[], clientId: string, ...fields: string[]): Record<string, unknown>[] {
  for (const item of items) {
    for (const field of fields) {
      if (Object.hasOwn(item, field) && item[field] !== null && item[field] !== "" && positiveId(item[field]) !== clientId) {
        throw new ProviderReadError("policy");
      }
    }
  }
  return items;
}

/** 不合法的編號回傳 null（用在含其他客戶資料的全站清單，不能因為別人的資料格式錯誤而整個失敗）。 */
function idOrNull(value: unknown): string | null {
  try { return positiveId(value); } catch { return null; }
}

function newestFirst(items: Record<string, unknown>[], field = "id"): Record<string, unknown>[] {
  return [...items].sort((a, b) => Number(b[field] ?? 0) - Number(a[field] ?? 0));
}

function pricing(value: unknown): Record<string, Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, Record<string, string>> = {};
  for (const [currency, cycles] of Object.entries(value as Record<string, unknown>)) {
    if (!cycles || typeof cycles !== "object") continue;
    const prices: Record<string, string> = {};
    for (const cycle of ["monthly", "quarterly", "semiannually", "annually"]) {
      const price = (cycles as Record<string, unknown>)[cycle];
      // WHMCS 用 -1.00 表示沒有提供這個週期。
      if (typeof price === "string" && !price.startsWith("-")) prices[cycle] = price;
    }
    if (Object.keys(prices).length) result[currency] = prices;
  }
  return result;
}

/**
 * 客戶帳戶的唯讀查詢。所有查詢都以已驗證客戶的 WHMCS ID 為條件，並逐筆核對歸屬；
 * 不回傳密碼、完整郵件內容、內部備註或付款憑證。
 */
/** 公開的方案價格（pricing：幣別 → 週期 → 金額；WHMCS 沒提供的週期不列）。 */
export interface ProductPrice {
  readonly productId: string | null; readonly group: string | null; readonly name: string | null; readonly payType: string | null;
  readonly description: string | null; readonly pricing: Record<string, Record<string, string>>;
}

export class WhmcsAccountReader {
  #api: WhmcsReadApi;
  constructor(config: WhmcsAdapterConfig, fetchImpl: typeof fetch = fetch) {
    this.#api = new WhmcsReadApi(config, fetchImpl);
  }

  #products: { at: number; list: ProductPrice[] } | null = null;

  /**
   * 公開販售的方案與價格（不含任何客戶資料，不需客戶身分）：未隱藏、未停售的產品，含規格說明；10 分鐘快取。
   * 產品目錄含所有產品的說明，回應遠大於預設的 512 KB 上限（2026-12-16 前每次查都失敗），所以放寬上限。
   */
  async products(keyword?: string): Promise<ProductPrice[]> {
    if (!this.#products || Date.now() - this.#products.at > 10 * 60_000) {
      const response = await this.#api.read("GetProducts", {}, 16 * 1024 * 1024);
      const flag = (value: unknown) => value === true || value === 1 || value === "1" || value === "on";
      const list = rows(response, "products", "product").filter(p => !flag(p.hidden) && !flag(p.retired)).map(p => ({
        productId: text(p.pid), group: text(p.groupname), name: text(p.name), payType: text(p.paytype),
        description: text(typeof p.description === "string" ? p.description.replace(/<br\s*\/?>/giu, "；").replace(/<[^>]*>/gu, " ").replace(/&nbsp;/gu, " ").replace(/\s+/gu, " ").trim() : null, 300),
        pricing: pricing(p.pricing)
      }));
      this.#products = { at: Date.now(), list };
    }
    const word = keyword?.trim().toLowerCase();
    const matched = word ? this.#products.list.filter(p => [p.group, p.name, p.description].some(value => value?.toLowerCase().includes(word))) : this.#products.list;
    return matched.slice(0, 60);
  }

  async query(customer: CustomerIdentity, query: AccountQuery, actor: ActorContext): Promise<unknown> {
    if (!isCanonicalDiscordSnowflake(actor.actor.discordUserId) || !Value.Check(AccountQuerySchema, query)) throw new ProviderReadError("policy");
    const clientId = whmcsCustomerId(customer.customerRef);
    switch (query.topic) {
      case "profile": {
        const response = await this.#api.read("GetClientsDetails", { clientid: clientId, stats: "true" });
        const client = record(response.client);
        if (positiveId(client.id) !== clientId) throw new ProviderReadError("policy");
        const stats = response.stats && typeof response.stats === "object" ? record(response.stats) : {};
        return {
          status: text(client.status), credit: text(client.credit), currency: text(client.currency_code), language: text(client.language),
          emailVerified: client.email_verified === true || client.email_verified === 1 || client.email_verified === "1",
          productsActive: text(stats.productsnumactive), unpaidInvoices: text(stats.numunpaidinvoices), unpaidBalance: text(stats.unpaidinvoicesamount)
        };
      }
      case "services": {
        const response = await this.#api.read("GetClientsProducts", { clientid: clientId, limitnum: "100" });
        return owned(rows(response, "products", "product"), clientId, "clientid").map(p => ({
          serviceRef: `whmcs-service:${positiveId(p.id)}`, product: text(p.translated_name) ?? text(p.name), group: text(p.translated_groupname) ?? text(p.groupname),
          status: text(p.status), registered: text(p.regdate), nextDue: text(p.nextduedate), billingCycle: text(p.billingcycle),
          recurringAmount: text(p.recurringamount), firstPayment: text(p.firstpaymentamount), paymentMethod: text(p.paymentmethodname),
          orderId: text(p.orderid), domain: text(p.domain), suspensionReason: text(p.suspensionreason)
        }));
      }
      case "invoices": {
        const response = await this.#api.read("GetInvoices", { userid: clientId, limitstart: "0", limitnum: String(LIMIT), orderby: "id", order: "desc" });
        return owned(rows(response, "invoices", "invoice"), clientId, "userid").map(i => ({
          invoiceId: text(i.id), number: text(i.invoicenum), date: text(i.date), due: text(i.duedate), paid: text(i.datepaid),
          total: text(i.total), credit: text(i.credit), currency: text(i.currencycode), status: text(i.status), paymentMethod: text(i.paymentmethod)
        }));
      }
      case "invoice": {
        const response = await this.#api.read("GetInvoice", { invoiceid: positiveId(query.invoiceId) });
        if (positiveId(response.userid) !== clientId) throw new ProviderReadError("policy");
        return {
          invoiceId: text(response.invoiceid), number: text(response.invoicenum), date: text(response.date), due: text(response.duedate),
          paid: text(response.datepaid), subtotal: text(response.subtotal), credit: text(response.credit), tax: text(response.tax),
          total: text(response.total), balance: text(response.balance), status: text(response.status), paymentMethod: text(response.paymentmethod),
          items: rows(response, "items", "item").map(item => ({ description: text(item.description, 300), amount: text(item.amount), type: text(item.type) })),
          payments: owned(rows(response, "transactions", "transaction"), clientId, "userid").map(t => ({
            date: text(t.date), gateway: text(t.gateway), amountIn: text(t.amountin), amountOut: text(t.amountout), fees: text(t.fees)
          }))
        };
      }
      case "orders": {
        const response = await this.#api.read("GetOrders", { userid: clientId, limitstart: "0", limitnum: String(LIMIT) });
        return newestFirst(owned(rows(response, "orders", "order"), clientId, "userid")).map(o => ({
          orderId: text(o.id), number: text(o.ordernum), date: text(o.date), status: text(o.status), paymentStatus: text(o.paymentstatus),
          amount: text(o.amount), invoiceId: text(o.invoiceid), paymentMethod: text(o.paymentmethodname),
          items: rows(o, "lineitems", "lineitem").map(line => ({ product: text(line.product), type: text(line.producttype), billingCycle: text(line.billingcycle),
            amount: text(line.amount), status: text(line.status) }))
        }));
      }
      case "transactions": {
        const response = await this.#api.read("GetTransactions", { clientid: clientId });
        return newestFirst(owned(rows(response, "transactions", "transaction"), clientId, "userid")).slice(0, 15).map(t => ({
          date: text(t.date), gateway: text(t.gateway), description: text(t.description), amountIn: text(t.amountin), amountOut: text(t.amountout),
          fees: text(t.fees), invoiceId: text(t.invoiceid), refund: t.refundid !== undefined && t.refundid !== "0" && t.refundid !== 0
        }));
      }
      case "domains": {
        const response = await this.#api.read("GetClientsDomains", { clientid: clientId, limitnum: "50" });
        return owned(rows(response, "domains", "domain"), clientId, "userid").map(d => ({
          domain: text(d.domainname), status: text(d.status), registered: text(d.regdate), expires: text(d.expirydate), nextDue: text(d.nextduedate),
          recurringAmount: text(d.recurringamount), autoRenew: d.donotrenew === undefined ? null : !(d.donotrenew === 1 || d.donotrenew === "1")
        }));
      }
      case "addons": {
        const response = await this.#api.read("GetClientsAddons", { clientid: clientId });
        return owned(rows(response, "addons", "addon"), clientId, "userid").map(a => ({
          name: text(a.name), service: a.serviceid ? `whmcs-service:${positiveId(a.serviceid)}` : null, status: text(a.status),
          recurring: text(a.recurring), billingCycle: text(a.billingcycle), nextDue: text(a.nextduedate)
        }));
      }
      case "credits": {
        const response = await this.#api.read("GetCredits", { clientid: clientId });
        return newestFirst(rows(response, "credits", "credit")).slice(0, 15).map(c => ({ date: text(c.date), description: text(c.description), amount: text(c.amount) }));
      }
      case "quotes": {
        const response = await this.#api.read("GetQuotes", { userid: clientId, limitnum: String(LIMIT) });
        return owned(rows(response, "quotes", "quote"), clientId, "userid").map(q => ({
          quoteId: text(q.id), subject: text(q.subject), stage: text(q.stage), total: text(q.total), validUntil: text(q.validuntil)
        }));
      }
      case "emails": {
        // 只回傳主旨與時間，不回傳郵件內容。
        const response = await this.#api.read("GetEmails", { clientid: clientId, limitstart: "0", limitnum: String(LIMIT) });
        return newestFirst(owned(rows(response, "emails", "email"), clientId, "userid")).map(e => ({ date: text(e.date), subject: text(e.subject) }));
      }
      case "catalog": return this.products();
      case "announcements": {
        // 公開公告，不含客戶資料；只取已發佈的最新幾則，去掉 HTML。
        const response = await this.#api.read("GetAnnouncements", { limitstart: "0", limitnum: "10" });
        return newestFirst(rows(response, "announcements", "announcement")).filter(a => a.published === undefined || a.published === true || a.published === 1 || a.published === "1")
          .slice(0, 5).map(a => ({ date: text(a.date), title: text(a.title), summary: text((typeof a.announcement === "string" ? a.announcement : "").replace(/<[^>]*>/gu, " ").replace(/&nbsp;/gu, " "), 400) }));
      }
      case "contacts": {
        const response = await this.#api.read("GetContacts", { userid: clientId, limitstart: "0", limitnum: "25" });
        return owned(rows(response, "contacts", "contact"), clientId, "userid").map(c => ({
          name: [text(c.firstname), text(c.lastname)].filter(Boolean).join(" ") || null, email: text(c.email) }));
      }
      case "cancellations": {
        // GetCancelledPackages 沒有客戶篩選：只保留這位客戶自己服務的申請。
        const services = owned(rows(await this.#api.read("GetClientsProducts", { clientid: clientId, limitnum: "100" }), "products", "product"), clientId, "clientid");
        const mine = new Set(services.map(service => positiveId(service.id)));
        const response = await this.#api.read("GetCancelledPackages", { limitstart: "0", limitnum: "500" });
        return newestFirst(rows(response, "packages", "package").filter(p => mine.has(idOrNull(p.relid) ?? ""))).slice(0, LIMIT).map(p => ({
          serviceRef: `whmcs-service:${positiveId(p.relid)}`, date: text(p.date), type: text(p.type), reason: text(p.reason, 400) }));
      }
      case "payment_methods": {
        const response = await this.#api.read("GetPaymentMethods", {});
        return rows(response, "paymentmethods", "paymentmethod").map(m => text(m.displayname)).filter(Boolean);
      }
    }
    throw new ProviderReadError("policy");
  }

  /** 讀取客戶的一筆訂單（審核前給客服看）；不屬於客戶時拒絕。 */
  async order(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; number: string | null; status: string | null; paymentStatus: string | null;
    amount: string | null; invoiceId: string | null; items: string[] }> {
    const clientId = whmcsCustomerId(customer.customerRef);
    const id = positiveId(orderId);
    const orders = rows(await this.#api.read("GetOrders", { id, userid: clientId }), "orders", "order");
    const order = orders.find(item => text(item.id) === id);
    if (!order || positiveId(order.userid) !== clientId) throw new ProviderReadError("policy");
    return {
      orderId: id, number: text(order.ordernum), status: text(order.status), paymentStatus: text(order.paymentstatus), amount: text(order.amount),
      invoiceId: text(order.invoiceid),
      items: rows(order, "lineitems", "lineitem").map(line => [text(line.product), text(line.billingcycle), text(line.amount)].filter(Boolean).join("／"))
    };
  }

  /** 審核（接受）待處理訂單：只接受屬於這位客戶、狀態為 Pending 的訂單，並自動開通、寄送通知信。 */
  async acceptOrder(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; status: string | null }> {
    const before = await this.order(customer, orderId);
    if (before.status !== "Pending") throw new ProviderReadError("http", 409, `訂單狀態是 ${before.status ?? "未知"}，只有待處理（Pending）的訂單可以審核`);
    await this.#api.read("AcceptOrder", { orderid: before.orderId, autosetup: "true", sendemail: "true" });
    const after = await this.order(customer, orderId);
    return { orderId: after.orderId, status: after.status };
  }

  /**
   * 全部產品（含隱藏與停售），給擁有者確認服務種類與訂單審核分類用。只有產品目錄，不含任何客戶資料。
   * module 是開通模組（例如 pterodactyl、virtualizor、directadmin），空字串代表手動開通。
   */
  async allProducts(): Promise<{ productId: string | null; groupId: string | null; group: string | null; type: string | null; name: string | null;
    module: string | null; payType: string | null; hidden: boolean; retired: boolean }[]> {
    const response = await this.#api.read("GetProducts", {}, 16 * 1024 * 1024);
    const flag = (value: unknown) => value === true || value === 1 || value === "1" || value === "on";
    // 一般是 { products: { product: [...] } }；保險起見也接受以 ID 為鍵的物件。
    const wrapper = response.products;
    const inner = wrapper && typeof wrapper === "object" ? (wrapper as Record<string, unknown>).product : undefined;
    const items = Array.isArray(inner) ? inner : inner && typeof inner === "object" ? Object.values(inner) : [];
    return items.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map(p => ({
      productId: text(p.pid), groupId: text(p.gid), group: text(p.groupname), type: text(p.type), name: text(p.name),
      module: text(p.module), payType: text(p.paytype), hidden: flag(p.hidden), retired: flag(p.retired)
    }));
  }

  /** 信件範本名稱（只列名稱與類型，不含內容）。 */
  async emailTemplates(type = "general"): Promise<{ id: string | null; name: string | null; subject: string | null; custom: boolean }[]> {
    const response = await this.#api.read("GetEmailTemplates", { type });
    return rows(response, "emailtemplates", "emailtemplate").map(t => ({
      id: text(t.id), name: text(t.name), subject: text(t.subject), custom: t.custom === true || t.custom === 1 || t.custom === "1"
    }));
  }

  /** 啟動時檢查 API 角色開放了哪些動作。只用不存在的 ID 呼叫，不讀取任何客戶資料。 */
  async permissionReport(): Promise<Record<string, "allowed" | "denied" | "error">> {
    const probes: [string, Record<string, string>][] = [
      ["GetClientsDetails", { clientid: "999999999" }], ["GetClientsProducts", { clientid: "999999999" }], ["GetInvoices", { userid: "999999999", limitnum: "1" }],
      ["GetInvoice", { invoiceid: "999999999" }], ["GetOrders", { id: "999999999" }], ["GetTransactions", { clientid: "999999999" }],
      ["GetClientsDomains", { clientid: "999999999" }], ["GetClientsAddons", { clientid: "999999999" }], ["GetCredits", { clientid: "999999999" }],
      ["GetQuotes", { userid: "999999999" }], ["GetEmails", { clientid: "999999999", limitnum: "1" }], ["GetProducts", { pid: "999999999" }],
      ["GetPaymentMethods", {}], ["GetAnnouncements", { limitnum: "1" }], ["GetContacts", { userid: "999999999", limitnum: "1" }],
      ["GetCancelledPackages", { limitnum: "1" }], ["AcceptOrder", { orderid: "999999999" }]
    ];
    const report: Record<string, "allowed" | "denied" | "error"> = {};
    for (const [action, params] of probes) {
      try {
        await this.#api.read(action as Parameters<WhmcsReadApi["read"]>[0], params);
        report[action] = "allowed";
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        // 權限不足會是專用錯誤；其他錯誤（例如找不到這個 ID）代表動作本身有開放。
        report[action] = name === "WhmcsPermissionError" || name === "WhmcsInvoicePermissionError" ? "denied"
          : error instanceof ProviderReadError && error.reason === "transport" ? "error" : "allowed";
      }
    }
    return report;
  }
}
