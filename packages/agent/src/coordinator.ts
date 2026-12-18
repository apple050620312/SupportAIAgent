import type { ActionRecord, AgentStore, KnowledgeEntry, NewTicket, PermissionMode, RelayRecord, TicketRecord, TranscriptMessage } from "@support-ai-agent/store";
import { actionLabel, actionSpec, isStaffAction } from "./actions.js";
import type { SupportAgent } from "./agent.js";
import type { CloseJudge } from "./closing.js";
import type { ActionReviewer } from "./reviewer.js";
import type { NoticeWriter } from "./notice.js";
import { isServiceHours, serviceHoursLine, STAFF_ACTIVE_MS } from "./service-hours.js";
import type { StatusBoard } from "./service-status.js";
import { withUsageScope } from "./usage.js";
import type { AgentDecision, AgentTurnInput, CustomerTools, KnowledgeRetriever, PendingActionView, ToolLogEntry, ToolProgressEvent } from "./types.js";

/** 把代理要說的話送到客戶面前（正式模式）或審閱討論串（測試模式）。 */
export interface TicketDelivery {
  /** 正式模式：發到客服單頻道，回傳第一則訊息 ID。 */
  /** sources：這則回覆在回應的客戶訊息 ID；客戶把它們全部刪掉時，AI 的回覆也跟著刪除。 */
  sendToCustomer(ticket: TicketRecord, text: string, options?: { readonly replyTo?: string; readonly ping?: boolean; readonly suggestions?: readonly string[] }, sources?: readonly string[]): Promise<string>;
  /** 測試模式：貼到私人審閱討論串並附回饋按鈕，回傳訊息 ID。 */
  postPreview(ticket: TicketRecord, preview: { kind: "reply" | "notice" | "action"; text: string; note?: string }): Promise<string>;
  /** 每次詢問模式的同意按鈕（正式模式給客戶按；測試模式貼在審閱討論串）。 */
  postActionConfirmation(ticket: TicketRecord, action: ActionRecord): Promise<void>;
  /** 免責聲明與授權方式選擇（唯讀／每次詢問／交給 AI 審核／不同意）。 */
  postAccessRequest(ticket: TicketRecord): Promise<void>;
  showTyping?(ticket: TicketRecord): Promise<void>;
  /** 對客服單裡的一則訊息加上或移除（只移除自己加的）表情回應。 */
  react?(ticket: TicketRecord, messageId: string, emoji: string, op: "add" | "remove"): Promise<void>;
  /** 這張客服單 AI 可以提及的人與身分組（每行一個，含顯示名稱）。 */
  mentionables?(ticket: TicketRecord): Promise<string>;
  /** 透過開單機器人請求關閉（客戶按「同意」才關閉）。 */
  requestClose?(ticket: TicketRecord, reason: string): Promise<void>;
  /** 透過開單機器人直接關閉（只在請求關閉多日沒有回應時使用）。 */
  forceClose?(ticket: TicketRecord, reason: string): Promise<void>;
  /** 開單機器人的請求關閉訊息是否還在（客戶按「取消」會刪除它）。無法判斷時視為還在。 */
  closeRequestOpen?(ticket: TicketRecord, since: number): Promise<boolean>;
  /**
   * 這輪的工具進度訊息（-# 小字，連續呼叫編輯在同一則）。sources 同 sendToCustomer：客戶刪掉那些訊息時進度也跟著刪。
   * 回傳 push 接收進度、finish 在這輪結束時呼叫。
   */
  toolProgress?(ticket: TicketRecord, sources: readonly string[]): { push(event: ToolProgressEvent): void; finish(discard?: boolean): Promise<void> };
}

/** 內部管理頻道。 */
export interface StaffChannel {
  askStaff(ticket: TicketRecord, relay: RelayRecord): Promise<string | undefined>;
  /** 尚未回答的問題有了補充資料（客戶後來提供的）。 */
  supplementQuestion?(ticket: TicketRecord, relay: RelayRecord, supplement: string): Promise<void>;
  /** 問題太久沒人回答時提醒。 */
  remindQuestion?(ticket: TicketRecord, relay: RelayRecord, waitedMinutes: number): Promise<void>;
  /** AI 已根據真人的回答回覆客戶：讓回答的人看到實際送出的內容，必要時修正。 */
  relayReplied?(ticket: TicketRecord, relay: RelayRecord, reply: { messageId: string; text: string; delivered: boolean }): Promise<void>;
  requestApproval(ticket: TicketRecord, action: ActionRecord): Promise<void>;
  /** 操作已執行（或失敗、測試模式模擬）：寫進操作紀錄。who 是同意的人（客戶、客服、審核模型）。 */
  actionFinished?(ticket: TicketRecord, action: ActionRecord, who: string): Promise<void>;
  /** 真人接手後客戶等太久沒人回，AI 自動接回：通知客服。 */
  autoReturned?(ticket: TicketRecord, waitedMinutes: number): Promise<void>;
  /** 公司答應客戶會再回覆，但已經很久沒有進度（也沒有等待中的問真人）：提醒客服跟進。 */
  followUpNeeded?(ticket: TicketRecord, idleHours: number, reason: string, messageId: string): Promise<void>;
  /** 客戶改了授權方式（第一次選擇不算；記在操作紀錄）。quote 是 AI 依據的客戶原話（用按鈕改的沒有）。 */
  permissionChanged?(ticket: TicketRecord, from: PermissionMode, to: PermissionMode, quote?: string): Promise<void>;
  /** AI 因客戶多日沒回應直接關閉了客服單（記在操作紀錄）。 */
  ticketForceClosed?(ticket: TicketRecord, reason: string): Promise<void>;
}

/**
 * 提醒時間點（從提問起算的分鐘數）；超過最後一個後依最後間隔重複，共 MAX_REMINDERS 次；
 * 之後改成每天提醒一次，直到有人回答（2026-12-15 擁有者決定：不能讓提問沒人管）。
 */
const REMIND_AFTER_MINUTES = { normal: [15, 60, 180], urgent: [5, 15, 30] } as const;
const MAX_REMINDERS = 6;
const DAILY_MINUTES = 24 * 60;
/** 第 n 次（從 0 起算）提醒的時間點。 */
export function reminderDueMinutes(urgent: boolean, n: number): number {
  const schedule = REMIND_AFTER_MINUTES[urgent ? "urgent" : "normal"];
  const last = schedule[schedule.length - 1]!;
  const step = last - (schedule[schedule.length - 2] ?? 0);
  const frequent = (index: number) => index < schedule.length ? schedule[index]! : last + (index - schedule.length + 1) * step;
  return n < MAX_REMINDERS ? frequent(n) : frequent(MAX_REMINDERS - 1) + (n - MAX_REMINDERS + 1) * DAILY_MINUTES;
}
/** 等客戶確認的操作超過這段時間沒有回應就失效（2026-12-15 擁有者決定），之後照一般閒置規則判斷結單。 */
const CUSTOMER_CONFIRM_TTL_MS = 24 * 60 * 60_000;
/** 第幾次提醒時順便告訴客戶還在確認中。 */
const CUSTOMER_UPDATE_AT_REMINDER = 2;
/** 問題連同後來的補充資料（給代理看的完整脈絡）。 */
function withSupplements(relay: RelayRecord): string {
  return relay.supplements.length ? `${relay.question}\n${relay.supplements.map(text => `補充：${text}`).join("\n")}` : relay.question;
}
const WAITING_NOTICE = "還在跟同事確認中，有結果會第一時間在這裡回覆你，謝謝你耐心等候。";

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
  /** 交給 AI 審核模式的審核模型；未提供時該模式的操作一律改問客戶。 */
  readonly reviewer?: ActionReviewer;
  /** 操作參數檢查（轉成 Support Core 的操作並驗證）；有問題回傳說明。 */
  readonly validateAction?: (kind: string, params: Readonly<Record<string, string>>) => string | null;
  readonly learner?: Learner;
  /** 依客服單建立綁定已驗證客戶的帳戶工具；無法建立時回傳原因。 */
  readonly tools: (ticket: TicketRecord) => Promise<{ tools: CustomerTools | null; unavailableReason?: string }>;
  /** 開單問候摘要：唯讀查詢客戶的服務與帳單，組成一則問候；查不到時回傳 null。 */
  /** 依當下情況寫給客戶的通知（等待安撫、結單提醒）；沒有或寫不出來時用固定文字。 */
  readonly noticeWriter?: NoticeWriter;
  /** 新開的客服單由 AI 先查資料並打招呼。 */
  readonly greet?: boolean;
  /** 客戶連續訊息的靜默合併時間。 */
  readonly quietMs?: number;
  /** 伺服器上客戶看得到的頻道清單（名稱與 ID），給代理寫 <#頻道ID>。 */
  readonly serverChannels?: () => string | undefined;
  /** 公告與即時狀態（客服單包含只有客戶看得到的客戶公告）。 */
  readonly statusBoard?: StatusBoard;
  /** 閒置客服單能不能請求關閉；未提供時只在代理判斷客戶已解決時請求關閉。 */
  readonly closeJudge?: CloseJudge;
  /** 真人接手後，客戶最新的訊息超過這麼久（毫秒）沒有客服回覆，AI 自動接回；0 表示不自動接回。預設 30 分鐘。 */
  readonly humanIdleMs?: number;
  /** 真人客服在客服單打字或發言後，AI 暫停回覆的時間（預設 5 分鐘）。 */
  readonly staffQuietMs?: number;
  /** 重新安裝後多久查一次安裝進度（預設 30 秒；測試可調短）。 */
  readonly installPollMs?: number;
  /** 結單時間（毫秒）：最後 AI 回覆後閒置多久才判斷、請求關閉後多久提醒一次、多久沒回應直接關閉。 */
  readonly closeTiming?: { readonly idleMs?: number; readonly remindMs?: number; readonly closeAfterMs?: number };
  /** 把圖片寫成文字說明（看圖模型）；未提供時圖片只標示存在。 */
  readonly describeImages?: (urls: readonly string[], context: string, signal?: AbortSignal) => Promise<(string | null)[]>;
  readonly log?: (event: Record<string, unknown>) => void;
}

export type ActionActor = { readonly kind: "customer" | "staff" | "reviewer"; readonly id: string };

/** 連續自動處理（操作→結果→下一個操作）的上限，避免代理無限循環。 */
const MAX_CHAIN = 8;
const MAX_CHAIN_AUTO = 12;
const PERMISSION_LABELS: Readonly<Record<PermissionMode, string>> = {
  read_only: "唯讀（只能查看，不能修改）", ask: "每次詢問（每個修改前先徵求客戶同意）",
  auto: "交給 AI 審核（由審核模型判斷後直接執行）", declined: "不同意 AI 操作伺服器"
};
export function permissionLabel(mode: PermissionMode | null): string { return mode ? PERMISSION_LABELS[mode] : "尚未選擇"; }

const ACTIVE_STATES = new Set(["AI_ACTIVE", "WAITING_STAFF", "WAITING_APPROVAL"]);
/** 每張客服單最多寫幾張看圖說明（防止大量貼圖造成費用暴增；一般使用遠低於此）。 */
const MAX_TICKET_IMAGE_NOTES = 200;
/** 比對引用時忽略空白、標點與大小寫。 */
function normalizeQuote(text: string): string { return text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase(); }
/** 新單時參考同一位客戶幾天內的其他客服單。 */
const PREVIOUS_TICKET_DAYS = 30;
const FALLBACK_NOTICE = "我這邊處理時遇到一點狀況，已經請同事接手，會盡快回覆你。";
/** 結單預設時間：AI 最後回覆後閒置 12 小時判斷；請求關閉後每天提醒，3 天沒回應直接關閉（擁有者 2026-12-10 指定）。 */
const CLOSE_DEFAULTS = { idleMs: 12 * 60 * 60_000, remindMs: 24 * 60 * 60_000, closeAfterMs: 3 * 24 * 60 * 60_000 } as const;
/**
 * 2026-12-15 擁有者決定：真人接手的客服單在客服最後回覆後閒置 24 小時也交給結單判斷；
 * 客戶超過 48 小時沒回應時再判斷一次（等客戶補資料卻沒回的單可以請求關閉）；
 * 公司答應會再回覆卻閒置超過 24 小時，提醒客服跟進。
 */
const HUMAN_IDLE_MS = 24 * 60 * 60_000;
const SILENT_MS = 48 * 60 * 60_000;
const FOLLOW_UP_MS = 24 * 60 * 60_000;
const CLOSABLE_STATES = new Set(["AI_ACTIVE", "HUMAN"]);
/** 結單判斷規則的版本：規則改了就換號碼，讓已判斷過的客服單用新規則重判一次。 */
const CLOSE_JUDGE_VERSION = 4;

/**
 * 客戶實際看得到的最後一則訊息。正式模式下，測試模式時只貼在預覽討論串的 AI 回覆（delivered=false）客戶沒看到，不算已回覆；
 * 測試模式維持原樣（預覽就是那一輪的回覆）。
 */
/** 客服在回答或轉達裡要求提及客戶（例如「提及客戶」「@客戶」「tag 客戶」）。 */
const MENTION_CUSTOMER_REQUEST = /(提及|標記|標註|tag|@|＠|叫|通知|cue)\s*(一下\s*)?(客戶|客人|對方|他|她|用戶|開單的人)/iu;

/** 保險：客服要求提及客戶，AI 的回覆卻沒寫客戶的 <@ID> 時，由程式補在開頭（客服單 8266，2026-12-17）。 */
export function withRequestedMention(decision: AgentDecision, staffText: string | undefined, customerId: string): AgentDecision {
  if (decision.type !== "reply" || !staffText || !MENTION_CUSTOMER_REQUEST.test(staffText)) return decision;
  if (/^NO_REPLY\b/u.test(decision.text.trim()) || new RegExp(`<@!?${customerId}>`, "u").test(decision.text)) return decision;
  return { ...decision, text: `<@${customerId}> ${decision.text}` };
}

/** 客戶最近的一則訊息（被刪掉的不在逐字稿裡）。 */
function lastCustomerMessage(transcript: readonly TranscriptMessage[]): TranscriptMessage | undefined {
  return transcript.findLast(message => message.role === "customer");
}

function lastVisible(ticket: TicketRecord, transcript: readonly TranscriptMessage[]): TranscriptMessage | undefined {
  if (ticket.mode !== "live") return transcript.at(-1);
  for (let index = transcript.length - 1; index >= 0; index--) {
    const message = transcript[index]!;
    if (message.role !== "agent" || message.delivered) return message;
  }
  return undefined;
}

/** 交給 AI 的客服單裡，AI 還沒有實際回覆過客戶時給代理的指示。 */
/** Discord 的「打字中」約持續 10 秒；客戶一直在打字時最多多等 2 分鐘。 */
const TYPING_WINDOW_MS = 11_000;
const CUSTOMER_TYPING_MAX_WAIT_MS = 2 * 60_000;

const FIRST_REPLY_NOTE = "這張客服單交給你處理，但你還沒有實際回覆過客戶（之前可能是真人客服在處理）。讀完整段對話後接續目前的狀況回覆客戶：問題還沒解決就依真人客服說過的內容繼續協助或追問需要的資料，不要推翻真人的說法、也不要重複他們已經說過的話；看起來已經解決就簡短確認客戶是否還需要協助，確認已解決時 resolved 設為 true。需要真人確認的事用 ask_staff。";

/** 客服單協調器：狀態機、合併訊息、執行代理並套用它的決定。與 Discord 無關，可離線測試。 */
/** 會在背景跑安裝腳本、要等一段時間才完成的操作。 */
const INSTALL_ACTIONS = new Set(["reinstall", "fix_stuck_install"]);
/** 安裝進度最多追蹤多久。 */
const INSTALL_WATCH_MS = 30 * 60_000;

/** 客戶連續打斷 AI 的上限：超過後這輪做完才看新訊息，避免客戶一直補充時 AI 永遠回不了。 */
const MAX_INTERRUPTS = 3;

/** 「好」「謝謝」「收到」或只有表情這類短回應：不打斷 AI 正在寫的回覆。 */
export function isAcknowledgement(text: string): boolean {
  const value = text.trim().replace(/[\s!！。.~～,，]+$/gu, "");
  if (!value) return true;
  if (/^(?:\p{Extended_Pictographic}|\u200d|\ufe0f|\s)+$/u.test(value)) return true;
  return value.length <= 6 && /^(好|好的|好喔|好哦|好唷|ok|okay|嗯|恩|喔|哦|謝謝|謝啦|感謝|感恩|了解|瞭解|收到|知道了|沒問題|thx|thanks?)$/iu.test(value);
}

export class TicketCoordinator {
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #queues = new Map<string, Promise<void>>();
  /** 等客戶選擇授權方式時，記住代理原本想做的操作（選完後提醒它）。 */
  readonly #intents = new Map<string, string>();
  #disposed = false;

  constructor(private readonly deps: CoordinatorDependencies) {}

  get store(): AgentStore { return this.deps.store; }

  #log(event: Record<string, unknown>): void {
    try { this.deps.log?.(event); } catch { /* 日誌失敗不影響客服單 */ }
  }

  /** 依頻道序列化；同一張客服單的事件依序處理。 */
  #enqueue(channelId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#queues.get(channelId) ?? Promise.resolve();
    // 這張單的工作都標記客服單，模型用量才算得出每張單的成本。
    const scoped = () => withUsageScope({ channelId }, work);
    const next = previous.then(scoped, scoped).catch(error => {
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
        // 真人客服還在處理的客服單照正式規則不回（測試用：直接略過，不等 5 分鐘）。
        if (this.#staffBusyUntil(channelId) !== null) continue;
        this.#pendingSince.delete(channelId);
        void this.#enqueue(channelId, async () => { await this.#runTurn(channelId, {}); });
      }
      await Promise.all([...this.#queues.values()]);
    }
  }

  dispose(): void {
    this.#disposed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    for (const timer of this.#installWatches.values()) clearTimeout(timer);
    this.#installWatches.clear();
  }

  readonly #installWatches = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * 重新安裝要幾分鐘到十幾分鐘：操作送出後定期查安裝進度，裝好或失敗時交給 AI 接著處理（客服單 8266，2026-12-17）。
   * 最多追 INSTALL_WATCH_MS；超過也通知 AI，由它向客戶說明。只追蹤記憶體，重新啟動後就不再追（AI 下次回覆時可以自己查）。
   */
  #watchInstall(channelId: string, serviceRef: string | null, label: string): void {
    clearTimeout(this.#installWatches.get(channelId));
    const startedAt = Date.now();
    const every = this.deps.installPollMs ?? 30_000;
    // 每次查詢會一直連著主控台收安裝腳本的輸出，直到安裝結束（最多約 9 分鐘）；多次查詢的輸出接起來交給 AI。
    let output: string[] = [];
    const check = async (): Promise<void> => {
      this.#installWatches.delete(channelId);
      if (this.#disposed) return;
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || !ACTIVE_STATES.has(ticket.state)) return;
      let status: Record<string, unknown> | null = null;
      try {
        const account = await this.deps.tools(ticket);
        const value = await account.tools?.queryServer("install_watch", {}, serviceRef ?? undefined);
        status = value && typeof value === "object" ? value as Record<string, unknown> : null;
        const lines = Array.isArray(status?.installOutput) ? status.installOutput.filter((line): line is string => typeof line === "string") : [];
        if (lines.length) output = [...output, ...lines].slice(-150);
      } catch { /* 安裝中面板常暫時拒絕查詢，下次再查 */ }
      const timedOut = Date.now() - startedAt >= INSTALL_WATCH_MS;
      if ((!status || status.status === "installing") && !timedOut) {
        this.#installWatches.set(channelId, setTimeout(() => void check(), every));
        return;
      }
      const done = status?.status === "ready";
      this.#log({ event: "install_watch_done", channelId, status: status?.status ?? "unknown", timedOut: timedOut && !done });
      const summary = status ? JSON.stringify({ ...status, installOutput: undefined }).slice(0, 1_000) : "無法讀取安裝狀態";
      const detail = `${summary}${output.length ? `\n安裝腳本輸出（最後 ${output.length} 行）：\n${output.join("\n").slice(-8_000)}` : "\n（沒有收到安裝腳本輸出）"}`;
      const note = done ? `「${label}」已經安裝完成。安裝狀態：${detail}\n先看安裝腳本輸出有沒有錯誤（安裝腳本出錯時面板仍可能顯示完成），再檢查結果（例如啟動伺服器、看主控台或日誌確認能正常運作），繼續原本要幫客戶完成的事；確認之前不要說已經修好。`
        : timedOut ? `「${label}」送出後超過 ${Math.round(INSTALL_WATCH_MS / 60_000)} 分鐘仍未完成。目前狀態：${detail}\n向客戶說明目前狀況並決定下一步（可以再用 server_info 的 install_status 查）。`
        : `「${label}」安裝失敗。安裝狀態：${detail}\n從安裝腳本輸出找出出錯的步驟與原因（例如版本格式不對、下載失敗），能修的就修正設定後再請求重新安裝，並向客戶說明；不要不改任何東西就原樣重試。`;
      await this.#enqueue(channelId, async () => { await this.#runTurn(channelId, { systemNote: note }); });
    };
    this.#installWatches.set(channelId, setTimeout(() => void check(), every));
  }

  /** 納入客服單。greet 只用於剛開的新單（重啟補登的舊單不問候）。 */
  openTicket(ticket: NewTicket, options: { greet?: { displayName?: string } } = {}): TicketRecord {
    const existing = this.deps.store.getTicket(ticket.channelId);
    if (existing) return existing;
    const opened = this.deps.store.openTicket(ticket);
    this.deps.store.logEvent("ticket_opened", ticket.channelId, { mode: ticket.mode, category: ticket.categoryLabel ?? null });
    if (options.greet && this.deps.greet) {
      // 排在同一張單的佇列最前面：客戶第一則訊息的回覆會在問候之後，代理也能從逐字稿看到查到的資料。
      void this.#enqueue(ticket.channelId, () => this.#greet(ticket.channelId, options.greet?.displayName));
    }
    return opened;
  }

  /**
   * 開單問候（2026-12-16 擁有者要求改成一般訊息流程）：程式只告訴 AI「客戶剛開單，查資料並打招呼」，
   * AI 自己用工具查帳戶與伺服器（工具進度照常顯示），用自己的話打招呼、整理重點，最後請客戶直接打字描述問題。
   */
  async #greet(channelId: string, displayName: string | undefined): Promise<void> {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || ticket.state !== "AI_ACTIVE") return;
    await this.#runTurn(channelId, { systemNote: [
      `客戶${displayName ? `（${displayName}）` : ""}剛開了這張客服單。先用工具查這位客戶的基本資料（list_my_services 看服務、需要時 get_server_status 看伺服器狀態、account_info 的 invoices 看有沒有未付帳單），`,
      "再用你自己的話親切地打招呼（語氣自由發揮，可以活潑一點，不要每次都一樣），用條列簡短整理查到的重點（伺服器名稱與狀態、未付帳單等；沒有異常的一句帶過，查不到或帳號沒綁定就照實說），",
      "只陳述查到的事實，不要解釋公司規定或後果（例如到期多久會刪除、要不要補繳），客戶還沒提問就不要用 ask_staff，",
      "最後請客戶直接在這裡打字描述遇到的問題，附上截圖或錯誤訊息會更快找到原因。客戶如果已經說了問題，打完招呼就直接開始處理。"
    ].join("") });
    this.#log({ event: "ticket_greeted", channelId });
  }

  /** 客戶訊息：記入逐字稿，靜默一段時間後合併處理。 */
  customerMessage(message: { channelId: string; messageId: string; authorId: string; content: string; createdAt?: number; images?: readonly string[] }): boolean {
    const ticket = this.deps.store.getTicket(message.channelId);
    if (!ticket || ticket.customerId !== message.authorId || ticket.state === "CLOSED") return false;
    const images = message.images ?? [];
    const content = message.content.trim().slice(0, 4_000) || (images.length ? "（客戶傳了圖片）" : "");
    if (!content) return false;
    const added = this.deps.store.appendMessage({ id: message.messageId, channelId: message.channelId, role: "customer",
      authorId: message.authorId, content, delivered: true, ...(message.createdAt ? { createdAt: message.createdAt } : {}),
      ...(images.length ? { images } : {}) });
    if (added && images.length) void this.noteImages(message.channelId, message.messageId);
    // 客戶有回應：取消等待中的關閉請求（客戶還有話說）。
    if (added && ticket.closeRequestedAt !== null) this.deps.store.clearCloseRequest(message.channelId);
    if (!added || !ACTIVE_STATES.has(ticket.state)) return added;
    this.#interrupt(message.channelId, content);
    this.#schedule(message.channelId);
    return true;
  }

  /**
   * 客戶在 AI 處理到一半時又傳訊息（補充或改方向）：停掉這一輪、回覆作廢，等客戶說完再依最新的訊息重來一次。
   * 已經查到的資料與工具進度訊息都保留，下一輪直接沿用（2026-12-17 擁有者要求）。
   * 只回「好」「謝謝」這類短訊息不打斷；連續打斷 MAX_INTERRUPTS 次後這輪做完才看新訊息，避免一直不回。
   */
  #interrupt(channelId: string, content: string): void {
    const running = this.#running.get(channelId);
    if (!running || running.interrupted || running.restarts >= MAX_INTERRUPTS || isAcknowledgement(content)) return;
    running.interrupted = true;
    running.controller.abort(new Error("customer_interrupted"));
  }

  /** 正在處理客戶訊息的那一輪（可以被客戶的新訊息打斷）。 */
  readonly #running = new Map<string, { controller: AbortController; interrupted: boolean; restarts: number }>();
  /** 被打斷那輪留下來的東西：已查到的資料、工具進度訊息、已經打斷幾次。 */
  readonly #carry = new Map<string, { log: ToolLogEntry[]; progress: ReturnType<NonNullable<TicketDelivery["toolProgress"]>> | undefined; restarts: number }>();

  /**
   * 訊息一進來就把圖片寫成文字說明並存下（Discord 圖片網址約一天後過期，之後就看不到了）。
   * 排在同一張單的佇列裡，所以這張單接下來的回覆一定看得到說明。
   */
  noteImages(channelId: string, messageId: string): Promise<void> {
    const describe = this.deps.describeImages;
    if (!describe) return Promise.resolve();
    return this.#enqueue(channelId, async () => {
      const message = this.deps.store.getMessage(messageId);
      if (!message?.images?.length || message.imageNotes) return;
      // 防止大量貼圖造成看圖費用暴增：每張客服單最多寫 MAX_TICKET_IMAGE_NOTES 張說明，超過的只標示存在。
      const used = this.deps.store.transcript(channelId, 2_000).reduce((sum, item) => sum + (item.imageNotes?.filter(Boolean).length ?? 0), 0);
      const budget = Math.max(0, MAX_TICKET_IMAGE_NOTES - used);
      const described = budget ? await describe(message.images.slice(0, budget), message.content, AbortSignal.timeout(180_000)) : [];
      const notes = message.images.map((_url, index) => described[index] ?? null);
      if (!budget) this.#log({ event: "image_notes_limit", channelId });
      this.deps.store.setImageNotes(messageId, notes);
      this.#log({ event: "image_notes", channelId, images: notes.length, described: notes.filter(Boolean).length });
    });
  }

  #schedule(channelId: string, delayMs = this.deps.quietMs ?? 8_000): void {
    if (this.#disposed) return;
    clearTimeout(this.#timers.get(channelId));
    if (!this.#pendingSince.has(channelId)) this.#pendingSince.set(channelId, Date.now());
    this.#timers.set(channelId, setTimeout(() => {
      this.#timers.delete(channelId);
      const now = Date.now();
      // 真人客服正在打字或剛說完話：先不回，等安靜下來再看客戶的訊息是否還沒有人回。
      const busyUntil = this.#staffBusyUntil(channelId, now);
      if (busyUntil !== null) { this.#schedule(channelId, busyUntil - now + 1_000); return; }
      // 客戶還在打字（Discord 打字中約持續 10 秒）：等他打完再一起回；最多等 CUSTOMER_TYPING_MAX_WAIT_MS，避免一直不回。
      const typingUntil = (this.#customerTypingAt.get(channelId) ?? 0) + TYPING_WINDOW_MS;
      if (typingUntil > now && now - (this.#pendingSince.get(channelId) ?? now) < CUSTOMER_TYPING_MAX_WAIT_MS) {
        this.#schedule(channelId, typingUntil - now + 1_000);
        return;
      }
      this.#pendingSince.delete(channelId);
      void this.#enqueue(channelId, async () => { await this.#runTurn(channelId, {}); });
    }, Math.max(0, delayMs)));
  }

  /** 客戶訊息開始等待回覆的時間（客戶一直在打字時，用來限制最多等多久）。 */
  readonly #pendingSince = new Map<string, number>();
  readonly #customerTypingAt = new Map<string, number>();

  /** 客戶在客服單打字：AI 等他打完再回（只影響還沒開始處理的回覆）。 */
  customerTyping(channelId: string, at = Date.now()): void {
    this.#customerTypingAt.set(channelId, Math.max(this.#customerTypingAt.get(channelId) ?? 0, at));
  }

  /** 真人客服最近在客服單打字或發言的時間（只存記憶體：重新啟動後最多讓 AI 早一點開口）。 */
  readonly #staffActiveAt = new Map<string, number>();

  /** 真人客服還在處理（打字中或剛說完話）時回傳 AI 可以再開口的時間，否則回傳 null。 */
  #staffBusyUntil(channelId: string, now = Date.now()): number | null {
    const at = this.#staffActiveAt.get(channelId);
    const until = at === undefined ? 0 : at + (this.deps.staffQuietMs ?? 5 * 60_000);
    return until > now ? until : null;
  }

  /** 真人客服在客服單打字（Discord 打字中事件，約每 10 秒一次）。 */
  staffTyping(channelId: string, at = Date.now()): void {
    if (this.deps.store.getTicket(channelId)?.state === "CLOSED") return;
    this.#staffActiveAt.set(channelId, Math.max(this.#staffActiveAt.get(channelId) ?? 0, at));
  }

  /**
   * 真人客服在客服單發言：AI 不再自動讓出（2026-12-17 擁有者決定），只在客服打字中或說完話 5 分鐘內暫停回覆；
   * 之後客戶的訊息還沒有人回才由 AI 接續。要完全交給真人請按「直接接手」。
   */
  staffMessage(message: { channelId: string; messageId: string; authorId: string; content: string; createdAt?: number; images?: readonly string[] }): void {
    const ticket = this.deps.store.getTicket(message.channelId);
    if (!ticket || ticket.state === "CLOSED") return;
    const images = message.images ?? [];
    const added = this.deps.store.appendMessage({ id: message.messageId, channelId: message.channelId, role: "staff", authorId: message.authorId,
      content: message.content.trim().slice(0, 4_000) || (images.length ? "（客服傳了圖片）" : ""), delivered: true,
      ...(message.createdAt ? { createdAt: message.createdAt } : {}), ...(images.length ? { images } : {}) });
    if (added && images.length) void this.noteImages(message.channelId, message.messageId);
    this.staffTyping(message.channelId, message.createdAt ?? Date.now());
    if (ticket.state !== "HUMAN") {
      if (!this.deps.store.eventsFor(message.channelId).some(event => event.type === "staff_replied")) {
        this.deps.store.logEvent("staff_replied", message.channelId, { staffId: message.authorId });
      }
      // 客服直接在客服單處理：AI 先前的提問不再等待（客服在這裡說的話 AI 看得到）。
      if (this.deps.store.openRelays(message.channelId).length) this.deps.store.cancelRelays(message.channelId);
      if (ticket.closeRequestedAt !== null) {
        this.deps.store.clearCloseRequest(message.channelId);
        this.deps.store.logEvent("close_request_cancelled", message.channelId, { by: "staff" });
      }
    } else if (ticket.closeRequestedAt !== null) {
      // 真人接手中的客服單也可能在等客戶同意關閉；客服再發言就取消。
      this.deps.store.clearCloseRequest(message.channelId);
      this.deps.store.logEvent("close_request_cancelled", message.channelId, { by: "staff" });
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
      if (lastVisible(ticket, this.deps.store.transcript(channelId, 20))?.role === "customer") await this.#runTurn(channelId, {});
      else if (this.#neverReplied(ticket)) await this.#runTurn(channelId, { systemNote: FIRST_REPLY_NOTE });
    }).then(() => changed);
  }

  /**
   * 真人接手的客服單：客戶最新的訊息超過 humanIdleMs 沒有客服回覆，就由 AI 接回並回覆（客服回了又閒置很久時，不讓客戶一直等）。
   * 定期呼叫（每分鐘）。
   */
  async resumeIdleHuman(now = Date.now()): Promise<void> {
    const idleMs = this.deps.humanIdleMs ?? 30 * 60_000;
    if (idleMs <= 0) return;
    for (const ticket of this.deps.store.listTickets(["HUMAN"])) {
      if (this.#disposed) return;
      const last = lastVisible(ticket, this.deps.store.transcript(ticket.channelId, 20));
      if (!last || last.role !== "customer" || now - last.createdAt < idleMs) continue;
      await this.#enqueue(ticket.channelId, async () => {
        const current = this.deps.store.getTicket(ticket.channelId);
        const latest = current ? lastVisible(current, this.deps.store.transcript(ticket.channelId, 20)) : undefined;
        if (!current || current.state !== "HUMAN" || latest?.id !== last.id) return;
        if (!this.deps.store.updateTicket(ticket.channelId, { state: "AI_ACTIVE" }, current.revision)) return;
        const waited = Math.floor((now - last.createdAt) / 60_000);
        this.deps.store.logEvent("returned_to_ai", ticket.channelId, { auto: true, waitedMinutes: waited });
        await this.deps.staff.autoReturned?.(current, waited).catch(() => undefined);
        await this.#runTurn(ticket.channelId, { systemNote: `真人客服先前在處理這張客服單，但客戶最新的訊息已經等了 ${waited} 分鐘沒有人回覆，改由你接手。參考真人客服之前說過的內容繼續處理，不要推翻他們的說法；需要真人確認的事用 ask_staff。` });
      });
    }
  }

  /** 真人回答了代理的問題：學習並讓代理續答客戶。 */
  relayAnswered(relayId: string, answer: string, staffId: string, scope: "general" | "once" = "general"): Promise<RelayRecord | null> {
    const relay = this.deps.store.getRelay(relayId);
    if (!relay) return Promise.resolve(null);
    let answered: RelayRecord | null = null;
    return this.#enqueue(relay.channelId, async () => {
      answered = this.deps.store.answerRelay(relayId, answer.trim(), staffId, scope);
      if (!answered) return;
      this.deps.store.logEvent("staff_answered", relay.channelId, { relayId, scope });
      const ticket = this.deps.store.getTicket(relay.channelId);
      if (!ticket) return;
      // 只適用這次的回答（個案例外）不學，避免變成通則。
      if (scope === "general") void this.#learn(() => this.deps.learner?.fromStaffAnswer(ticket, answered!));
      if (ticket.state === "WAITING_STAFF" && !this.deps.store.openRelays(relay.channelId).length) {
        this.deps.store.updateTicket(relay.channelId, { state: "AI_ACTIVE" }, ticket.revision);
      }
      const reply = await this.#runTurn(relay.channelId, { staffAnswer: { question: withSupplements(answered), answer: answered.answer!, scope } });
      const current = this.deps.store.getTicket(relay.channelId);
      if (reply && current) await this.deps.staff.relayReplied?.(current, answered, reply).catch(() => undefined);
    }).then(() => answered);
  }

  /** 真人修正 AI 轉述給客戶的內容：AI 向客戶更正，並把修正當作學習來源。 */
  correctReply(input: { channelId: string; messageId: string; correction: string; staffId: string; learn: boolean }): Promise<boolean> {
    let done = false;
    return this.#enqueue(input.channelId, async () => {
      const ticket = this.deps.store.getTicket(input.channelId);
      if (!ticket || ticket.state === "CLOSED") return;
      const transcript = this.deps.store.transcript(input.channelId);
      const original = transcript.find(message => message.id === input.messageId && message.role === "agent");
      if (!original) return;
      done = true;
      const correction = input.correction.trim();
      this.deps.store.logEvent("reply_corrected", input.channelId, { messageId: input.messageId, staffId: input.staffId });
      if (input.learn) {
        void this.#learn(() => this.deps.learner?.fromCorrection(ticket, { messageId: input.messageId, agentMessage: original.content, correction, reason: "真人修正 AI 的轉述", transcript }));
      }
      if (ticket.state === "HUMAN") return;
      await this.#runTurn(input.channelId, { systemNote: `真人客服指出你先前這則回覆需要更正：\n「${original.content.slice(0, 1_500)}」\n正確內容：${correction}\n請向客戶簡短說明前一則有誤，並給出正確內容。不要再 ask_staff 問同一件事。` });
    }).then(() => done);
  }

  /** 真人選擇直接到客服單處理：代理讓出，未回答的問題一併取消。 */
  takeOver(channelId: string, staffId: string): Promise<boolean> {
    let changed = false;
    return this.#enqueue(channelId, () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || ticket.state === "CLOSED" || ticket.state === "HUMAN") return Promise.resolve();
      changed = !!this.deps.store.updateTicket(channelId, { state: "HUMAN" });
      this.deps.store.cancelRelays(channelId);
      this.deps.store.clearCloseRequest(channelId);
      this.deps.store.logEvent("human_takeover", channelId, { staffId, via: "relay" });
      return Promise.resolve();
    }).then(() => changed);
  }

  /** 定期呼叫：太久沒人回答的問題提醒管理頻道，等比較久時也告訴客戶還在確認。 */
  /** 正式模式下 AI 從來沒有實際送出訊息給客戶（測試模式的預覽不算）。 */
  #neverReplied(ticket: TicketRecord): boolean {
    if (ticket.mode !== "live") return false;
    return !this.deps.store.transcript(ticket.channelId, 500).some(message => message.role === "agent" && message.delivered);
  }

  /** 請求關閉（已有等待中的請求就不重複）。測試模式只在審閱討論串預覽。 */
  async #requestClose(ticket: TicketRecord, reason: string): Promise<void> {
    const current = this.deps.store.getTicket(ticket.channelId);
    if (!current || !CLOSABLE_STATES.has(current.state) || current.closeRequestedAt !== null) return;
    if (current.mode === "live") {
      if (!this.deps.delivery.requestClose) return;
      await this.deps.delivery.requestClose(current, reason);
    } else {
      await this.deps.delivery.postPreview(current, { kind: "notice", text: `（AI 會請求關閉客服單：${reason}）`, note: "正式模式會由開單機器人貼出「同意／取消」按鈕" });
    }
    this.deps.store.markCloseRequested(current.channelId);
    this.deps.store.logEvent("close_requested", current.channelId, { reason });
  }

  /**
   * 結單巡查（定期呼叫）：
   * - 已請求關閉：客戶按了「取消」就放棄；沒回應時每天提醒一次，滿 3 天直接關閉。
   * - 尚未請求：AI 最後回覆後客戶閒置一段時間，交給結單判斷，能關就請求關閉。
   * 只處理 AI 負責中的客服單（真人接手、等真人回答或等核准的都不動）。
   */
  async sweepClosable(now = Date.now()): Promise<void> {
    const timing = { ...CLOSE_DEFAULTS, ...this.deps.closeTiming };
    for (const ticket of this.deps.store.listTickets(["AI_ACTIVE", "HUMAN"])) {
      if (this.#disposed) return;
      await this.#enqueue(ticket.channelId, () => this.#sweepTicket(ticket.channelId, now, timing));
    }
  }

  async #sweepTicket(channelId: string, now: number, timing: { idleMs: number; remindMs: number; closeAfterMs: number }): Promise<void> {
    const { store, delivery } = this.deps;
    const ticket = store.getTicket(channelId);
    if (!ticket || !CLOSABLE_STATES.has(ticket.state)) return;
    // 真人客服正在處理：這一輪不提醒、不判斷結單。
    if (this.#staffBusyUntil(channelId, now) !== null) return;
    const human = ticket.state === "HUMAN";
    if (ticket.closeRequestedAt !== null) {
      const live = ticket.mode === "live";
      if (live && delivery.closeRequestOpen && !await delivery.closeRequestOpen(ticket, ticket.closeRequestedAt).catch(() => true)) {
        store.clearCloseRequest(channelId);
        store.logEvent("close_request_cancelled", channelId);
        return;
      }
      const waited = now - ticket.closeRequestedAt;
      if (waited >= timing.closeAfterMs) {
        if (live) {
          if (!delivery.forceClose) return;
          await delivery.forceClose(ticket, "超過 3 天沒有回應，自動關閉");
          await this.deps.staff.ticketForceClosed?.(ticket, "請求結單後客戶超過 3 天沒有回應").catch(() => undefined);
        } else {
          await delivery.postPreview(ticket, { kind: "notice", text: "（AI 會因為客戶超過 3 天沒有回應而直接關閉客服單）" });
        }
        store.logEvent("close_forced", channelId, { waitedMs: waited });
        store.clearCloseRequest(channelId);
        return;
      }
      const due = Math.floor(waited / timing.remindMs);
      if (ticket.closeReminders < due) {
        const daysLeft = Math.max(1, Math.ceil((timing.closeAfterMs - waited) / (24 * 60 * 60_000)));
        const deadline = `<t:${Math.floor((ticket.closeRequestedAt + timing.closeAfterMs) / 1000)}:R>`;
        const body = await this.#writeNotice(ticket, `之前已經請客戶確認是否可以關閉這張客服單，但客戶還沒回應。寫一則提醒：問題已解決的話請按上方的「同意」關閉客服單，還有問題就直接在這裡回覆（可以依對話內容簡短帶到這次處理的事）。不要寫自動關閉的時間，程式會另外附上。`,
          "提醒：如果問題已經解決，請按上方的「**同意**」關閉客服單；還有問題的話直接在這裡回覆就可以。");
        await this.#deliver(ticket, "notice", `<@${ticket.customerId}> ${body}\n-# 若沒有回應，客服單會在 ${deadline} 自動關閉（${daysLeft} 天內）。`);
        store.markCloseReminded(channelId);
      }
      return;
    }
    // 等客戶確認的操作放太久：失效（客戶之後按按鈕會看到已失效），不讓它擋住結單判斷。
    for (const action of store.pendingActions(channelId)) {
      if (action.status !== "pending_customer" || now - action.createdAt < CUSTOMER_CONFIRM_TTL_MS) continue;
      if (store.transitionAction(action.id, ["pending_customer"], "expired")) {
        store.logEvent("action_expired", channelId, { actionId: action.id, kind: action.kind, waitedHours: Math.round((now - action.createdAt) / 3_600_000) });
      }
    }
    if (store.openRelays(channelId).length || store.pendingActions(channelId).length) return;
    // AI 負責但從來沒有回覆過客戶（例如真人處理到一半交還）：先接續回覆一次，不直接進結單判斷。
    if (!human && this.#neverReplied(ticket) && lastVisible(ticket, store.transcript(channelId, 20))?.role !== "customer") {
      await this.#runTurn(channelId, { systemNote: FIRST_REPLY_NOTE });
      return;
    }
    if (!this.deps.closeJudge) return;
    const transcript = store.transcript(channelId, 120);
    // 最後是客服或 AI（客戶看得到的）回覆、客戶閒置夠久才判斷。最後是客戶的話代表還沒人回，不是閒置；
    // 例外：客戶只回「好的」之類、AI 判斷不需要回覆（reply_skipped 記了那則訊息）。
    const last = lastVisible(ticket, transcript);
    if (!last) return;
    const events = store.eventsFor(channelId);
    if (last.role === "customer" && (human || !events.some(event => event.type === "reply_skipped" && event.data?.messageId === last.id))) return;
    const idle = now - last.createdAt;
    if (idle < (human ? HUMAN_IDLE_MS : timing.idleMs)) return;
    // 公司答應會再回覆卻一直沒有進度：提醒客服跟進（同一則最後訊息只提醒一次）。
    const judged = events.filter(event => event.type === "close_judged" && event.data?.messageId === last.id && event.data?.v === CLOSE_JUDGE_VERSION);
    // 舊版只貼提醒卡（沒有 relay 標記）的也改成問真人。
    const followedUp = events.some(event => event.type === "follow_up_reminded" && event.data?.messageId === last.id && event.data?.relay === true);
    // 客戶最後一則訊息之後，跟進提問已經有客服回答過、AI 也轉達了：接下來是等客戶，不再問真人（避免一直跟進）。
    const lastCustomerAt = transcript.filter(message => message.role === "customer").at(-1)?.createdAt ?? 0;
    const followUpAnswered = store.answeredRelays(channelId).some(relay => relay.question.startsWith("跟進：") && (relay.answeredAt ?? 0) >= lastCustomerAt);
    if (idle >= FOLLOW_UP_MS && judged.some(event => event.data?.followUp === true) && !followedUp && !followUpAnswered) {
      await this.#followUp(ticket, Math.round(idle / 3_600_000), typeof judged.at(-1)?.data?.reason === "string" ? judged.at(-1)!.data!.reason as string : "", last.id);
      return;
    }
    // 同一則最後訊息：閒置剛滿時判斷一次；客戶超過 48 小時沒回應時再判斷，之後每天再判斷一次，
    // 避免一次「先不要關」就永遠卡住（判斷結果記在事件，重新啟動後不重判）。
    const silentDays = Math.floor((idle - SILENT_MS) / (24 * 60 * 60_000));
    const stage = idle < SILENT_MS ? "idle" : silentDays === 0 ? "silent" : `silent+${silentDays}`;
    if (judged.some(event => event.data?.stage === stage)) return;
    const idleHours = idle / 3_600_000;
    const staffAnswers = store.answeredRelays(channelId).map(relay => ({ question: relay.question, answer: relay.answer ?? "", at: relay.answeredAt ?? relay.createdAt }));
    const verdict = await withUsageScope({ purpose: "close_judge", channelId: ticket.channelId }, () => this.deps.closeJudge!(ticket, transcript, AbortSignal.timeout(120_000), { idleHours, humanHandled: human, staffAnswers }).catch(error => {
      this.#log({ event: "close_judge_failed", channelId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }));
    if (!verdict) return;
    store.logEvent("close_judged", channelId, { v: CLOSE_JUDGE_VERSION, messageId: last.id, stage, close: verdict.close, followUp: verdict.followUp === true,
      reason: verdict.reason, idleHours: Math.round(idleHours), human });
    if (verdict.close) {
      await this.#requestClose(ticket, verdict.reason);
      return;
    }
    if (verdict.followUp && idle >= FOLLOW_UP_MS && !followedUp && !followUpAnswered) await this.#followUp(ticket, Math.round(idleHours), verdict.reason, last.id);
  }

  /**
   * 公司答應會再回覆卻一直沒有進度：AI 接回這張單（真人接手的也一樣），向管理頻道問真人，
   * 客服按按鈕告訴 AI 要怎麼回覆客戶（2026-12-15 擁有者決定，取代只貼提醒卡）。
   */
  async #followUp(ticket: TicketRecord, idleHours: number, reason: string, messageId: string): Promise<void> {
    const { store } = this.deps;
    const current = store.getTicket(ticket.channelId);
    if (!current || current.state === "CLOSED" || store.openRelays(ticket.channelId).length) return;
    const question = [`跟進：之前答應客戶會再回覆，但已經 ${idleHours} 小時沒有進度。`, reason ? `目前狀況：${reason.slice(0, 300)}` : "",
      "請告訴我要怎麼回覆客戶（例如目前進度、處理結果），或告訴我這張單可以結束。"].filter(Boolean).join("\n");
    const relay = store.createRelay(ticket.channelId, question, this.#context(current), { urgent: false });
    if (!store.updateTicket(ticket.channelId, { state: "WAITING_STAFF" }, current.revision)) return;
    store.logEvent("ask_staff", ticket.channelId, { relayId: relay.id, followUp: true });
    store.logEvent("follow_up_reminded", ticket.channelId, { messageId, idleHours, relay: true, relayId: relay.id, wasHuman: current.state === "HUMAN" });
    const messageId2 = await this.deps.staff.askStaff(store.getTicket(ticket.channelId)!, relay).catch(() => undefined);
    if (messageId2) store.setRelayMessage(relay.id, messageId2);
  }

  async remindStaleQuestions(now = Date.now()): Promise<void> {
    for (const relay of this.deps.store.allOpenRelays()) {
      const dueMinutes = reminderDueMinutes(relay.urgent, relay.reminders);
      const waited = Math.floor((now - relay.createdAt) / 60_000);
      if (waited < dueMinutes) continue;
      const ticket = this.deps.store.getTicket(relay.channelId);
      if (!ticket || ticket.state === "CLOSED" || ticket.state === "HUMAN") continue;
      this.deps.store.markRelayReminded(relay.id);
      await this.deps.staff.remindQuestion?.(ticket, relay, waited).catch(() => undefined);
      if (relay.reminders + 1 === CUSTOMER_UPDATE_AT_REMINDER) {
        await this.#enqueue(relay.channelId, async () => {
          const fresh = this.deps.store.getTicket(relay.channelId);
          if (fresh?.state === "WAITING_STAFF" && this.deps.store.getRelay(relay.id)?.status === "open") {
            const text = await this.#writeNotice(fresh, `${serviceHoursLine(new Date(), this.#staffRepliedAt(fresh.channelId, this.deps.store.transcript(fresh.channelId, 60)))}。目前不是服務時間的話，要讓客戶知道同事會在服務時間內回覆。\n客戶的問題已經轉給同事確認一段時間（約 ${waited} 分鐘）還沒有結果。寫一則訊息讓客戶知道還在確認中、有結果會在這裡回覆，可以簡短帶到正在確認的事（不要說內部細節）。正在確認的事：${relay.question.replace(/\s+/gu, " ").slice(0, 300)}`, WAITING_NOTICE);
            await this.#deliver(fresh, "notice", text, "提問等待較久，自動告知客戶仍在確認", undefined, "latest");
          }
        });
      }
    }
  }

  /** 操作的確認或核准。低風險由客戶（測試模式由客服代按）確認；高風險只接受客服。 */
  actionDecision(actionId: string, approve: boolean, actor: ActionActor): Promise<{ ok: boolean; message: string }> {
    const action = this.deps.store.getAction(actionId);
    if (!action) return Promise.resolve({ ok: false, message: "找不到這個操作。" });
    let outcome = { ok: false, message: "這個操作已經處理過或已失效。" };
    return this.#enqueue(action.channelId, async () => { outcome = await this.#decide(actionId, approve, actor, 0); }).then(() => outcome);
  }

  /** 決定一個等待中的操作（不排隊，呼叫端必須已在這張單的佇列裡）。 */
  async #decide(actionId: string, approve: boolean, actor: ActionActor, depth: number, note?: string): Promise<{ ok: boolean; message: string }> {
    const { store } = this.deps;
    const current = store.getAction(actionId);
    const ticket = current ? store.getTicket(current.channelId) : null;
    if (!ticket || !current || !["pending_customer", "pending_staff", "pending_review"].includes(current.status)) {
      return { ok: false, message: "這個操作已經處理過或已失效。" };
    }
    if (current.status === "pending_customer") {
      const allowed = actor.kind === "customer" ? actor.id === ticket.customerId : actor.kind === "staff" && ticket.mode === "test";
      if (!allowed) return { ok: false, message: "只有客服單的客戶可以確認這個操作。" };
    } else if (current.status === "pending_staff" && actor.kind !== "staff") {
      return { ok: false, message: "這個操作需要客服人員核准。" };
    } else if (current.status === "pending_review" && actor.kind !== "reviewer") {
      return { ok: false, message: "這個操作由審核模型處理中。" };
    }
    if (ticket.state === "HUMAN" || ticket.state === "CLOSED") {
      store.transitionAction(actionId, [current.status], "expired");
      return { ok: false, message: "客服單已由真人接手或已關閉，操作已失效。" };
    }
    const label = actionLabel(current.kind);
    const who = actor.kind === "customer" ? "客戶" : actor.kind === "staff" ? "客服" : "審核模型";
    if (!approve) {
      store.transitionAction(actionId, [current.status], "rejected", { decidedBy: actor.id, ...(note ? { result: note } : {}) });
      // 客戶或客服按按鈕拒絕時卡片已顯示結果；審核模型的決定沒有其他畫面，寫進進度。
      if (actor.kind === "reviewer") await this.#actionProgress(ticket, actionId, current.kind, "declined", actor.kind);
      store.logEvent("action_rejected", ticket.channelId, { actionId, kind: current.kind, by: actor.kind });
      this.#releaseApproval(ticket);
      await this.#runTurn(ticket.channelId, { depth: depth + 1, systemNote: actor.kind === "reviewer"
        ? `審核模型沒有核准操作「${label}」：${note ?? "沒有說明"}。向客戶簡短說明你沒有執行，並依審核意見改用其他做法（例如先備份、改用較保守的操作，或請客戶明確確認）。不要原樣再送一次。`
        : `${who}拒絕了操作「${label}」。請告知客戶並提供其他做法。` });
      return { ok: true, message: "已取消這個操作。" };
    }
    const approved = store.transitionAction(actionId, [current.status], "approved", { decidedBy: actor.id });
    if (!approved) return { ok: false, message: "這個操作已經處理過或已失效。" };
    let result: string;
    const board = this.#actionProgress(ticket, actionId, current.kind, "running", actor.kind);
    if (ticket.mode === "test" || !this.deps.executor) {
      store.transitionAction(actionId, ["approved"], "simulated", { result: "測試模式：未實際執行" });
      result = `操作「${label}」已由${who}同意（測試模式，未實際執行，請當作已成功繼續處理）。`;
    } else {
      try {
        const output = await this.deps.executor.execute(ticket, approved);
        store.transitionAction(actionId, ["approved"], "executed", { result: output.slice(0, 4_000) });
        result = `操作「${label}」已執行。結果：${output}`;
      } catch (error) {
        const message = error instanceof Error ? error.message : "執行失敗";
        store.transitionAction(actionId, ["approved"], "failed", { result: message });
        result = `操作「${label}」執行失敗：${message}。不要原樣重試同一個操作；說明情況並決定下一步。`;
      }
    }
    store.logEvent("action_executed", ticket.channelId, { actionId, kind: current.kind, mode: ticket.mode, by: actor.kind });
    const finished = store.getAction(actionId);
    await board.then(progress => progress?.(finished?.status === "failed" ? "failed" : "ok")).catch(() => undefined);
    if (finished) await this.deps.staff.actionFinished?.(ticket, finished, who).catch(() => undefined);
    this.#releaseApproval(ticket);
    // 重新安裝這類要跑一段時間的操作：先告訴客戶正在安裝，裝好後系統會再通知 AI 接著處理。
    const installing = finished?.status === "executed" && INSTALL_ACTIONS.has(current.kind);
    await this.#runTurn(ticket.channelId, { depth: depth + 1,
      systemNote: installing
        ? `${result}\n安裝通常要幾分鐘到十幾分鐘。系統會自動追蹤安裝進度，裝好或失敗時會再通知你，到時再檢查結果並繼續；現在先告訴客戶正在安裝、完成後你會接著處理，不要說已經完成，也不要現在就去查狀態或啟動伺服器。`
        : `${result}\n修改後要確認結果（例如查看主控台或日誌確認伺服器能正常啟動），確認之前不要說已經修好。` });
    if (installing) this.#watchInstall(ticket.channelId, current.serviceRef, label);
    return { ok: true, message: "已確認，正在處理。" };
  }

  /**
   * 伺服器操作寫進工具進度（2026-12-16 擁有者要求：工具呼叫與回覆依時間完整呈現，例如建立備份也要看得到）。
   * running 時先發出一行並回傳更新函式，執行完再改成結果；其他狀態直接發出最終結果。
   */
  async #actionProgress(ticket: TicketRecord, actionId: string, kind: string, status: ToolProgressEvent["status"], by: ActionActor["kind"]):
    Promise<((final: ToolProgressEvent["status"]) => Promise<void>) | null> {
    const board = this.deps.delivery.toolProgress?.(ticket, replySources(this.deps.store.transcript(ticket.channelId)));
    if (!board) return null;
    const event = (value: ToolProgressEvent["status"]): ToolProgressEvent => ({ id: actionId, name: "server_action", args: { label: actionLabel(kind), kind, by }, status: value });
    board.push(event(status));
    if (status !== "running") { await board.finish().catch(() => undefined); return null; }
    return async final => { board.push(event(final)); await board.finish().catch(() => undefined); };
  }

  /** 客戶在免責聲明後選擇授權方式（測試模式由客服代按）。 */
  setPermission(channelId: string, mode: PermissionMode, actor: ActionActor): Promise<{ ok: boolean; message: string }> {
    let outcome = { ok: false, message: "找不到這張客服單。" };
    return this.#enqueue(channelId, async () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || ticket.state === "CLOSED") return;
      const allowed = actor.kind === "customer" ? actor.id === ticket.customerId : actor.kind === "staff" && ticket.mode === "test";
      if (!allowed) { outcome = { ok: false, message: "只有客服單的客戶可以選擇。" }; return; }
      // 重複按同一個選項（或卡片被按好幾次）只回覆目前的選擇，不再讓代理多回一輪。
      if (ticket.permissionMode === mode) { outcome = { ok: true, message: `目前已是：${permissionLabel(mode)}` }; return; }
      const previous = ticket.permissionMode;
      this.deps.store.updateTicket(channelId, { permissionMode: mode });
      this.deps.store.logEvent("permission_set", channelId, { mode, by: actor.kind, via: "card" });
      if (previous !== null) await this.deps.staff.permissionChanged?.(ticket, previous, mode).catch(() => undefined);
      outcome = { ok: true, message: `已選擇：${permissionLabel(mode)}` };
      const intent = this.#intents.get(channelId);
      this.#intents.delete(channelId);
      // 已經選過、只是改授權：代理不必再回覆一輪（下一個操作會照新的授權處理），除非客戶的訊息還沒有人回。
      const waiting = lastVisible(ticket, this.deps.store.transcript(channelId, 20))?.role === "customer";
      if (previous !== null && previous !== "declined" && mode !== "declined" && !waiting) return;
      await this.#runTurn(channelId, { systemNote: `客戶看過免責聲明後選擇了「${permissionLabel(mode)}」。${mode === "declined"
        ? "不要查看或操作他的伺服器，改用文字引導他自己處理。"
        : `請繼續處理客戶的問題${intent ? `（你先前想做的是：${intent}）` : ""}。`}` });
    }).then(() => outcome);
  }

  #releaseApproval(ticket: TicketRecord): void {
    const fresh = this.deps.store.getTicket(ticket.channelId);
    if (fresh?.state === "WAITING_APPROVAL" && !this.deps.store.pendingActions(ticket.channelId).some(action => action.status === "pending_staff")) {
      // 待客服核准的操作都處理完才回到 AI 處理中。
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
  /** 開單機器人重新開啟客服單：交還給 AI 處理。 */
  reopenTicket(channelId: string): Promise<void> {
    return this.#enqueue(channelId, () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket || ticket.state !== "CLOSED") return Promise.resolve();
      this.deps.store.updateTicket(channelId, { state: "AI_ACTIVE" });
      this.deps.store.clearCloseRequest(channelId);
      this.deps.store.logEvent("ticket_reopened", channelId);
      return Promise.resolve();
    });
  }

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

  // ── 管理員調試（/ai 斜線指令；2026-12-16 擁有者要求） ─────────────

  /** 請 AI 重新處理這張單。 */
  adminRetry(channelId: string, staffId: string): Promise<string> {
    let outcome = "找不到這張客服單。";
    return this.#enqueue(channelId, async () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket) return;
      if (ticket.state === "CLOSED") { outcome = "這張客服單已經關閉。"; return; }
      if (ticket.state === "HUMAN") { outcome = "這張單由真人接手中，請先用「交還給ai」。"; return; }
      this.deps.store.logEvent("admin_retry", channelId, { staffId });
      const reply = await this.#runTurn(channelId, { systemNote: "管理員要求你重新檢視這張客服單的對話，處理客戶最新還沒解決的問題；已經回答過、客戶也沒有新問題時不需要重複回覆（回覆 NO_REPLY）。" });
      outcome = reply ? "✅ AI 已重新回覆。" : "AI 這次沒有回覆客戶（可能改為問真人、請求操作，或判斷不需要回覆）。";
    }).then(() => outcome);
  }

  /** AI 自己加過、還在的表情回應（依事件紀錄推算）：key 是「訊息 ID 表情」。 */
  #myReactions(channelId: string): Map<string, { messageId: string; emoji: string }> {
    const current = new Map<string, { messageId: string; emoji: string }>();
    for (const event of this.deps.store.eventsFor(channelId)) {
      if (event.type !== "reacted" && event.type !== "reaction_removed") continue;
      const data = event.data as { messageId?: unknown; emoji?: unknown } | null;
      if (typeof data?.messageId !== "string" || typeof data.emoji !== "string") continue;
      const key = `${data.messageId} ${data.emoji}`;
      if (event.type === "reacted") current.set(key, { messageId: data.messageId, emoji: data.emoji });
      else current.delete(key);
    }
    return current;
  }

  /**
   * 表情回應工具（2026-12-17 擁有者要求）：AI 呼叫時馬上加上或移除，要用什麼表情由 AI 決定。
   * 只能對這張單對話紀錄裡的客戶或真人訊息加，只能移除自己加過的；測試模式只記錄、不碰客戶的訊息。
   */
  #reactionTools(ticket: TicketRecord, transcript: readonly TranscriptMessage[]): Pick<AgentTurnInput, "onReaction" | "myReactions"> {
    if (!this.deps.delivery.react) return {};
    const channelId = ticket.channelId;
    const latestCustomer = transcript.findLast(message => message.role === "customer");
    const mine = this.#myReactions(channelId);
    const byId = new Map(transcript.map(message => [message.id, message]));
    const lines = [...mine.values()].map(({ messageId, emoji }) => {
      const message = byId.get(messageId);
      const quote = message ? `「${message.content.replace(/\s+/gu, " ").slice(0, 30)}」` : "（較早的訊息）";
      return `- message_id ${messageId}${message?.id === latestCustomer?.id ? "（客戶最新的訊息）" : ""}${quote}：${emoji}`;
    });
    return {
      ...(lines.length ? { myReactions: lines.join("\n") } : {}),
      onReaction: async ({ op, emoji, messageId }) => {
        const id = messageId ?? latestCustomer?.id;
        const target = id ? byId.get(id) : undefined;
        if (!id || !target || (target.role !== "customer" && target.role !== "staff")) throw new Error("找不到可以加表情的訊息");
        const key = `${id} ${emoji}`;
        const live = this.deps.store.getTicket(channelId)?.mode === "live";
        if (op === "remove" && !this.#myReactions(channelId).has(key)) throw new Error("你沒有在這則訊息加過這個表情");
        if (op === "add" && this.#myReactions(channelId).has(key)) return;
        if (live) await this.deps.delivery.react!(ticket, id, emoji, op);
        this.deps.store.logEvent(op === "add" ? "reacted" : "reaction_removed", channelId, { messageId: id, emoji, delivered: live });
      }
    };
  }

  /**
   * 客服輸入要說的話，AI 依這張單的上下文整理後，以 AI 的身分發給客戶（2026-12-17 擁有者要求）。
   * 真人接手中的單也能用，而且不會改變接手狀態；內容只適用這次，不學習。
   */
  adminRelay(channelId: string, staffId: string, content: string): Promise<string> {
    let outcome = "找不到這張客服單。";
    const text = content.trim();
    return this.#enqueue(channelId, async () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket) return;
      if (ticket.state === "CLOSED") { outcome = "這張客服單已經關閉。"; return; }
      if (!text) { outcome = "請輸入要轉達的內容。"; return; }
      // 原文留在事件裡：審核模型要看得到真人客服的指示（AI 自己的轉述不算）。
      this.deps.store.logEvent("staff_relayed", channelId, { staffId, text: text.slice(0, 1_000) });
      const reply = await this.#runTurn(channelId, { allowHuman: true, staffAnswer: { scope: "once", answer: text,
        question: "（不是回答你的提問）客服在客服單裡請你把下面這段話轉達給客戶。依對話上下文整理成通順、完整的回覆，直接用 reply_to_customer 回覆客戶，不要再問真人或請求操作。" } });
      outcome = !reply ? "AI 這次沒有發出訊息（可能判斷不適合直接轉達），請改用一般方式回覆。"
        : reply.delivered ? `✅ 已發給客戶：\n${reply.text}` : `🧪 測試模式，已貼到預覽討論串：\n${reply.text}`;
    }).then(() => outcome);
  }

  /** 立刻做一次結單判斷；可以結單就送出結單請求。 */
  adminJudgeClose(channelId: string, staffId: string, now = Date.now()): Promise<string> {
    let outcome = "找不到這張客服單。";
    return this.#enqueue(channelId, async () => {
      const { store } = this.deps;
      const ticket = store.getTicket(channelId);
      if (!ticket) return;
      if (ticket.state === "CLOSED") { outcome = "這張客服單已經關閉。"; return; }
      if (!this.deps.closeJudge) { outcome = "沒有設定結單判斷模型。"; return; }
      const transcript = store.transcript(channelId, 120);
      const last = lastVisible(ticket, transcript);
      const idleHours = last ? (now - last.createdAt) / 3_600_000 : 0;
      const staffAnswers = store.answeredRelays(channelId).map(relay => ({ question: relay.question, answer: relay.answer ?? "", at: relay.answeredAt ?? relay.createdAt }));
      const verdict = await withUsageScope({ purpose: "close_judge", channelId: ticket.channelId }, () => this.deps.closeJudge!(ticket, transcript, AbortSignal.timeout(120_000), { idleHours, humanHandled: ticket.state === "HUMAN", staffAnswers }));
      store.logEvent("close_judged", channelId, { v: CLOSE_JUDGE_VERSION, messageId: last?.id ?? null, stage: "admin", close: verdict.close,
        followUp: verdict.followUp === true, reason: verdict.reason, idleHours: Math.round(idleHours), human: ticket.state === "HUMAN", staffId });
      const requested = verdict.close && ticket.closeRequestedAt === null;
      if (requested) await this.#requestClose(ticket, verdict.reason);
      outcome = [`判斷：**${verdict.close ? "可以結單" : "先不要結單"}**${verdict.followUp ? "（公司還欠客戶回覆）" : ""}`, `理由：${verdict.reason}`,
        `最後一則客戶看得到的訊息：${last ? `${last.role === "customer" ? "客戶" : "客服／AI"}，${Math.round(idleHours)} 小時前` : "沒有"}`,
        requested ? "已送出結單請求。" : verdict.close ? "已經有等待中的結單請求。" : ""].filter(Boolean).join("\n");
    }).then(() => outcome);
  }

  /** 重設授權方式：下次要查看或操作伺服器時重新貼免責聲明。 */
  adminResetPermission(channelId: string, staffId: string): Promise<string> {
    let outcome = "找不到這張客服單。";
    return this.#enqueue(channelId, () => {
      const ticket = this.deps.store.getTicket(channelId);
      if (!ticket) return Promise.resolve();
      this.deps.store.updateTicket(channelId, { permissionMode: null });
      this.deps.store.logEvent("admin_permission_reset", channelId, { staffId, previous: ticket.permissionMode });
      outcome = `已重設授權方式（原本：${ticket.permissionMode ? permissionLabel(ticket.permissionMode) : "未選擇"}）。下次 AI 要查看或操作伺服器時會重新請客戶選擇。`;
      return Promise.resolve();
    }).then(() => outcome);
  }

  /** 取消卡住的提問與等待中的操作，讓 AI 回到可以處理的狀態。 */
  adminCancelPending(channelId: string, staffId: string): Promise<string> {
    let outcome = "找不到這張客服單。";
    return this.#enqueue(channelId, () => {
      const { store } = this.deps;
      const ticket = store.getTicket(channelId);
      if (!ticket) return Promise.resolve();
      const relays = store.openRelays(channelId).length;
      const actions = store.expireActions(channelId).length;
      store.cancelRelays(channelId);
      if (ticket.state === "WAITING_STAFF" || ticket.state === "WAITING_APPROVAL") store.updateTicket(channelId, { state: "AI_ACTIVE" });
      store.logEvent("admin_pending_cancelled", channelId, { staffId, relays, actions });
      outcome = `已取消 ${relays} 個等待中的提問、${actions} 個等待中的操作${ticket.state === "WAITING_STAFF" || ticket.state === "WAITING_APPROVAL" ? "，客服單回到 AI 處理" : ""}。`;
      return Promise.resolve();
    }).then(() => outcome);
  }

  /** 請 AI 依這張單的情況寫通知；失敗時用固定文字。 */
  async #writeNotice(ticket: TicketRecord, instruction: string, fallback: string): Promise<string> {
    if (!this.deps.noticeWriter) return fallback;
    const text = await withUsageScope({ purpose: "notice", channelId: ticket.channelId }, () => this.deps.noticeWriter!({ ticket, transcript: this.deps.store.transcript(ticket.channelId, 60), instruction, signal: AbortSignal.timeout(60_000) })
      .catch(error => { this.#log({ event: "notice_writer_failed", channelId: ticket.channelId, error: error instanceof Error ? error.message : String(error) }); return null; }));
    return text ?? fallback;
  }

  /** 主程式重啟後，補處理客戶最後一則還沒被回應的訊息。 */
  resume(channelId: string): void {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || !ACTIVE_STATES.has(ticket.state) || ticket.state !== "AI_ACTIVE") return;
    if (lastVisible(ticket, this.deps.store.transcript(channelId, 20))?.role === "customer") this.#schedule(channelId);
  }

  async #learn(raw: () => Promise<KnowledgeEntry | null> | undefined): Promise<void> {
    const work = () => withUsageScope({ purpose: "learning" }, raw);
    try {
      const entry = await work();
      if (entry) this.#log({ event: "learned", knowledgeId: entry.id, kind: entry.kind, status: entry.status });
    } catch (error) {
      this.#log({ event: "learn_failed", error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * 同一位客戶 30 天內的其他客服單（2026-12-16 擁有者決定）：客戶按同意結單後發現還有問題、另開新單時，
   * AI 自動看到舊單的問題與處理經過，並可讀完整對話。只讀同一位客戶（以已驗證的開單客戶 ID 比對）的單。
   */
  #previousTickets(ticket: TicketRecord): Pick<AgentTurnInput, "previousTickets" | "readPreviousTicket"> {
    const { store } = this.deps;
    const others = store.customerTickets(ticket.customerId, Date.now() - PREVIOUS_TICKET_DAYS * 86_400_000, ticket.channelId);
    if (!others.length) return {};
    const date = (at: number) => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
    const line = (value: string | undefined) => (value ?? "").replace(/\s+/gu, " ").slice(0, 200);
    const summary = others.map(other => {
      const messages = store.transcript(other.channelId, 200);
      const firstAsk = messages.find(message => message.role === "customer")?.content;
      const lastAnswer = messages.filter(message => message.role === "agent" || message.role === "staff").at(-1)?.content;
      return [`- <#${other.channelId}>（頻道ID ${other.channelId}，${date(other.createdAt)} 開單，${other.state === "CLOSED" ? "已結單" : "還開著"}${other.categoryLabel ? `，${other.categoryLabel}` : ""}${other.serviceLabel ? `，${other.serviceLabel}` : ""}）`,
        `  客戶問：${line(firstAsk) || "（沒有內容）"}`, `  最後的回覆：${line(lastAnswer) || "（沒有回覆）"}`].join("\n");
    }).join("\n");
    return {
      previousTickets: summary,
      readPreviousTicket: channelId => {
        const other = store.getTicket(channelId);
        if (!other || other.customerId !== ticket.customerId || other.channelId === ticket.channelId) return Promise.resolve("找不到這張客服單。");
        const who = { customer: "客戶", agent: "AI", staff: "客服" } as Record<string, string>;
        return Promise.resolve(store.transcript(channelId, 200).map(message => `${who[message.role] ?? message.role}：${message.content}`).join("\n").slice(-12_000) || "這張單沒有對話紀錄。");
      }
    };
  }

  /** 執行一輪；有回覆客戶時回傳那則訊息。 */
  async #runTurn(channelId: string, extra: { staffAnswer?: { question: string; answer: string; scope?: "general" | "once" }; systemNote?: string; depth?: number;
    /** 客服用「請ai轉達」時，真人接手中的客服單也照樣處理 */ allowHuman?: boolean }):
  Promise<{ messageId: string; text: string; delivered: boolean } | null> {
    const ticket = this.deps.store.getTicket(channelId);
    if (!ticket || !(ACTIVE_STATES.has(ticket.state) || (extra.allowHuman && ticket.state === "HUMAN"))) return null;
    const depth = extra.depth ?? 0;
    // 交給 AI 審核時，安裝整合包之類的長流程很容易超過 8 步（客服單 8266），放寬到 12 步；仍保留上限避免無限循環。
    if (depth >= (ticket.permissionMode === "auto" ? MAX_CHAIN_AUTO : MAX_CHAIN)) {
      // 連續自動處理太多輪：停下來請真人看。
      this.#log({ event: "chain_limit", channelId, depth });
      await this.#apply(ticket, { type: "ask_staff", customerNotice: "我已經嘗試處理了幾個步驟，接下來請同事一起確認，請稍等。",
        question: `AI 連續處理了 ${depth} 個步驟仍未完成，請協助查看這張客服單的狀況。${extra.systemNote ? `\n最後的系統事件：${extra.systemNote.slice(0, 600)}` : ""}` }, depth);
      return null;
    }
    const transcript = this.deps.store.transcript(channelId);
    if (!extra.staffAnswer && !extra.systemNote && lastVisible(ticket, transcript)?.role !== "customer") return null;
    const turnStartedAt = Date.now();
    // 附上已經等了多久：客戶一直來催時，AI 要先給一般性的答案，不要只重複「已請同事優先確認」。
    const pendingQuestions = this.deps.store.openRelays(channelId).map(relay =>
      `${withSupplements(relay)}（已等約 ${Math.max(1, Math.round((Date.now() - relay.createdAt) / 60_000))} 分鐘）`);
    const pendingActions: PendingActionView[] = this.deps.store.pendingActions(channelId).filter(action => action.status === "pending_customer")
      .map(action => ({ id: action.id, kind: action.kind, summary: `${actionLabel(action.kind)} ${JSON.stringify(action.params).slice(0, 300)}` }));
    if (ticket.mode === "live") void this.deps.delivery.showTyping?.(ticket).catch(() => undefined);
    let account: Awaited<ReturnType<CoordinatorDependencies["tools"]>>;
    try { account = await this.deps.tools(ticket); }
    catch { account = { tools: null, unavailableReason: "帳戶系統暫時無法連線" }; }
    const mentionables = await this.deps.delivery.mentionables?.(ticket).catch(() => undefined);
    const startedAt = Date.now();
    // 被客戶打斷的上一輪：沿用它的工具進度訊息（接著寫在同一則）與已經查到的資料。
    const carry = this.#carry.get(channelId);
    this.#carry.delete(channelId);
    const progress = carry?.progress ?? this.deps.delivery.toolProgress?.(ticket, replySources(transcript));
    const priorToolLog = carry?.log ?? [];
    const toolLog: ToolLogEntry[] = [];
    // 回覆客戶訊息的這一輪可以被客戶的新訊息打斷（真人回答、系統事件、請 AI 轉達不打斷）。
    const interruptible = !extra.staffAnswer && !extra.systemNote && !extra.allowHuman;
    const running = interruptible ? { controller: new AbortController(), interrupted: false, restarts: carry?.restarts ?? 0 } : undefined;
    if (running) this.#running.set(channelId, running);
    const interrupted = (): boolean => {
      if (!running?.interrupted) return false;
      this.#carry.set(channelId, { log: [...priorToolLog, ...toolLog], progress, restarts: running.restarts + 1 });
      this.#log({ event: "turn_interrupted", channelId, restarts: running.restarts + 1, tools: toolLog.length });
      this.deps.store.logEvent("turn_interrupted", channelId, { restarts: running.restarts + 1 });
      return true;
    };
    const staffActiveAt = this.#staffRepliedAt(channelId, transcript, extra.staffAnswer ? Date.now() : undefined);
    const statusBoard = this.deps.statusBoard;
    // 客戶公告只有客戶看得到：開單的人綁定了商店帳號（帳戶工具可用）才包含。
    const isCustomer = account.tools !== null;
    const activeStatus = statusBoard ? await statusBoard.active(isCustomer).catch(() => undefined) : undefined;
    let result;
    try {
      result = await withUsageScope({ purpose: "agent", channelId }, () => this.deps.agent.run({
        ...(progress ? { onToolProgress: (event: ToolProgressEvent) => progress.push(event) } : {}),
        toolLog,
        ...(priorToolLog.length ? { priorToolLog } : {}),
        ...(running ? { signal: running.controller.signal } : {}),
        ...(staffActiveAt !== undefined ? { staffActiveAt } : {}),
        ...(activeStatus ? { activeStatus } : {}),
        ...(statusBoard ? { readStatus: (keyword?: string) => statusBoard.report(isCustomer, keyword) } : {}),
        ticket, transcript, tools: account.tools, knowledge: this.deps.knowledge,
        ...(this.deps.serverChannels?.() ? { serverChannels: this.deps.serverChannels()! } : {}),
        ...(extra.staffAnswer ? { staffAnswer: extra.staffAnswer } : {}),
        ...(extra.systemNote ? { systemNote: extra.systemNote } : {}),
        ...(mentionables ? { mentionables } : {}),
        ...this.#reactionTools(ticket, transcript),
        ...(account.unavailableReason ? { accountUnavailableReason: account.unavailableReason } : {}),
        ...(pendingQuestions.length ? { pendingQuestions } : {}),
        ...(pendingActions.length ? { pendingActions } : {}),
        ...this.#previousTickets(ticket),
        ...(this.deps.validateAction ? { validateAction: this.deps.validateAction } : {})
      }));
    } catch (error) {
      if (this.#running.get(channelId) === running) this.#running.delete(channelId);
      if (interrupted()) return null;
      await progress?.finish().catch(() => undefined);
      this.#log({ event: "agent_failed", channelId, error: error instanceof Error ? error.message : String(error) });
      const latest = transcript.filter(message => message.role === "customer").at(-1)?.content ?? "";
      await this.#apply(ticket, { type: "ask_staff", customerNotice: FALLBACK_NOTICE,
        question: `AI 處理這張客服單時發生錯誤，請回答客戶最新的訊息（你的回答會由 AI 轉達），或直接到客服單接手。${latest ? `\n客戶最新訊息：${latest.slice(0, 800)}` : ""}` }, depth);
      return null;
    }
    if (this.#running.get(channelId) === running) this.#running.delete(channelId);
    // 剛好在 AI 想完時客戶又傳了訊息：這次結果一樣作廢，下一輪依最新訊息重來。
    if (interrupted()) return null;
    const current = this.deps.store.getTicket(channelId);
    const changed = !current || current.revision !== ticket.revision;
    // 這輪不會有訊息給客戶（結果作廢，或客戶只回「好的」而 AI 不回覆）：進度訊息也刪掉，避免留下沒有下文的進度。
    const silent = result.decision.type === "reply" && /^NO_REPLY\b/u.test(result.decision.text.trim()) && !result.decision.resolved;
    // 回覆客戶訊息的這一輪，AI 思考期間真人客服開始打字或發言：作廢，等客服安靜下來再看還需不需要回。
    const staffStepped = !extra.staffAnswer && !extra.systemNote && (this.#staffActiveAt.get(channelId) ?? 0) >= turnStartedAt;
    await progress?.finish(changed || silent || staffStepped).catch(() => undefined);
    if (staffStepped && !changed) {
      this.#log({ event: "turn_discarded", channelId, reason: "staff_active" });
      this.#schedule(channelId, 0);
      return null;
    }
    // 代理思考期間被真人接手或關閉：丟棄這次結果。
    if (!current || current.revision !== ticket.revision) {
      this.#log({ event: "turn_discarded", channelId, reason: "ticket_changed" });
      return null;
    }
    this.deps.store.logEvent("turn", channelId, {
      decision: result.decision.type, tools: result.toolCalls.map(call => `${call.name}${call.ok ? "" : "!"}`),
      knowledge: result.passages.map(passage => passage.ref), rewrites: result.rewrites, ms: Date.now() - startedAt,
      // 復盤用：非服務時間但同事在線上（提示詞叫 AI 不要說等服務時間）、有沒有在等真人回答。
      ...(!isServiceHours(new Date()) && staffActiveAt !== undefined && Date.now() - staffActiveAt <= STAFF_ACTIVE_MS ? { staffOnline: true } : {}),
      ...(pendingQuestions.length ? { waitingStaff: true } : {})
    });
    return this.#apply(current, withRequestedMention(result.decision, extra.staffAnswer?.answer, current.customerId), depth);
  }

  async #deliver(ticket: TicketRecord, kind: "reply" | "notice" | "action", text: string, note?: string, createdAt?: number,
    replyTarget?: { readonly replyTo: string; readonly ping: boolean } | "latest", suggestions?: readonly string[]): Promise<{ messageId: string; text: string; delivered: boolean }> {
    const at = createdAt === undefined ? {} : { createdAt };
    // 這輪結束時給客戶的訊息（查完工具之後的那一則）：一律回覆客戶最近的一則訊息並 @ 他。
    // 最後一則不是客戶說的也一樣（例如 AI 執行完操作後接著說明、客服用「請ai轉達」），客戶都會收到通知。
    const latest = replyTarget === "latest" ? lastCustomerMessage(this.deps.store.transcript(ticket.channelId, 200)) : undefined;
    const reply = replyTarget === "latest" ? (latest ? { replyTo: latest.id, ping: true } : undefined) : replyTarget;
    // 客戶還沒說過話（例如開單問候）：沒有訊息可以回覆，改在開頭提及客戶，讓他一樣收到通知。
    if (replyTarget === "latest" && !latest && ticket.mode === "live" && !new RegExp(`<@!?${ticket.customerId}>`, "u").test(text)) text = `<@${ticket.customerId}> ${text}`;
    const delivered = ticket.mode === "live";
    const offered = suggestions?.length ? suggestions : undefined;
    // 測試模式把建議追問寫在預覽的備註裡，給客服看 AI 會附哪些按鈕。
    const previewNote = [note, offered ? `建議追問按鈕：${offered.join("｜")}` : undefined].filter(Boolean).join("\n");
    const id = delivered
      ? await this.deps.delivery.sendToCustomer(ticket, text, reply || offered ? { ...reply, ...(offered ? { suggestions: offered } : {}) } : undefined,
        replySources(this.deps.store.transcript(ticket.channelId, 30)))
      : await this.deps.delivery.postPreview(ticket, { kind, text, ...(previewNote ? { note: previewNote } : {}) });
    this.deps.store.appendMessage({ id, channelId: ticket.channelId, role: "agent", authorId: null, content: text, delivered, ...at });
    return { messageId: id, text, delivered };
  }

  /** 套用代理的決定；回覆客戶時回傳那則訊息。 */
  async #apply(ticket: TicketRecord, decision: AgentDecision, depth = 0): Promise<{ messageId: string; text: string; delivered: boolean } | null> {
    const { store } = this.deps;
    switch (decision.type) {
      case "reply": {
        // 客戶只是回「好的」「了解」、而目前沒有新進度可說時，代理用 NO_REPLY 表示不發訊息（避免一直回客套話）。
        if (/^NO_REPLY\b/u.test(decision.text.trim()) && !decision.resolved) {
          const skipped = lastVisible(ticket, store.transcript(ticket.channelId, 20));
          store.logEvent("reply_skipped", ticket.channelId, skipped?.role === "customer" ? { messageId: skipped.id } : undefined);
          return null;
        }
        // 2026-12-17 擁有者要求：結束這輪的回覆一律以回覆客戶最近訊息的方式送出並 @ 他（工具進度不提及）。
        const ping = !!lastCustomerMessage(store.transcript(ticket.channelId, 200));
        const mentions = new Set(decision.text.match(/<@[!&]?\d+>/gu) ?? []).size;
        const sent = await this.#deliver(ticket, "reply", decision.text, undefined, undefined, "latest", decision.suggestions);
        store.logEvent("reply", ticket.channelId, { resolved: decision.resolved, ...(ping ? { ping: true } : {}), ...(mentions ? { mentions } : {}),
          ...(decision.suggestions?.length ? { suggestions: decision.suggestions.length } : {}) });
        if (decision.resolved) await this.#requestClose(ticket, "問題已解決");
        return sent;
      }
      case "ask_staff": {
        // 已有尚未回答的問題：補充到原本的問題，不重複提問。
        const open = store.openRelays(ticket.channelId).at(-1);
        if (open) {
          const supplemented = store.supplementRelay(open.id, decision.question, { urgent: decision.urgent === true }) ?? open;
          await this.#deliver(ticket, "notice", decision.customerNotice, `已補充到管理頻道的提問：${decision.question}`, undefined, "latest");
          store.logEvent("ask_staff", ticket.channelId, { relayId: open.id, supplement: true });
          await this.deps.staff.supplementQuestion?.(store.getTicket(ticket.channelId)!, supplemented, decision.question).catch(() => undefined);
          return null;
        }
        const relay = store.createRelay(ticket.channelId, decision.question, this.#context(ticket), { urgent: decision.urgent === true });
        await this.#deliver(ticket, "notice", decision.customerNotice, `已向管理頻道提問：${decision.question}`, undefined, "latest");
        store.updateTicket(ticket.channelId, { state: "WAITING_STAFF" }, ticket.revision);
        store.logEvent("ask_staff", ticket.channelId, { relayId: relay.id, urgent: decision.urgent === true });
        const messageId = await this.deps.staff.askStaff(store.getTicket(ticket.channelId)!, relay);
        if (messageId) store.setRelayMessage(relay.id, messageId);
        return null;
      }
      case "action":
        await this.#requestAction(ticket, decision, depth);
        return null;
      case "access": {
        await this.#deliver(ticket, "notice", decision.customerNotice, "請客戶閱讀免責聲明並選擇授權方式", undefined, "latest");
        await this.deps.delivery.postAccessRequest(store.getTicket(ticket.channelId)!);
        store.logEvent("permission_set", ticket.channelId, { requested: true });
        return null;
      }
      case "confirm_action": {
        const action = store.getAction(decision.actionId);
        const quote = normalizeQuote(decision.quote);
        // 同意必須是客戶在 AI 詢問之後的一整則訊息（不接受片段），避免代理自己假設客戶同意；拒絕只要引用出自客戶即可。
        const recent = this.#recentCustomerMessages(ticket.channelId);
        const genuine = decision.approve ? recent.includes(quote) : recent.some(text => text.includes(quote));
        if (!action || action.channelId !== ticket.channelId || action.status !== "pending_customer" || quote.length < 1 || !genuine) {
          this.#log({ event: "confirm_rejected", channelId: ticket.channelId, actionId: decision.actionId });
          return this.#deliver(ticket, "reply", `想確認一下：要我執行「${action ? actionLabel(action.kind) : "這個操作"}」嗎？可以直接按上方的按鈕，或回覆「同意」或「取消」。`, undefined, undefined, "latest");
        }
        await this.#decide(action.id, decision.approve, { kind: "customer", id: ticket.customerId }, depth);
        return null;
      }
    }
  }

  /** 客戶在 AI 上一次發言之後的每一則訊息（已正規化），用來核對引用。 */
  #recentCustomerMessages(channelId: string): string[] {
    const transcript = this.deps.store.transcript(channelId, 30);
    const lastAgent = transcript.map(message => message.role).lastIndexOf("agent");
    return transcript.slice(lastAgent + 1).filter(message => message.role === "customer").map(message => normalizeQuote(message.content));
  }

  async #requestAction(ticket: TicketRecord, decision: Extract<AgentDecision, { type: "action" }>, depth: number): Promise<void> {
    const { store } = this.deps;
    const kind = decision.kind;
    const label = actionLabel(kind);
    const spec = actionSpec(kind);
    const serviceRef = decision.serviceRef ?? ticket.serviceRef ?? (isStaffAction(kind) ? "account" : null);
    if (!serviceRef) {
      await this.#deliver(ticket, "reply", "請問你要操作的是哪一台伺服器？告訴我服務名稱，我就幫你處理。", undefined, undefined, "latest");
      return;
    }
    const params = { ...decision.params };
    const summary = `${label} ${JSON.stringify(params).slice(0, 300)}`;
    if (isStaffAction(kind)) {
      // 審核訂單等帳務操作一律由客服核准，不受客戶授權模式影響。
      await this.#deliver(ticket, "action", decision.customerNotice, `等待客服核准：${summary}`, undefined, "latest");
      const fresh = store.getTicket(ticket.channelId)!;
      const waiting = store.updateTicket(ticket.channelId, { state: "WAITING_APPROVAL" }, fresh.revision) ?? fresh;
      const action = store.createAction({ channelId: ticket.channelId, kind, serviceRef, params, risk: "high",
        reason: decision.reason, status: "pending_staff", ticketRevision: waiting.revision });
      store.logEvent("action_requested", ticket.channelId, { actionId: action.id, kind, via: "staff" });
      await this.deps.staff.requestApproval(waiting, action);
      return;
    }
    const mode = store.getTicket(ticket.channelId)?.permissionMode ?? null;
    if (mode === null) {
      this.#intents.set(ticket.channelId, summary);
      await this.#deliver(ticket, "notice", decision.customerNotice, `需要先取得授權：${summary}`, undefined, "latest");
      await this.deps.delivery.postAccessRequest(store.getTicket(ticket.channelId)!);
      return;
    }
    if (mode === "read_only" || mode === "declined") {
      await this.#deliver(ticket, "reply", mode === "read_only"
        ? `這張客服單目前是唯讀模式，我只能查看、不能修改，所以沒有執行「${label}」。如果你希望我幫你處理，請直接告訴我你授權我修改（例如「我授權你幫我改」），我會照你選的方式進行。`
        : `你先前選擇不讓 AI 操作伺服器，所以我沒有執行「${label}」。如果改變主意，告訴我「我同意讓 AI 處理」就可以。`, undefined, undefined, "latest");
      return;
    }
    const risk = spec?.destructive ? "high" : "low";
    if (mode === "ask" || !this.deps.reviewer) {
      await this.#deliver(ticket, "action", decision.customerNotice, `等待客戶同意：${summary}`, undefined, "latest");
      const fresh = store.getTicket(ticket.channelId)!;
      const action = store.createAction({ channelId: ticket.channelId, kind, serviceRef, params, risk,
        reason: decision.reason, status: "pending_customer", ticketRevision: fresh.revision });
      store.logEvent("action_requested", ticket.channelId, { actionId: action.id, kind, via: "customer" });
      await this.deps.delivery.postActionConfirmation(fresh, action);
      return;
    }
    // 交給 AI 審核：審核模型決定後直接執行。
    await this.#deliver(ticket, "action", decision.customerNotice, `交給審核模型：${summary}`, undefined, "latest");
    const fresh = store.getTicket(ticket.channelId)!;
    const action = store.createAction({ channelId: ticket.channelId, kind, serviceRef, params, risk,
      reason: decision.reason, status: "pending_review", ticketRevision: fresh.revision });
    store.logEvent("action_requested", ticket.channelId, { actionId: action.id, kind, via: "reviewer" });
    let verdict: { approve: boolean; reason: string };
    try {
      verdict = await withUsageScope({ purpose: "reviewer", channelId: ticket.channelId }, () => this.deps.reviewer!.review({ ticket: fresh, action: { kind, params, reason: decision.reason, serviceRef },
        transcript: store.transcript(ticket.channelId, 40), staffInstructions: this.#staffInstructions(ticket.channelId),
        executedActions: store.executedActions(ticket.channelId).map(done => ({ at: done.updatedAt, kind: done.kind, label: actionSpec(done.kind)?.label ?? done.kind })) }));
    } catch {
      verdict = { approve: false, reason: "審核暫時無法完成，請改問客戶是否同意" };
    }
    // 理由與當時有沒有真人指示、已執行的操作也記下來，復盤時才看得出審核模型依據什麼判斷（2026-12-18 放寬審核後追蹤用）。
    store.logEvent("action_reviewed", ticket.channelId, { actionId: action.id, kind, approve: verdict.approve, reason: verdict.reason.slice(0, 300),
      staffInstructions: this.#staffInstructions(ticket.channelId).length, executedBefore: store.executedActions(ticket.channelId).length });
    await this.#decide(action.id, verdict.approve, { kind: "reviewer", id: "ai-reviewer" }, depth, verdict.reason);
  }

  /** 這張單最近一次有真人客服回覆或指示的時間：客服單裡的發言、回答 AI 的提問、請 AI 轉達。 */
  #staffRepliedAt(channelId: string, transcript: readonly TranscriptMessage[], now?: number): number | undefined {
    const times = [now ?? 0,
      ...transcript.filter(message => message.role === "staff").map(message => message.createdAt),
      ...this.deps.store.answeredRelays(channelId, 5).map(relay => relay.answeredAt ?? 0),
      ...this.deps.store.eventsFor(channelId).filter(event => event.type === "staff_relayed").map(event => event.at)];
    const latest = Math.max(...times);
    return latest > 0 ? latest : undefined;
  }

  /** 系統紀錄的真人客服指示（回答 AI 的提問、/ai 請ai轉達 的原文），最近 24 小時、依時間排序，給審核模型參考。 */
  #staffInstructions(channelId: string): { at: number; text: string }[] {
    const since = Date.now() - 24 * 60 * 60_000;
    const answers = this.deps.store.answeredRelays(channelId, 20)
      .filter(relay => relay.answer && (relay.answeredAt ?? 0) >= since)
      // 只放真人寫的回答：AI 寫的提問可能夾帶客戶原話，不能放進受信任的真人指示。
      .map(relay => ({ at: relay.answeredAt ?? relay.createdAt, text: `（回答 AI 的提問）${relay.answer!.slice(0, 800)}` }));
    const relays = this.deps.store.eventsFor(channelId)
      .filter(event => event.type === "staff_relayed" && event.at >= since && typeof event.data?.text === "string")
      .map(event => ({ at: event.at, text: `（請 AI 轉達給客戶）${String(event.data!.text).slice(0, 800)}` }));
    return [...answers, ...relays].sort((a, b) => a.at - b.at).slice(-12);
  }

  /** 給真人客服看的客服單脈絡（最近對話摘錄）。 */
  #context(ticket: TicketRecord): string {
    const recent = this.deps.store.transcript(ticket.channelId, 8);
    const lines = recent.map(message => `${message.role === "customer" ? "客戶" : message.role === "staff" ? "客服" : message.role === "agent" ? "AI" : "系統"}：${message.content.replace(/\s+/gu, " ").slice(0, 300)}`);
    return [`分類：${ticket.categoryLabel ?? "未知"}`, ...(ticket.serviceRef ? [`服務：${ticket.serviceRef}`] : []), ...lines].join("\n").slice(0, 3_000);
  }
}

/**
 * AI 這次回覆在回應哪些客戶訊息：從最新往回找，跳過 AI 剛送出的訊息，
 * 收集連續的客戶訊息，遇到更早的 AI 訊息就停（客服與系統訊息略過）。
 */
export function replySources(transcript: readonly TranscriptMessage[]): string[] {
  const sources: string[] = [];
  for (let index = transcript.length - 1; index >= 0; index--) {
    const message = transcript[index]!;
    if (message.role === "agent") { if (sources.length) break; continue; }
    if (message.role === "customer") sources.push(message.id);
  }
  return sources.reverse();
}
