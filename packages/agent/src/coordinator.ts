import type { ActionRecord, AgentStore, KnowledgeEntry, NewTicket, RelayRecord, TicketRecord, TranscriptMessage } from "@support-ai-agent/store";
import type { SupportAgent } from "./agent.js";
import { LOW_RISK_ACTIONS, type AgentDecision, type CustomerTools, type KnowledgeRetriever, type ServerActionKind } from "./types.js";

/** 把代理要說的話送到客戶面前（正式模式）或審閱討論串（測試模式）。 */
export interface TicketDelivery {
  /** 正式模式：發到客服單頻道，回傳第一則訊息 ID。 */
  sendToCustomer(ticket: TicketRecord, text: string): Promise<string>;
  /** 測試模式：貼到私人審閱討論串並附回饋按鈕，回傳訊息 ID。 */
  postPreview(ticket: TicketRecord, preview: { kind: "reply" | "notice" | "handoff" | "action"; text: string; note?: string }): Promise<string>;
  /** 低風險操作的確認按鈕（正式模式給客戶按；測試模式貼在審閱討論串）。 */
  postActionConfirmation(ticket: TicketRecord, action: ActionRecord): Promise<void>;
  showTyping?(ticket: TicketRecord): Promise<void>;
}

/** 內部管理頻道。 */
export interface StaffChannel {
  askStaff(ticket: TicketRecord, relay: RelayRecord): Promise<string | undefined>;
  notifyHandoff(ticket: TicketRecord, summary: string): Promise<void>;
  requestApproval(ticket: TicketRecord, action: ActionRecord): Promise<void>;
}

export interface ActionExecutor {
  /** 實際執行（只在正式模式呼叫）；回傳給代理與客服看的結果摘要。失敗時丟出錯誤。 */
  execute(ticket: TicketRecord, action: ActionRecord): Promise<string>;
}

export interface Learner {
  fromStaffAnswer(ticket: TicketRecord, relay: RelayRecord): Promise<KnowledgeEntry | null>;
  fromCorrection(ticket: TicketRecord, input: { messageId: string; agentMessage: string; correction: string; reason: string | null; transcript: readonly TranscriptMessage[] }):
    Promise<KnowledgeEntry | null>;
  fromClosedTicket(ticket: TicketRecord, transcript: readonly TranscriptMessage[]): Promise<KnowledgeEntry | null>;
}

export interface CoordinatorDependencies {
  readonly store: AgentStore;
  readonly agent: Pick<SupportAgent, "run">;
  readonly knowledge: KnowledgeRetriever;
  readonly delivery: TicketDelivery;
  readonly staff: StaffChannel;
  readonly executor?: ActionExecutor;
  readonly learner?: Learner;
  /** 依客服單建立綁定已驗證客戶的帳戶工具；無法建立時回傳原因。 */
  readonly tools: (ticket: TicketRecord) => Promise<{ tools: CustomerTools | null; unavailableReason?: string }>;
  /** 開單問候摘要：唯讀查詢客戶的服務與帳單，組成一則問候；查不到時回傳 null。 */
  readonly greeting?: (ticket: TicketRecord, displayName?: string) => Promise<string | null>;
  /** 客戶連續訊息的靜默合併時間。 */
  readonly quietMs?: number;
  readonly log?: (event: Record<string, unknown>) => void;
}

export type ActionActor = { readonly kind: "customer" | "staff"; readonly id: string };

const ACTIVE_STATES = new Set(["AI_ACTIVE", "WAITING_STAFF", "WAITING_APPROVAL"]);
const FALLBACK_NOTICE = "我這邊處理時遇到一點狀況，已經請同事接手，會盡快回覆你。";

/** 客服單協調器：狀態機、合併訊息、執行代理並套用它的決定。與 Discord 無關，可離線測試。 */
export class TicketCoordinator {
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #queues = new Map<string, Promise<void>>();
  #disposed = false;

  constructor(private readonly deps: CoordinatorDependencies) {}

  get store(): AgentStore { return this.deps.store; }

  #log(event: Record<string, unknown>): void {
    try { this.deps.log?.(event); } catch { /* 日誌失敗不影響客服單 */ }
  }

  /** 依頻道序列化；同一張客服單的事件依序處理。 */
  #enqueue(channelId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(channelId) ?? Promise.resolve();
    const next = previous.then(work, work).catch(error => {
      this.#log({ event: "agent_error", channelId, error: error instanceof Error ? error.message : String(error) });
    });
    this.#queues.set(channelId, next);
    void next.finally(() => { if (this.#queues.get(channelId) === next) this.#queues.delete(channelId); });
    return next;
  }

  /** 等待目前排程中的工作（測試與關機用）。 */
  async idle(): Promise<void> {
    while (this.#queues.size || this.#timers.size) {
      for (const [channelId, timer] of this.#timers) {
        clearTimeout(timer);
        this.#timers.delete(channelId);
        void this.#enqueue(channelId, () => this.#runTurn(channelId, {}));
      }
      await Promise.all([...this.#queues.values()]);
    }
  }

  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  /** 納入客服單。greet 只用於剛開的新單（重啟補登的舊單不問候）。 */
  openTicket(ticket: NewTicket, options: { greet?: { displayName?: string } } = {}): TicketRecord {
    const existing = this.deps.store.getTicket(ticket.channelId);
    if (existing) return existing;
    const opened = this.deps.store.openTicket(ticket);
    this.deps.store.logEvent("ticket_opened", ticket.channelId, { mode: ticket.mode, category: ticket.categoryLabel ?? null });
    if (options.greet && this.deps.greeting) {
      // 排在同一張單的佇列最前面：客戶第一則訊息的回覆會在問候之後，代理也能從逐字稿看到查到的資料。
      void this.#enqueue(ticket.channelId, () => this.#greet(ticket.channelId, options.greet?.displayName));
    }
    return opened;
  }

  async #greet(channelId: string, displayName: string | undefined): Promise<void> {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || ticket.state === "CLOSED") return;
    const text = await this.deps.greeting!(ticket, displayName).catch(() => null);
    const current = this.deps.store.getTicket(channelId);
    // 查詢期間客服已接手或單已關閉就不發。
    if (!text || !current || current.state !== "AI_ACTIVE") return;
    // 逐字稿裡排在開單時間：客戶若在查詢期間先發言，代理仍會把客戶訊息當成最新一則來回覆。
    const first = this.deps.store.transcript(channelId)[0];
    const at = Math.min(current.createdAt, first ? first.createdAt - 1 : Number.POSITIVE_INFINITY);
    await this.#deliver(current, "notice", text, "開單問候摘要（自動查詢的帳戶資料）", at);
    this.#log({ event: "ticket_greeted", channelId });
  }

  /** 客戶訊息：記入逐字稿，靜默一段時間後合併處理。 */
  customerMessage(message: { channelId: string; messageId: string; authorId: string; content: string; createdAt?: number; images?: readonly string[] }): boolean {
    const ticket = this.deps.store.getTicket(message.channelId);
    if (!ticket || ticket.customerId !== message.authorId || ticket.state === "CLOSED") return false;
    const images = (message.images ?? []).slice(0, 8);
    const content = message.content.trim().slice(0, 4_000) || (images.length ? "（客戶傳了圖片）" : "");
    if (!content) return false;
    const added = this.deps.store.appendMessage({ id: message.messageId, channelId: message.channelId, role: "customer",
      authorId: message.authorId, content, delivered: true, ...(message.createdAt ? { createdAt: message.createdAt } : {}),
      ...(images.length ? { images } : {}) });
    if (!added || !ACTIVE_STATES.has(ticket.state)) return added;
    this.#schedule(message.channelId);
    return true;
  }

  #schedule(channelId: string): void {
    if (this.#disposed) return;
    clearTimeout(this.#timers.get(channelId));
    this.#timers.set(channelId, setTimeout(() => {
      this.#timers.delete(channelId);
      void this.#enqueue(channelId, () => this.#runTurn(channelId, {}));
    }, this.deps.quietMs ?? 8_000));
  }

  /** 真人客服在客服單發言：代理讓出，直到客服交還。 */
  staffMessage(message: { channelId: string; messageId: string; authorId: string; content: string; createdAt?: number }): void {
    const ticket = this.deps.store.getTicket(message.channelId);
    if (!ticket || ticket.state === "CLOSED") return;
    this.deps.store.appendMessage({ id: message.messageId, channelId: message.channelId, role: "staff", authorId: message.authorId,
      content: message.content.trim().slice(0, 4_000), delivered: true, ...(message.createdAt ? { createdAt: message.createdAt } : {}) });
    clearTimeout(this.#timers.get(message.channelId));
    this.#timers.delete(message.channelId);
    if (ticket.state !== "HUMAN") {
      this.deps.store.updateTicket(message.channelId, { state: "HUMAN" });
      this.deps.store.logEvent("human_takeover", message.channelId, { staffId: message.authorId });
    }
  }

  /** 客服把客服單交還給 AI；若客戶最後一則訊息還沒有人回，立即處理。 */
  returnToAi(channelId: string, staffId: string): Promise<boolean> {
    let changed = false;
    return this.#enqueue(channelId, async () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || ticket.state !== "HUMAN") return;
      changed = !!this.deps.store.updateTicket(channelId, { state: "AI_ACTIVE" }, ticket.revision);
      if (!changed) return;
      this.deps.store.logEvent("returned_to_ai", channelId, { staffId });
      const last = this.deps.store.transcript(channelId, 1)[0];
      if (last?.role === "customer") await this.#runTurn(channelId, {});
    }).then(() => changed);
  }

  /** 真人回答了代理的問題：學習並讓代理續答客戶。 */
  relayAnswered(relayId: string, answer: string, staffId: string): Promise<RelayRecord | null> {
    const relay = this.deps.store.getRelay(relayId);
    if (!relay) return Promise.resolve(null);
    let answered: RelayRecord | null = null;
    return this.#enqueue(relay.channelId, async () => {
      answered = this.deps.store.answerRelay(relayId, answer.trim(), staffId);
      if (!answered) return;
      this.deps.store.logEvent("staff_answered", relay.channelId, { relayId });
      const ticket = this.deps.store.getTicket(relay.channelId);
      if (!ticket) return;
      void this.#learn(() => this.deps.learner?.fromStaffAnswer(ticket, answered!));
      if (ticket.state === "WAITING_STAFF" && !this.deps.store.openRelays(relay.channelId).length) {
        this.deps.store.updateTicket(relay.channelId, { state: "AI_ACTIVE" }, ticket.revision);
      }
      await this.#runTurn(relay.channelId, { staffAnswer: { question: answered.question, answer: answered.answer! } });
    }).then(() => answered);
  }

  /** 操作的確認或核准。低風險由客戶（測試模式由客服代按）確認；高風險只接受客服。 */
  actionDecision(actionId: string, approve: boolean, actor: ActionActor): Promise<{ ok: boolean; message: string }> {
    const action = this.deps.store.getAction(actionId);
    if (!action) return Promise.resolve({ ok: false, message: "找不到這個操作。" });
    let outcome = { ok: false, message: "這個操作已經處理過或已失效。" };
    return this.#enqueue(action.channelId, async () => {
      const ticket = this.deps.store.getTicket(action.channelId);
      const current = this.deps.store.getAction(actionId);
      if (!ticket || !current || !["pending_customer", "pending_staff"].includes(current.status)) return;
      if (current.status === "pending_customer") {
        const allowed = actor.kind === "customer" ? actor.id === ticket.customerId : ticket.mode === "test";
        if (!allowed) { outcome = { ok: false, message: "只有客服單的客戶可以確認這個操作。" }; return; }
      } else if (actor.kind !== "staff") {
        outcome = { ok: false, message: "這個操作需要客服人員核准。" };
        return;
      }
      if (ticket.state === "HUMAN" || ticket.state === "CLOSED") {
        this.deps.store.transitionAction(actionId, [current.status], "expired");
        outcome = { ok: false, message: "客服單已由真人接手或已關閉，操作已失效。" };
        return;
      }
      if (!approve) {
        this.deps.store.transitionAction(actionId, [current.status], "rejected", { decidedBy: actor.id });
        this.deps.store.logEvent("action_rejected", ticket.channelId, { actionId, kind: current.kind });
        this.#releaseApproval(ticket);
        outcome = { ok: true, message: "已取消這個操作。" };
        await this.#runTurn(ticket.channelId, { systemNote: `${actor.kind === "customer" ? "客戶" : "客服"}拒絕了操作「${current.kind}」。請告知客戶並提供其他做法。` });
        return;
      }
      const approved = this.deps.store.transitionAction(actionId, [current.status], "approved", { decidedBy: actor.id });
      if (!approved) return;
      let note: string;
      if (ticket.mode === "test" || !this.deps.executor) {
        this.deps.store.transitionAction(actionId, ["approved"], "simulated", { result: "測試模式：未實際執行" });
        note = `操作「${current.kind}」已確認（測試模式，未實際執行，請當作已成功繼續回覆）。`;
      } else {
        try {
          const result = await this.deps.executor.execute(ticket, approved);
          this.deps.store.transitionAction(actionId, ["approved"], "executed", { result });
          note = `操作「${current.kind}」已執行。結果：${result}`;
        } catch (error) {
          const message = error instanceof Error ? error.message : "執行失敗";
          this.deps.store.transitionAction(actionId, ["approved"], "failed", { result: message });
          note = `操作「${current.kind}」執行失敗：${message}。不要重試同一個操作；說明情況並決定下一步。`;
        }
      }
      this.deps.store.logEvent("action_executed", ticket.channelId, { actionId, kind: current.kind, mode: ticket.mode });
      this.#releaseApproval(ticket);
      outcome = { ok: true, message: "已確認，正在處理。" };
      await this.#runTurn(ticket.channelId, { systemNote: note });
    }).then(() => outcome);
  }

  #releaseApproval(ticket: TicketRecord): void {
    const fresh = this.deps.store.getTicket(ticket.channelId);
    if (fresh?.state === "WAITING_APPROVAL" && !this.deps.store.pendingActions(ticket.channelId).some(action => action.status === "pending_staff")) {
      this.deps.store.updateTicket(ticket.channelId, { state: "AI_ACTIVE" }, fresh.revision);
    }
  }

  /** 測試模式的回饋；「不好」附正確回覆時拿來學習。 */
  feedback(input: { channelId: string; messageId: string; rating: "good" | "bad"; reason: string | null; correction: string | null; staffId: string }): boolean {
    const ticket = this.deps.store.getTicket(input.channelId);
    if (!ticket) return false;
    const record = this.deps.store.addFeedback(input);
    if (!record) return false;
    const correction = input.correction?.trim();
    if (input.rating === "bad" && correction) {
      const transcript = this.deps.store.transcript(input.channelId);
      const agentMessage = transcript.find(message => message.id === input.messageId)?.content ?? "";
      void this.#learn(() => this.deps.learner?.fromCorrection(ticket, { messageId: input.messageId, agentMessage, correction, reason: input.reason, transcript }));
    }
    return true;
  }

  /** 客服單關閉：停止一切待處理事項並從整段對話學習。 */
  closeTicket(channelId: string): Promise<void> {
    clearTimeout(this.#timers.get(channelId));
    this.#timers.delete(channelId);
    return this.#enqueue(channelId, async () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || ticket.state === "CLOSED") return;
      const closed = this.deps.store.updateTicket(channelId, { state: "CLOSED" });
      this.deps.store.expireActions(channelId);
      this.deps.store.cancelRelays(channelId);
      this.deps.store.logEvent("ticket_closed", channelId);
      if (closed) {
        const transcript = this.deps.store.transcript(channelId, 120);
        await this.#learn(() => this.deps.learner?.fromClosedTicket(closed, transcript));
      }
    });
  }

  /** 主程式重啟後，補處理客戶最後一則還沒被回應的訊息。 */
  resume(channelId: string): void {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || !ACTIVE_STATES.has(ticket.state) || ticket.state !== "AI_ACTIVE") return;
    if (this.deps.store.transcript(channelId, 1)[0]?.role === "customer") this.#schedule(channelId);
  }

  async #learn(work: () => Promise<KnowledgeEntry | null> | undefined): Promise<void> {
    try {
      const entry = await work();
      if (entry) this.#log({ event: "learned", knowledgeId: entry.id, kind: entry.kind, status: entry.status });
    } catch (error) {
      this.#log({ event: "learn_failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

  async #runTurn(channelId: string, extra: { staffAnswer?: { question: string; answer: string }; systemNote?: string }): Promise<void> {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || !ACTIVE_STATES.has(ticket.state)) return;
    const transcript = this.deps.store.transcript(channelId);
    if (!extra.staffAnswer && !extra.systemNote && transcript.at(-1)?.role !== "customer") return;
    if (ticket.mode === "live") void this.deps.delivery.showTyping?.(ticket).catch(() => undefined);
    let account: Awaited<ReturnType<CoordinatorDependencies["tools"]>>;
    try { account = await this.deps.tools(ticket); }
    catch { account = { tools: null, unavailableReason: "帳戶系統暫時無法連線" }; }
    const startedAt = Date.now();
    let result;
    try {
      result = await this.deps.agent.run({
        ticket, transcript, tools: account.tools, knowledge: this.deps.knowledge,
        ...(extra.staffAnswer ? { staffAnswer: extra.staffAnswer } : {}),
        ...(extra.systemNote ? { systemNote: extra.systemNote } : {}),
        ...(account.unavailableReason ? { accountUnavailableReason: account.unavailableReason } : {})
      });
    } catch (error) {
      this.#log({ event: "agent_failed", channelId, error: error instanceof Error ? error.message : String(error) });
      await this.#apply(ticket, { type: "handoff", summary: "AI 處理這張客服單時發生錯誤，請接手。", customerNotice: FALLBACK_NOTICE });
      return;
    }
    const current = this.deps.store.getTicket(channelId);
    // 代理思考期間被真人接手或關閉：丟棄這次結果。
    if (!current || current.revision !== ticket.revision) {
      this.#log({ event: "turn_discarded", channelId, reason: "ticket_changed" });
      return;
    }
    this.deps.store.logEvent("turn", channelId, {
      decision: result.decision.type, tools: result.toolCalls.map(call => `${call.name}${call.ok ? "" : "!"}`),
      knowledge: result.passages.map(passage => passage.ref), rewrites: result.rewrites, ms: Date.now() - startedAt
    });
    await this.#apply(current, result.decision);
  }

  async #deliver(ticket: TicketRecord, kind: "reply" | "notice" | "handoff" | "action", text: string, note?: string, createdAt?: number): Promise<void> {
    const at = createdAt === undefined ? {} : { createdAt };
    if (ticket.mode === "live") {
      const id = await this.deps.delivery.sendToCustomer(ticket, text);
      this.deps.store.appendMessage({ id, channelId: ticket.channelId, role: "agent", authorId: null, content: text, delivered: true, ...at });
    } else {
      const id = await this.deps.delivery.postPreview(ticket, { kind, text, ...(note ? { note } : {}) });
      this.deps.store.appendMessage({ id, channelId: ticket.channelId, role: "agent", authorId: null, content: text, delivered: false, ...at });
    }
  }

  async #apply(ticket: TicketRecord, decision: AgentDecision): Promise<void> {
    const { store } = this.deps;
    switch (decision.type) {
      case "reply":
        await this.#deliver(ticket, "reply", decision.text);
        store.logEvent("reply", ticket.channelId, { resolved: decision.resolved });
        return;
      case "ask_staff": {
        const relay = store.createRelay(ticket.channelId, decision.question, this.#context(ticket));
        await this.#deliver(ticket, "notice", decision.customerNotice, `已向管理頻道提問：${decision.question}`);
        store.updateTicket(ticket.channelId, { state: "WAITING_STAFF" }, ticket.revision);
        store.logEvent("ask_staff", ticket.channelId, { relayId: relay.id });
        const messageId = await this.deps.staff.askStaff(store.getTicket(ticket.channelId)!, relay);
        if (messageId) store.setRelayMessage(relay.id, messageId);
        return;
      }
      case "handoff":
        await this.#deliver(ticket, "handoff", decision.customerNotice, `轉人工摘要：${decision.summary}`);
        store.updateTicket(ticket.channelId, { state: "HUMAN" }, ticket.revision);
        store.logEvent("handoff", ticket.channelId);
        await this.deps.staff.notifyHandoff(store.getTicket(ticket.channelId)!, decision.summary);
        return;
      case "action":
        await this.#requestAction(ticket, decision);
    }
  }

  async #requestAction(ticket: TicketRecord, decision: Extract<AgentDecision, { type: "action" }>): Promise<void> {
    const { store } = this.deps;
    const serviceRef = decision.serviceRef ?? ticket.serviceRef;
    if (!serviceRef) {
      await this.#deliver(ticket, "reply", "請問你要操作的是哪一台伺服器？告訴我服務名稱，我就幫你處理。");
      return;
    }
    const kind: ServerActionKind = decision.kind;
    const lowRisk = LOW_RISK_ACTIONS.has(kind);
    await this.#deliver(ticket, "action", decision.customerNotice, `${lowRisk ? "等待客戶確認" : "等待客服核准"}：${kind} ${JSON.stringify(decision.params)}`);
    const fresh = store.getTicket(ticket.channelId)!;
    if (lowRisk) {
      const action = store.createAction({ channelId: ticket.channelId, kind, serviceRef, params: { ...decision.params }, risk: "low",
        reason: decision.reason, status: "pending_customer", ticketRevision: fresh.revision });
      store.logEvent("action_requested", ticket.channelId, { actionId: action.id, kind, risk: "low" });
      await this.deps.delivery.postActionConfirmation(fresh, action);
    } else {
      const waiting = store.updateTicket(ticket.channelId, { state: "WAITING_APPROVAL" }, fresh.revision) ?? fresh;
      const action = store.createAction({ channelId: ticket.channelId, kind, serviceRef, params: { ...decision.params }, risk: "high",
        reason: decision.reason, status: "pending_staff", ticketRevision: waiting.revision });
      store.logEvent("action_requested", ticket.channelId, { actionId: action.id, kind, risk: "high" });
      await this.deps.staff.requestApproval(waiting, action);
    }
  }

  /** 給真人客服看的客服單脈絡（最近對話摘錄）。 */
  #context(ticket: TicketRecord): string {
    const recent = this.deps.store.transcript(ticket.channelId, 8);
    const lines = recent.map(message => `${message.role === "customer" ? "客戶" : message.role === "staff" ? "客服" : message.role === "agent" ? "AI" : "系統"}：${message.content.replace(/\s+/gu, " ").slice(0, 300)}`);
    return [`分類：${ticket.categoryLabel ?? "未知"}`, ...(ticket.serviceRef ? [`服務：${ticket.serviceRef}`] : []), ...lines].join("\n").slice(0, 3_000);
  }
}
