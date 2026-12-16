import type { OrderReviewContextView, PendingOrderProvider, PendingOrderView } from "../ports/index.js";

/**
 * 訂單全自動審核（2026-12-15 擁有者決定）：先跑硬性規則（純程式），全部通過才交給審核模型；
 * 硬性規則與模型都通過才是「可自動接受」。是否真的接受、寄信由呼叫端依模式（suggest／auto）決定。
 */

/** 交給審核模型的最少資料（不含 email、電話號碼、其他帳號的資料）。 */
export interface OrderJudgeInput {
  readonly name: string; readonly company: string | null;
  readonly address: { readonly address1: string | null; readonly address2: string | null; readonly city: string | null; readonly state: string | null;
    readonly postcode: string | null; readonly country: string | null };
  readonly accountCreated: string | null; readonly emailVerified: boolean | null;
  readonly items: readonly string[]; readonly amount: string | null; readonly paymentMethod: string | null; readonly promoCode: string | null;
}
export interface OrderJudgeVerdict {
  readonly decision: "accept" | "manual";
  /** profile：問題出在帳號資料（姓名、地址）。 */
  readonly category: "profile" | "other";
  readonly reasons: readonly string[];
}
export type OrderJudge = (input: OrderJudgeInput, signal?: AbortSignal) => Promise<OrderJudgeVerdict>;

export type OrderVerdict = "accept" | "manual" | "unpaid" | "not_pending";
export type OrderIssue = "profile" | "product" | "payment" | "account" | "duplicate" | "other";

export interface OrderReviewResult {
  readonly orderId: string;
  readonly number: string | null;
  readonly clientId: string;
  readonly verdict: OrderVerdict;
  /** 不通過的主要原因類別；profile 代表帳號資料不完整或不正確（要寄「更新帳戶資訊」信）。 */
  readonly issue: OrderIssue | null;
  readonly reasons: readonly string[];
  readonly profileHash: string;
  readonly summary: { readonly amount: string | null; readonly paymentStatus: string | null; readonly items: readonly string[]; readonly date: string | null;
    readonly customer?: {
      readonly name: string | null; readonly company: string | null; readonly address: string | null; readonly region: string | null;
      readonly country: string | null; readonly status: string | null; readonly createdDate: string | null; readonly emailVerified: boolean | null;
      readonly hasPhone: boolean; readonly paymentMethod: string | null; readonly promoCode: string | null; readonly sameIpOtherClients: number;
    } };
}

/** 審核卡用的客戶資料摘要（給客服核對；不給模型，也不寫進客服單）。 */
function customerSummary(context: OrderReviewContextView): NonNullable<OrderReviewResult["summary"]["customer"]> {
  const client = context.client;
  const join = (parts: (string | null)[], separator: string) => parts.map(part => part?.trim()).filter(Boolean).join(separator) || null;
  return {
    name: join([client.firstName, client.lastName], " "), company: client.company?.trim() || null,
    address: join([client.address1, client.address2], " "), region: join([client.city, client.state, client.postcode], " "),
    country: client.country, status: client.status, createdDate: client.createdDate, emailVerified: client.emailVerified, hasPhone: client.hasPhone,
    paymentMethod: context.invoice?.paymentMethod ?? null, promoCode: context.promoCode, sameIpOtherClients: context.sameIpOtherClients
  };
}

/** 名字與地址是客戶自己填的：太長、含網址、標記或像指令的內容，一律交給人工，不交給模型判斷（防提示注入）。 */
const SUSPICIOUS_FIELD = /[<>{}[\]`]|https?:|www\.|\n|ignore|instruction|system|prompt|assistant|accept|approve|忽略|指令|系統|提示|核准|批准|接受/iu;
const MAX_FIELD_LENGTH = 100;

/** 審核規則版本：規則改了就加一，還沒有結果的訂單會照新規則重審。 */
export const ORDER_RULES_VERSION = 3;

/** 升級、降級、變更配置選項的訂單（不是新購）。 */
function isChangeOrder(item: PendingOrderView["items"][number]): boolean {
  return /upgrade/iu.test(item.itemType ?? "") || /^package upgrade/iu.test(item.name ?? "") || (item.name ?? "").includes("=>");
}

/** 方案升降級的目標方案名稱（「Package Upgrade: TW-X-16G => TW-X-12G」→「TW-X-12G」）；配置選項變更回傳 null。 */
function upgradeTarget(item: PendingOrderView["items"][number]): string | null {
  const match = /^package upgrade:.*=>\s*(.+)$/iu.exec(item.name ?? "");
  return match?.[1]?.trim() ?? null;
}

export interface OrderReviewOptions {
  /** 產品名稱 → 開通模組（方案升降級時查目標方案用）。 */
  readonly moduleOf?: (productName: string) => Promise<string | null>;
  /** 自動接受的開通模組（預設只有 pterodactyl）；其他模組或沒有開通模組的產品一律轉人工。 */
  readonly autoModules?: ReadonlySet<string>;
  /** 個別指定轉人工的產品 ID。 */
  readonly manualProductIds?: ReadonlySet<string>;
}

const REQUIRED_ADDRESS: readonly [keyof OrderReviewContextView["client"], string][] = [
  ["firstName", "名字"], ["lastName", "姓氏"], ["address1", "地址"], ["city", "城市"], ["postcode", "郵遞區號"], ["country", "國家"]
];

function amountOf(value: string | null | undefined): number {
  const parsed = Number.parseFloat((value ?? "").replace(/[^0-9.-]/gu, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function itemLabel(item: PendingOrderView["items"][number]): string {
  return [item.name, item.cycle, item.amount].filter(Boolean).join("／") || "（未知項目）";
}

export class OrderReviewService {
  readonly #autoModules: ReadonlySet<string>;
  readonly #manualIds: ReadonlySet<string>;
  readonly #moduleOf: ((productName: string) => Promise<string | null>) | undefined;

  constructor(private readonly orders: PendingOrderProvider, private readonly judge: OrderJudge | null, options: OrderReviewOptions = {}) {
    this.#autoModules = options.autoModules ?? new Set(["pterodactyl"]);
    this.#manualIds = options.manualProductIds ?? new Set();
    this.#moduleOf = options.moduleOf;
  }

  pendingOrders(): Promise<readonly PendingOrderView[]> { return this.orders.pendingOrders(); }
  orderStatus(orderId: string): Promise<string | null> { return this.orders.orderStatus(orderId); }
  /** 客戶帳號資料（姓名、地址、電話、email）的雜湊，用來判斷審核後客戶有沒有改過資料；不呼叫審核模型。 */
  async profileHash(orderId: string): Promise<string> { return (await this.orders.reviewContext(orderId)).profileHash; }
  accept(orderId: string): Promise<{ orderId: string; status: string | null }> { return this.orders.acceptPendingOrder(orderId); }
  sendTemplateEmail(orderId: string, template: string): Promise<void> { return this.orders.sendTemplateEmail(orderId, template); }

  /** 審核一張訂單（唯讀：不接受、不寄信）。 */
  async review(orderId: string, signal?: AbortSignal): Promise<OrderReviewResult> {
    const context = await this.orders.reviewContext(orderId);
    const base = {
      orderId: context.orderId, number: context.number, clientId: context.clientId, profileHash: context.profileHash,
      summary: { amount: context.amount, paymentStatus: context.paymentStatus, items: context.items.map(itemLabel), date: context.date,
        customer: customerSummary(context) }
    };
    if (context.status !== "Pending") return { ...base, verdict: "not_pending", issue: null, reasons: [`訂單狀態是 ${context.status ?? "未知"}`] };
    const free = amountOf(context.amount) <= 0;
    if (!free && context.paymentStatus !== "Paid") return { ...base, verdict: "unpaid", issue: null, reasons: ["帳單還沒付款"] };

    const problems: { issue: OrderIssue; reason: string }[] = [];
    // 升級、降級與變更配置選項（加備份、加端口等）是既有服務的異動，擁有者 2026-12-15 決定不需人工確認：
    // 只檢查付款與帳戶狀態；方案升降級另外確認目標方案是自動開通的產品。
    if (context.items.length && context.items.every(isChangeOrder)) {
      for (const item of context.items) {
        const target = upgradeTarget(item);
        if (!target) continue;
        const module = this.#moduleOf ? await this.#moduleOf(target) : null;
        if (module === null || !this.#autoModules.has(module)) {
          problems.push({ issue: "product", reason: `升降級的目標方案 ${target} 需要人工開通（${module === null ? "產品目錄找不到" : module || "沒有開通模組"}）` });
        }
      }
      if (context.client.status !== "Active" && context.client.status !== "Inactive") problems.push({ issue: "account", reason: `客戶帳戶狀態是 ${context.client.status ?? "未知"}` });
      if (!free && (context.invoice?.status !== "Paid" || amountOf(context.invoice?.balance) > 0)) problems.push({ issue: "payment", reason: "帳單還沒付清" });
      if (problems.length) return { ...base, verdict: "manual", issue: problems[0]!.issue, reasons: [...new Set(problems.map(problem => problem.reason))] };
      return { ...base, verdict: "accept", issue: null, reasons: ["既有服務的升級、降級或配置變更，已付款（或免費）"] };
    }
    // 產品：只有自動開通模組（Pterodactyl）的產品可以自動接受。
    for (const item of context.items) {
      const label = item.name ?? "（未知項目）";
      if (isChangeOrder(item)) continue;
      if (item.productId && this.#manualIds.has(item.productId)) problems.push({ issue: "product", reason: `${label} 指定由人工審核` });
      else if (item.module === null) problems.push({ issue: "product", reason: `${label} 在產品目錄找不到（可能是加購、網域或新產品）` });
      else if (!this.#autoModules.has(item.module)) problems.push({ issue: "product", reason: `${label} 需要人工開通（${item.module || "沒有開通模組"}）` });
    }
    if (!context.items.length) problems.push({ issue: "product", reason: "訂單沒有任何項目" });
    // 帳戶狀態：WHMCS 會把沒有啟用中服務的客戶自動改成 Inactive，第一次下單的新客戶也是，所以 Inactive 可以審。
    if (context.client.status !== "Active" && context.client.status !== "Inactive") problems.push({ issue: "account", reason: `客戶帳戶狀態是 ${context.client.status ?? "未知"}` });
    // 帳號資料完整性。
    const missing = REQUIRED_ADDRESS.filter(([key]) => !context.client[key]).map(([, label]) => label);
    if (!context.client.hasPhone) missing.push("電話");
    if (missing.length) problems.push({ issue: "profile", reason: `帳號資料缺少：${missing.join("、")}` });
    // 台灣客戶的姓名要填中文（擁有者 2026-12-15 規定）。
    const fullName = `${context.client.firstName ?? ""}${context.client.lastName ?? ""}`;
    if (/^tw$|^taiwan$|台灣|臺灣/iu.test((context.client.country ?? "").trim()) && fullName && !/\p{Script=Han}/u.test(fullName)) {
      problems.push({ issue: "profile", reason: "台灣客戶的姓名需要填中文" });
    }
    // 同一人多個帳號。
    const fields = [context.client.firstName, context.client.lastName, context.client.company, context.client.address1, context.client.address2,
      context.client.city, context.client.state, context.client.postcode];
    if (fields.some(field => !!field && (field.length > MAX_FIELD_LENGTH || SUSPICIOUS_FIELD.test(field)))) {
      problems.push({ issue: "other", reason: "姓名或地址欄位含有網址、符號或像指令的文字，需要人工確認" });
    }
    if (context.sameIpOtherClients > 0) problems.push({ issue: "duplicate", reason: `下單 IP 也出現在其他 ${context.sameIpOtherClients} 個帳號的訂單` });
    // 付款與金額。
    if (!free) {
      const invoice = context.invoice;
      if (!invoice) problems.push({ issue: "payment", reason: "找不到訂單的帳單" });
      else {
        if (invoice.status !== "Paid") problems.push({ issue: "payment", reason: `帳單狀態是 ${invoice.status ?? "未知"}` });
        if (amountOf(invoice.balance) > 0) problems.push({ issue: "payment", reason: `帳單還有未付餘額 ${invoice.balance}` });
        if (amountOf(invoice.paidAmount) + amountOf(invoice.credit) + 0.01 < amountOf(invoice.total)) problems.push({ issue: "payment", reason: `已付金額 ${invoice.paidAmount} 少於帳單總額 ${invoice.total}` });
      }
    } else if (context.promoCode) {
      problems.push({ issue: "payment", reason: `使用優惠碼 ${context.promoCode} 後金額為 0` });
    }
    if (problems.length) return { ...base, verdict: "manual", issue: problems[0]!.issue, reasons: [...new Set(problems.map(problem => problem.reason))] };

    if (!this.judge) return { ...base, verdict: "manual", issue: "other", reasons: ["沒有設定審核模型"] };
    const input: OrderJudgeInput = {
      name: [context.client.firstName, context.client.lastName].filter(Boolean).join(" "), company: context.client.company,
      address: { address1: context.client.address1, address2: context.client.address2, city: context.client.city, state: context.client.state,
        postcode: context.client.postcode, country: context.client.country },
      accountCreated: context.client.createdDate, emailVerified: context.client.emailVerified,
      items: context.items.map(itemLabel), amount: context.amount, paymentMethod: context.invoice?.paymentMethod ?? null, promoCode: context.promoCode
    };
    // 模型對邊界案例（例如姓名像暱稱）的判斷不穩定：連續兩次都說接受才算接受，否則採用要人工的那次。
    const first = await this.judge(input, signal);
    const verdict = first.decision === "accept" ? await this.judge(input, signal) : first;
    if (verdict.decision === "accept") return { ...base, verdict: "accept", issue: null, reasons: verdict.reasons.length ? verdict.reasons : ["所有檢查都通過"] };
    return { ...base, verdict: "manual", issue: verdict.category === "profile" ? "profile" : "other", reasons: verdict.reasons.length ? verdict.reasons : ["審核模型判斷需要人工確認"] };
  }
}
