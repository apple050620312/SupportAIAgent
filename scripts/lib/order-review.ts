import type { AgentStore, OrderReviewRecord } from "@support-ai-agent/store";
import { reminderDueMinutes } from "@support-ai-agent/agent";
import { ORDER_RULES_VERSION, type OrderReviewResult, type OrderReviewService } from "../../apps/support-core/dist/src/services/order-review-service.js";

/**
 * 訂單全自動審核的巡查（2026-12-15 擁有者決定）：
 * - suggest：AI 審每張已付款訂單，把建議貼在核准頻道，由客服決定；記錄客服實際的決定，用來統計一致率。
 * - auto：可自動接受的訂單直接接受並開通；帳號資料不完整的寄「更新帳戶資訊」信；其他交給客服。
 * 未付款的訂單不通知，付款後再審。等人工的訂單比照問真人提醒（15／60／180 分鐘，之後每天）。
 */
export type OrderReviewMode = "off" | "suggest" | "auto";

export interface OrderNotifier {
  /** 貼出（或提醒時重新貼出）審核卡；同一張訂單只保留最新一則。 */
  postReview(review: OrderReviewRecord, options: { readonly emailButton: boolean; readonly reminder: boolean }): Promise<void>;
  autoAccepted(review: OrderReviewRecord): Promise<void>;
  /** 其他要記在操作紀錄頻道的訂單動作（客服接受、寄出更新帳戶資訊信、自動接受失敗）。 */
  activity(review: OrderReviewRecord, header: string, detail?: string): Promise<void>;
  /** 刪掉這張訂單的審核卡（訂單不需要人看了）。 */
  clear(orderId: string): Promise<void>;
}

/** 審核卡按鈕的動作（Discord 介接呼叫）。 */
export interface OrderButtonActions {
  accept(orderId: string, staffId: string): Promise<string>;
  sendProfileEmail(orderId: string, staffId: string): Promise<string>;
}

type Log = (entry: Record<string, unknown>) => void;

/** WHMCS 錯誤的可讀說明（HTTP 狀態與 WHMCS 回傳的訊息，不含憑證）。 */
export function whmcsErrorText(error: unknown): string {
  if (!(error instanceof Error)) return "未知錯誤";
  const detail = (error as { detail?: unknown }).detail;
  const status = (error as { httpStatus?: unknown }).httpStatus;
  return [error.message, typeof status === "number" ? `HTTP ${status}` : "", typeof detail === "string" ? detail : ""].filter(Boolean).join("：").slice(0, 300);
}

/** 客戶更新帳號資料後多久重審一次（資料雜湊改變才真的重審）。 */
/** 已審核、還沒處理的訂單多久檢查一次客戶有沒有改過資料（只讀 WHMCS，不呼叫審核模型）。 */
const PROFILE_CHECK_MS = 10 * 60_000;
/** 同一張訂單因客戶改資料而重審的上限（避免客戶一直改資料讓審核模型重判到接受為止）。 */
const MAX_PROFILE_RECHECKS = 3;

export class OrderReviewRunner {
  #running = false;
  readonly #profileChecked = new Map<string, number>();

  constructor(private readonly deps: {
    readonly service: OrderReviewService; readonly store: AgentStore; readonly notifier: OrderNotifier; readonly log: Log;
    readonly mode: Exclude<OrderReviewMode, "off">; readonly allowWrites: boolean; readonly emailTemplate: string | null;
    /** 只審這幾天內建立的訂單（預設 14）；更舊的待審訂單視為積壓，不貼卡。 */
    readonly maxAgeDays?: number;
    readonly now?: () => number;
  }) {}

  get #auto(): boolean { return this.deps.mode === "auto" && this.deps.allowWrites; }
  #now(): number { return (this.deps.now ?? Date.now)(); }

  /** 巡查一次（同時只跑一輪）。 */
  async sweep(): Promise<{ reviewed: number; accepted: number; outcomes: number }> {
    if (this.#running) return { reviewed: 0, accepted: 0, outcomes: 0 };
    this.#running = true;
    try {
      const { service, store } = this.deps;
      const pending = await service.pendingOrders();
      const pendingIds = new Set(pending.map(order => order.orderId));
      let reviewed = 0;
      let accepted = 0;
      const oldest = this.#now() - (this.deps.maxAgeDays ?? 30) * 86_400_000;
      for (const order of pending) {
        const created = order.date ? Date.parse(order.date.replace(" ", "T") + "+08:00") : Number.NaN;
        if (Number.isFinite(created) && created < oldest) continue;
        const existing = store.getOrderReview(order.orderId);
        if (existing?.outcome) continue;
        const paidNow = existing?.verdict === "unpaid" && (order.paymentStatus === "Paid" || Number.parseFloat(order.amount ?? "0") <= 0);
        const rulesChanged = !!existing && existing.rulesVersion < ORDER_RULES_VERSION;
        // 從建議模式切到全自動：還沒處理的訂單照新模式重審（通過的直接接受，審核卡換成新格式）。
        const modeChanged = !!existing && existing.mode !== (this.#auto ? "auto" : "suggest");
        // 客戶審核後改過帳號資料（姓名、地址、電話、email）就重審；沒付款的等付款時重審就好。
        let profileChanged = false;
        const rechecks = existing ? store.eventsFor(`order:${order.orderId}`).filter(event => event.type === "order_profile_rechecked").length : 0;
        if (existing && !paidNow && !rulesChanged && !modeChanged && existing.verdict !== "unpaid" && rechecks < MAX_PROFILE_RECHECKS
          && this.#profileCheckDue(order.orderId)) {
          const hash = await service.profileHash(order.orderId).catch(() => null);
          profileChanged = hash !== null && hash !== existing.profileHash;
        }
        if (existing && !paidNow && !profileChanged && !rulesChanged && !modeChanged) continue;
        const result = await service.review(order.orderId, AbortSignal.timeout(90_000)).catch((error: unknown) => {
          this.deps.log({ event: "order_review_failed", orderId: order.orderId, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
          return null;
        });
        if (!result || result.verdict === "not_pending") continue;
        let reviewedResult = result;
        if (profileChanged && existing) {
          store.logEvent("order_profile_rechecked", `order:${order.orderId}`, { orderId: order.orderId, previousIssue: existing.issue });
          this.deps.log({ event: "order_profile_changed", orderId: order.orderId });
          // 只有一直都是因帳號資料轉人工的訂單，改好資料後才能自動接受。看整張訂單的重審歷史（不只最新一筆），
          // 曾經因其他原因（同一人多帳號、金額異常等）轉人工的，客戶怎麼改資料都維持人工審核。
          const history = store.eventsFor(`order:${order.orderId}`).filter(event => event.type === "order_profile_rechecked")
            .map(event => event.data?.previousIssue);
          const sticky = [...history, existing.verdict === "manual" ? existing.issue : null]
            .find((issue): issue is string => typeof issue === "string" && issue !== "profile");
          if (sticky && result.verdict !== "unpaid") {
            reviewedResult = { ...result, verdict: "manual", issue: sticky as OrderReviewResult["issue"],
              reasons: [...result.reasons, `這張訂單曾因「${sticky}」類問題轉人工，客戶改過資料後仍需人工確認`] };
          }
        }
        reviewed++;
        if (await this.#handle(reviewedResult)) accepted++;
      }
      const outcomes = await this.#trackOpen(pendingIds);
      return { reviewed, accepted, outcomes };
    } finally {
      this.#running = false;
    }
  }

  /** 儲存審核結果並依模式處理；回傳是否自動接受了。 */
  async #handle(result: OrderReviewResult): Promise<boolean> {
    const { store, notifier, log, emailTemplate } = this.deps;
    const verdict = result.verdict === "accept" ? "accept" : result.verdict === "unpaid" ? "unpaid" : "manual";
    let record = store.saveOrderReview({ orderId: result.orderId, clientId: result.clientId, number: result.number, verdict, issue: result.issue,
      reasons: result.reasons, summary: result.summary, mode: this.#auto ? "auto" : "suggest", profileHash: result.profileHash, rulesVersion: ORDER_RULES_VERSION });
    store.logEvent("order_reviewed", null, { orderId: result.orderId, verdict, issue: result.issue, mode: record.mode });
    log({ event: "order_reviewed", orderId: result.orderId, verdict, issue: result.issue, mode: record.mode });
    if (verdict === "unpaid") {
      await notifier.clear(result.orderId).catch(() => undefined);
      return false;
    }
    if (verdict === "accept" && this.#auto) {
      try {
        await this.#accept(result.orderId);
        store.setOrderOutcome(result.orderId, "accepted_by_ai", "ai");
        store.logEvent("order_auto_accepted", null, { orderId: result.orderId });
        await notifier.autoAccepted(store.getOrderReview(result.orderId)!).catch(() => undefined);
        return true;
      } catch (error) {
        log({ event: "order_accept_failed", orderId: result.orderId, error: whmcsErrorText(error) });
        await notifier.activity(record, "❌ **AI 自動接受訂單失敗，已轉人工審核**", `**WHMCS 回報：**${whmcsErrorText(error).slice(0, 300)}`).catch(() => undefined);
        record = store.saveOrderReview({ ...record, verdict: "manual", issue: "other", reasons: [...record.reasons, "自動接受失敗，請人工處理"], rulesVersion: ORDER_RULES_VERSION });
      }
    }
    if (record.issue === "profile" && this.#auto && emailTemplate && record.emailSentAt === null) {
      await this.sendProfileEmail(result.orderId).catch((error: unknown) =>
        log({ event: "order_email_failed", orderId: result.orderId, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
      record = store.getOrderReview(result.orderId)!;
    }
    await notifier.postReview(record, { emailButton: this.#emailButton(record), reminder: false }).catch((error: unknown) =>
      log({ event: "order_notify_failed", orderId: result.orderId, error: error instanceof Error ? error.message : String(error) }));
    return false;
  }

  /** 每張訂單每 PROFILE_CHECK_MS 才檢查一次資料有沒有改（巡查每 5 分鐘一次）。 */
  #profileCheckDue(orderId: string): boolean {
    const last = this.#profileChecked.get(orderId) ?? 0;
    if (this.#now() - last < PROFILE_CHECK_MS) return false;
    this.#profileChecked.set(orderId, this.#now());
    return true;
  }

  #emailButton(record: OrderReviewRecord): boolean {
    return record.issue === "profile" && !!this.deps.emailTemplate && record.emailSentAt === null;
  }

  /** 已審過、還沒有結果的訂單：還在 Pending 的照時程提醒；不在 Pending 清單的查實際結果。 */
  async #trackOpen(pendingIds: ReadonlySet<string>): Promise<number> {
    const { store, service, notifier, log } = this.deps;
    let outcomes = 0;
    for (const review of store.openOrderReviews()) {
      if (pendingIds.has(review.orderId)) {
        if (review.verdict === "unpaid") continue;
        const waited = Math.floor((this.#now() - review.reviewedAt) / 60_000);
        if (waited < reminderDueMinutes(false, review.reminders)) continue;
        store.markOrderReminded(review.orderId);
        await notifier.postReview(store.getOrderReview(review.orderId)!, { emailButton: this.#emailButton(review), reminder: true }).catch(() => undefined);
        continue;
      }
      const status = await service.orderStatus(review.orderId).catch(() => undefined);
      if (status === undefined || status === "Pending") continue;
      const outcome = status === "Active" || status === "Completed" ? "accepted" : status === "Cancelled" ? "cancelled" : status === "Fraud" ? "fraud" : "other";
      store.setOrderOutcome(review.orderId, outcome, "whmcs");
      store.logEvent("order_outcome", null, { orderId: review.orderId, outcome, verdict: review.verdict, mode: review.mode });
      log({ event: "order_outcome", orderId: review.orderId, outcome, verdict: review.verdict });
      outcomes++;
    }
    return outcomes;
  }

  /**
   * 接受訂單。WHMCS 有時已經接受並開通，卻回傳錯誤（例如開通模組回報警告或連線中斷）：
   * 失敗時重查訂單狀態，已經不是 Pending 就當作成功，並附上 WHMCS 的說明。
   */
  async #accept(orderId: string): Promise<{ status: string | null; warning: string | null }> {
    try {
      const result = await this.deps.service.accept(orderId);
      return { status: result.status, warning: null };
    } catch (error) {
      const status = await this.deps.service.orderStatus(orderId).catch(() => null);
      const warning = whmcsErrorText(error);
      this.deps.log({ event: "order_accept_error", orderId, status, error: warning });
      if (status && status !== "Pending") return { status, warning };
      throw new Error(warning);
    }
  }

  /** 客服按「接受訂單」。 */
  async acceptByStaff(orderId: string, staffId: string): Promise<string> {
    const result = await this.#accept(orderId);
    this.deps.store.setOrderOutcome(orderId, "accepted", staffId);
    this.deps.store.logEvent("order_outcome", null, { orderId, outcome: "accepted", by: "button" });
    await this.deps.notifier.clear(orderId).catch(() => undefined);
    const review = this.deps.store.getOrderReview(orderId);
    if (review) await this.deps.notifier.activity(review, `✅ **客服接受訂單並開通**（<@${staffId}>）`,
      result.warning ? `**WHMCS 回報：**${result.warning.slice(0, 300)}` : undefined).catch(() => undefined);
    return `訂單已接受，目前狀態：${result.status ?? "未知"}${result.warning ? `\n-# WHMCS 回報：${result.warning}（訂單已經不是待處理，請到後台確認服務有開通）` : ""}`;
  }

  /** 寄「更新帳戶資訊」信（同一張訂單只寄一次）。 */
  async sendProfileEmail(orderId: string, by?: string): Promise<string> {
    const { store, service, emailTemplate } = this.deps;
    if (!emailTemplate) return "沒有設定「更新帳戶資訊」信件範本（ORDER_PROFILE_EMAIL_TEMPLATE）。";
    const review = store.getOrderReview(orderId);
    if (review?.emailSentAt) return "這張訂單已經寄過更新帳戶資訊信。";
    await service.sendTemplateEmail(orderId, emailTemplate);
    store.markOrderEmailSent(orderId);
    store.logEvent("order_profile_email_sent", null, { orderId });
    const sent = store.getOrderReview(orderId);
    if (sent) await this.deps.notifier.activity(sent, `📧 **已寄出「${emailTemplate}」信**${by ? `（<@${by}>）` : "（AI 自動寄出）"}`).catch(() => undefined);
    return "已寄出「更新帳戶資訊」信。客戶更新資料後，AI 會自動重新審核。";
  }
}
