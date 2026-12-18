/**
 * 服務異常警示（2026-12-18 擁有者要求）：代理從自己的 log 事件發現上游（WHMCS、面板、模型）或排程一直失敗時，
 * 在操作紀錄頻道發警示並提及訂單審核用的身分組；一段時間沒有再失敗就發恢復通知（不提及）。
 * 不偵測代理整個離線（擁有者決定）。警示內容只用安全的原因代碼，不放原始錯誤訊息。
 */
export interface HealthAlert {
  readonly kind: "down" | "recovered";
  readonly key: string;
  readonly label: string;
  readonly failures: number;
  readonly detail: string;
  readonly since: number;
}

export interface HealthOptions {
  /** 多久內失敗幾次算異常（預設 10 分鐘內 5 次）。 */
  readonly windowMs?: number;
  readonly threshold?: number;
  /** 同一種異常多久內只發一次警示（預設 30 分鐘）。 */
  readonly cooldownMs?: number;
  /** 發過警示後多久沒有再失敗算恢復（預設 10 分鐘）。 */
  readonly recoverMs?: number;
  readonly now?: () => number;
}

interface Failure { readonly at: number; readonly detail: string }

/** 把 log 事件歸類成「哪個服務失敗」；不算異常的回傳 null。 */
export function classifyFailure(event: Record<string, unknown>): { key: string; label: string; detail: string } | null {
  const cause = (event.cause && typeof event.cause === "object" ? event.cause : {}) as Record<string, unknown>;
  const reason = typeof cause.reason === "string" ? cause.reason : "";
  const status = typeof cause.httpStatus === "number" ? cause.httpStatus : null;
  const detail = [reason && `原因 ${reason}`, status && `HTTP ${status}`, typeof cause.errorName === "string" && cause.errorName, typeof cause.errorCode === "string" && cause.errorCode]
    .filter(Boolean).join("、");
  switch (event.event) {
    case "tool_failure": {
      if (event.code !== "UPSTREAM_UNAVAILABLE") return null;
      const provider = /目前無法使用(.+)$/u.exec(typeof event.error === "string" ? event.error : "")?.[1]?.trim() ?? "上游服務";
      // 檔案與日誌：路徑打錯（面板回 404／500）或檔案太大是個別請求的問題，不是服務異常。
      if (/檔案|日誌/u.test(provider) && (reason === "response" || status === 404 || status === 500)) return null;
      const label = /客戶身分|帳單|託管服務|帳戶|訂單|產品/u.test(provider) ? `WHMCS（${provider}）` : /伺服器|檔案|日誌/u.test(provider) ? `遊戲面板（${provider}）` : provider;
      return { key: `upstream:${provider}`, label, detail };
    }
    case "agent_failed": return { key: "model", label: "AI 模型（回覆客戶時失敗）", detail: "" };
    case "close_sweep_failed": return { key: "close_sweep", label: "結單巡查排程", detail: "" };
    case "order_review_sweep_failed": return { key: "order_sweep", label: "訂單審核巡查排程", detail: "" };
    case "public_agent_failed": return { key: "public_agent", label: "公開頻道代理啟動", detail: "" };
    default: return null;
  }
}

/** 依 log 事件判斷要不要發警示或恢復通知。 */
export class HealthMonitor {
  readonly #failures = new Map<string, Failure[]>();
  readonly #alerted = new Map<string, { at: number; label: string; failures: number }>();
  readonly #lastAlert = new Map<string, number>();
  readonly #options: Required<Omit<HealthOptions, "now">> & { now: () => number };

  constructor(readonly send: (alert: HealthAlert) => Promise<void>, options: HealthOptions = {}) {
    this.#options = { windowMs: options.windowMs ?? 10 * 60_000, threshold: options.threshold ?? 5, cooldownMs: options.cooldownMs ?? 30 * 60_000,
      recoverMs: options.recoverMs ?? 10 * 60_000, now: options.now ?? Date.now };
  }

  /** 每個 log 事件都丟進來；啟動失敗這類只發生一次的事件門檻是 1。 */
  observe(event: Record<string, unknown>): void {
    const failure = classifyFailure(event);
    if (!failure) return;
    const now = this.#options.now();
    const list = (this.#failures.get(failure.key) ?? []).filter(item => now - item.at <= this.#options.windowMs);
    list.push({ at: now, detail: failure.detail });
    this.#failures.set(failure.key, list);
    const threshold = failure.key === "public_agent" ? 1 : this.#options.threshold;
    const alerted = this.#alerted.get(failure.key);
    if (alerted) { alerted.failures++; return; }
    if (list.length < threshold) return;
    const lastAlert = this.#lastAlert.get(failure.key);
    if (lastAlert !== undefined && now - lastAlert < this.#options.cooldownMs) return;
    this.#alerted.set(failure.key, { at: now, label: failure.label, failures: list.length });
    this.#lastAlert.set(failure.key, now);
    const details = [...new Set(list.map(item => item.detail).filter(Boolean))].slice(0, 3).join("；");
    void this.send({ kind: "down", key: failure.key, label: failure.label, failures: list.length, detail: details, since: list[0]!.at }).catch(() => undefined);
  }

  /** 定期呼叫：發過警示的服務超過 recoverMs 沒再失敗就發恢復通知。 */
  check(): void {
    const now = this.#options.now();
    for (const [key, alerted] of this.#alerted) {
      const last = this.#failures.get(key)?.at(-1)?.at ?? alerted.at;
      if (now - last < this.#options.recoverMs) continue;
      this.#alerted.delete(key);
      this.#failures.delete(key);
      void this.send({ kind: "recovered", key, label: alerted.label, failures: alerted.failures, detail: "", since: alerted.at }).catch(() => undefined);
    }
  }
}
