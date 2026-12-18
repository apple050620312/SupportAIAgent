import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/** 客服單在代理眼中的狀態。 */
export type TicketState = "AI_ACTIVE" | "WAITING_STAFF" | "WAITING_APPROVAL" | "HUMAN" | "CLOSED";
export type DeliveryMode = "test" | "live";

export interface TicketRecord {
  readonly channelId: string;
  readonly guildId: string;
  /** 已驗證的開單客戶 Discord ID；是所有帳戶查詢唯一的身分來源。 */
  readonly customerId: string;
  readonly categoryId: string | null;
  readonly categoryLabel: string | null;
  readonly state: TicketState;
  readonly revision: number;
  readonly mode: DeliveryMode;
  /** 客戶選定（或開單時帶入）的服務代號，例如 whmcs-service:123。 */
  readonly serviceRef: string | null;
  /** 開單訊息帶的服務名稱（例如「臺灣｜Minecraft 性能主機 - TW-P-8G」），用來判斷知識適用的服務範圍。 */
  readonly serviceLabel: string | null;
  readonly reviewThreadId: string | null;
  /** 客戶在免責聲明後選的 AI 操作授權；null 表示尚未選擇。 */
  readonly permissionMode: PermissionMode | null;
  /** AI 請求關閉客服單的時間（客戶之後發言就清除）；null 表示沒有等待中的請求。 */
  readonly closeRequestedAt: number | null;
  /** 請求關閉後已提醒客戶的次數與最後提醒時間。 */
  readonly closeReminders: number;
  readonly closeRemindedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/**
 * AI 操作伺服器的授權模式（客戶在第一次操作前選擇，可在對話中明確授權調整）。
 * read_only：只能讀取；ask：每個操作用白話問客戶；auto：由審核模型決定；declined：客戶不同意 AI 操作伺服器。
 */
export type PermissionMode = "read_only" | "ask" | "auto" | "declined";
export const PERMISSION_MODES: readonly PermissionMode[] = ["read_only", "ask", "auto", "declined"];

export type TranscriptRole = "customer" | "staff" | "agent" | "system";
export interface TranscriptMessage {
  readonly id: string;
  readonly channelId: string;
  readonly role: TranscriptRole;
  readonly authorId: string | null;
  readonly content: string;
  readonly createdAt: number;
  /** 代理訊息在測試模式下未真正發給客戶。 */
  readonly delivered: boolean;
  /** 訊息附的圖片網址（只接受 Discord CDN，由代理在處理時下載）。 */
  readonly images?: readonly string[];
  /** 每張圖片由看圖模型寫成的文字說明（與 images 同順序；無法辨識的是 null）。 */
  readonly imageNotes?: readonly (string | null)[];
}

export type RelayStatus = "open" | "answered" | "cancelled";
export interface RelayRecord {
  readonly id: string;
  readonly channelId: string;
  readonly question: string;
  readonly context: string;
  readonly status: RelayStatus;
  readonly answer: string | null;
  readonly answeredBy: string | null;
  readonly managementMessageId: string | null;
  readonly createdAt: number;
  readonly answeredAt: number | null;
  /** 緊急（資料遺失、被入侵、服務中斷），提醒間隔較短。 */
  readonly urgent: boolean;
  /** 已提醒管理頻道的次數與最後提醒時間。 */
  readonly reminders: number;
  readonly remindedAt: number | null;
  /** 真人標示回答的適用範圍：general 可學習；once 只適用這次，不學習。 */
  readonly scope: "general" | "once" | null;
  /** 提問後的補充資料（多半來自客戶）；不改動 question，避免真人看到的問題與記錄不一致。 */
  readonly supplements: readonly string[];
}

/** 管理群裡有時效的訊息：問真人（含補充）、提醒、操作核准。 */
export type StaffNoticeKind = "relay" | "relay_reminder" | "action" | "follow_up" | "order";

/** 訂單審核紀錄（2026-12-15 訂單全自動審核）。outcome 為 null 表示訂單還在等待。 */
export type OrderOutcome = "accepted_by_ai" | "accepted" | "cancelled" | "fraud" | "other";
/** 審核卡顯示的客戶資料（只在內部的訂單審核與操作紀錄頻道顯示）。 */
export interface OrderCustomerSummary {
  readonly name: string | null; readonly company: string | null; readonly address: string | null; readonly region: string | null;
  readonly country: string | null; readonly status: string | null; readonly createdDate: string | null; readonly emailVerified: boolean | null;
  readonly hasPhone: boolean; readonly paymentMethod: string | null; readonly promoCode: string | null; readonly sameIpOtherClients: number;
}
export interface OrderReviewRecord {
  readonly orderId: string; readonly clientId: string; readonly number: string | null;
  readonly verdict: "accept" | "manual" | "unpaid"; readonly issue: string | null; readonly reasons: readonly string[];
  readonly summary: { readonly amount: string | null; readonly paymentStatus: string | null; readonly items: readonly string[]; readonly date: string | null;
    readonly customer?: OrderCustomerSummary };
  readonly mode: "suggest" | "auto"; readonly profileHash: string; readonly emailSentAt: number | null; readonly reminders: number;
  readonly outcome: OrderOutcome | null; readonly outcomeBy: string | null; readonly reviewedAt: number; readonly createdAt: number;
  readonly rulesVersion: number;
}
export interface OrderReviewStats {
  readonly reviewed: number; readonly suggestedAccept: number; readonly manual: number; readonly autoAccepted: number; readonly emailsSent: number;
  /** 建議模式下已有結果的訂單：AI 說接受、客服也接受／AI 說接受、客服取消／AI 說人工、客服接受／AI 說人工、客服取消。 */
  readonly agree: { readonly acceptAccepted: number; readonly acceptRejected: number; readonly manualAccepted: number; readonly manualRejected: number };
}
export interface StaffNotice {
  readonly messageId: string;
  readonly channelId: string;
  readonly kind: StaffNoticeKind;
  readonly refId: string;
  readonly createdAt: number;
}

export type ActionRisk = "low" | "high";
export type ActionStatus = "pending_customer" | "pending_staff" | "pending_review" | "approved" | "executed" | "rejected" | "failed" | "simulated" | "expired";
export interface ActionRecord {
  readonly id: string;
  readonly channelId: string;
  readonly kind: string;
  readonly serviceRef: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly risk: ActionRisk;
  readonly reason: string;
  readonly status: ActionStatus;
  readonly ticketRevision: number;
  readonly decidedBy: string | null;
  readonly result: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type KnowledgeKind = "fact" | "case";
export type KnowledgeStatus = "active" | "pending_owner" | "revoked" | "rejected";
export type KnowledgeSource = "staff_answer" | "staff_correction" | "resolved_ticket" | "history" | "owner";
export interface KnowledgeEntry {
  readonly id: string;
  readonly kind: KnowledgeKind;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly source: KnowledgeSource;
  /** 來源的非個資參考，例如 relay ID 或歷史客服單 ID；不得是客戶身分。 */
  readonly sourceRef: string | null;
  readonly sensitive: boolean;
  readonly status: KnowledgeStatus;
  readonly embedding: readonly number[] | null;
  readonly notifyMessageId: string | null;
  readonly createdAt: number;
  readonly decidedAt: number | null;
  readonly decidedBy: string | null;
  /** 這筆是另一筆知識的新版本（例如看圖重新擷取）；批准時舊版下架。 */
  readonly replaces: string | null;
  /** 這筆只是「建議下架 replaces 指的舊知識」，本身沒有可學內容。 */
  readonly retire: boolean;
  /** 適用的服務種類（例如「Minecraft Java 版」）；null 表示全部服務。 */
  readonly scopeKind: string | null;
  /** 適用的產品線（例如「Minecraft 性能主機」）；null 表示整個服務種類。 */
  readonly scopeLine: string | null;
}

export type FeedbackRating = "good" | "bad";
export interface FeedbackRecord {
  readonly id: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly rating: FeedbackRating;
  readonly reason: string | null;
  readonly correction: string | null;
  readonly staffId: string;
  readonly createdAt: number;
}

export type AgentEventType =
  | "admin_retry" | "admin_permission_reset" | "admin_pending_cancelled" | "suggestion_used" | "turn_interrupted"
  | "ticket_opened" | "turn" | "reply" | "ask_staff" | "staff_answered" | "handoff" | "human_takeover" | "staff_replied" | "staff_relayed" | "reacted" | "reaction_removed" | "returned_to_ai" | "reply_corrected"
  | "action_requested" | "action_executed" | "action_rejected" | "action_reviewed" | "permission_set" | "ticket_closed" | "learned" | "knowledge_revoked" | "knowledge_approved" | "knowledge_rejected" | "error"
  | "close_requested" | "close_request_cancelled" | "close_forced" | "ticket_reopened" | "reply_skipped" | "reply_deleted"
  | "close_judged" | "follow_up_reminded" | "action_expired"
  | "order_reviewed" | "order_auto_accepted" | "order_profile_email_sent" | "order_outcome" | "order_pinged" | "order_profile_rechecked";

/** 客服單代理每輪呼叫工具的統計（來自 turn 事件）。 */
export interface ToolUsage {
  readonly turns: number;
  /** 完全沒呼叫工具的輪數。 */
  readonly noTool: number;
  /** 有用到帳戶或伺服器工具（不只是搜尋知識或文件）的輪數。 */
  readonly accountTurns: number;
  readonly calls: number;
  /** 依呼叫次數由多到少。 */
  readonly tools: readonly { readonly name: string; readonly calls: number; readonly failures: number }[];
}

const KNOWLEDGE_TOOLS = new Set(["search_knowledge", "read_article", "list_doc_pages"]);

/** 營運統計（serviceStats）；沒有資料的欄位是 null。 */
export interface ServiceStats {
  readonly firstReplyMedianMs: number | null;
  readonly firstReplyMaxMs: number | null;
  readonly resolutionMedianMs: number | null;
  readonly staffWaitMedianMs: number | null;
  readonly staffWaitMaxMs: number | null;
  readonly staffAnswers: number;
  readonly turnMedianMs: number | null;
  readonly interruptions: number;
  readonly reviewed: number;
  readonly reviewApproved: number;
  readonly openRelays: number;
}

export interface AgentMetrics {
  readonly ticketsOpened: number;
  readonly ticketsClosed: number;
  /** 沒有真人接手的結案數（= closedAiOnly + closedStaffAssisted）。 */
  readonly closedWithoutHuman: number;
  /** AI 完全自己處理：沒問真人、沒人接手。 */
  readonly closedAiOnly: number;
  /** AI 問過真人、由 AI 轉述處理（橋樑模式），沒人接手。 */
  readonly closedStaffAssisted: number;
  /** 真人接手過的結案數。 */
  readonly closedHumanTakeover: number;
  readonly replies: number;
  readonly handoffs: number;
  readonly askStaff: number;
  readonly feedbackGood: number;
  readonly feedbackBad: number;
  readonly learned: number;
  readonly revoked: number;
}

type Row = Record<string, SQLInputValue>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tickets (
  channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, customer_id TEXT NOT NULL,
  category_id TEXT, category_label TEXT, state TEXT NOT NULL, revision INTEGER NOT NULL,
  mode TEXT NOT NULL, service_ref TEXT, review_thread_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, permission_mode TEXT, service_label TEXT,
  close_requested_at INTEGER, close_reminders INTEGER NOT NULL DEFAULT 0, close_reminded_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, role TEXT NOT NULL, author_id TEXT,
  content TEXT NOT NULL, created_at INTEGER NOT NULL, delivered INTEGER NOT NULL, images TEXT, image_notes TEXT
);
CREATE TABLE IF NOT EXISTS image_notes (hash TEXT PRIMARY KEY, note TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel_id, created_at);
CREATE TABLE IF NOT EXISTS relays (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, question TEXT NOT NULL, context TEXT NOT NULL,
  status TEXT NOT NULL, answer TEXT, answered_by TEXT, management_message_id TEXT,
  created_at INTEGER NOT NULL, answered_at INTEGER,
  urgent INTEGER NOT NULL DEFAULT 0, reminders INTEGER NOT NULL DEFAULT 0, reminded_at INTEGER, scope TEXT, supplements TEXT
);
CREATE INDEX IF NOT EXISTS relays_channel ON relays(channel_id, status);
CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, kind TEXT NOT NULL, service_ref TEXT NOT NULL,
  params TEXT NOT NULL, risk TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
  ticket_revision INTEGER NOT NULL, decided_by TEXT, result TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, tags TEXT NOT NULL,
  source TEXT NOT NULL, source_ref TEXT, sensitive INTEGER NOT NULL, status TEXT NOT NULL,
  embedding TEXT, notify_message_id TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT,
  replaces TEXT, retire INTEGER NOT NULL DEFAULT 0, scope_kind TEXT, scope_line TEXT
);
CREATE INDEX IF NOT EXISTS knowledge_status ON knowledge(status);
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_source_ref ON knowledge(source, source_ref) WHERE source_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, rating TEXT NOT NULL,
  reason TEXT, correction TEXT, staff_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS feedback_message ON feedback(message_id);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT, type TEXT NOT NULL, at INTEGER NOT NULL, data TEXT
);
CREATE INDEX IF NOT EXISTS events_at ON events(at);
CREATE TABLE IF NOT EXISTS model_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, channel_id TEXT, purpose TEXT NOT NULL, model TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, reasoning INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS model_usage_at ON model_usage(at);
CREATE TABLE IF NOT EXISTS reply_links (
  reply_id TEXT NOT NULL, source_id TEXT NOT NULL, channel_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  source_deleted INTEGER NOT NULL DEFAULT 0, reply_deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (reply_id, source_id)
);
CREATE INDEX IF NOT EXISTS reply_links_source ON reply_links(source_id);
CREATE INDEX IF NOT EXISTS reply_links_created ON reply_links(created_at);
CREATE TABLE IF NOT EXISTS staff_notices (
  message_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS order_reviews (
  order_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, number TEXT, verdict TEXT NOT NULL, issue TEXT, reasons TEXT NOT NULL,
  summary TEXT NOT NULL, mode TEXT NOT NULL, profile_hash TEXT NOT NULL, email_sent_at INTEGER, reminders INTEGER NOT NULL DEFAULT 0,
  outcome TEXT, outcome_by TEXT, reviewed_at INTEGER NOT NULL, created_at INTEGER NOT NULL, rules_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS order_reviews_outcome ON order_reviews(outcome);
`;

function str(row: Row, key: string): string {
  const value = row[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return value.toString();
  throw new Error(`資料庫欄位 ${key} 不是文字`);
}
function optStr(row: Row, key: string): string | null { return row[key] === null || row[key] === undefined ? null : str(row, key); }
function num(row: Row, key: string): number { return Number(row[key]); }
function optNum(row: Row, key: string): number | null { return row[key] === null || row[key] === undefined ? null : Number(row[key]); }
function orderReviewFrom(row: Row): OrderReviewRecord {
  return {
    orderId: str(row, "order_id"), clientId: str(row, "client_id"), number: optStr(row, "number"),
    verdict: str(row, "verdict") as OrderReviewRecord["verdict"], issue: optStr(row, "issue"),
    reasons: JSON.parse(str(row, "reasons")) as string[], summary: JSON.parse(str(row, "summary")) as OrderReviewRecord["summary"],
    mode: str(row, "mode") as OrderReviewRecord["mode"], profileHash: str(row, "profile_hash"), emailSentAt: optNum(row, "email_sent_at"),
    reminders: num(row, "reminders"), outcome: optStr(row, "outcome") as OrderOutcome | null, outcomeBy: optStr(row, "outcome_by"),
    reviewedAt: num(row, "reviewed_at"), createdAt: num(row, "created_at"), rulesVersion: num(row, "rules_version")
  };
}

function ticketFrom(row: Row): TicketRecord {
  return {
    channelId: str(row, "channel_id"), guildId: str(row, "guild_id"), customerId: str(row, "customer_id"),
    categoryId: optStr(row, "category_id"), categoryLabel: optStr(row, "category_label"),
    state: str(row, "state") as TicketState, revision: num(row, "revision"), mode: str(row, "mode") as DeliveryMode,
    serviceRef: optStr(row, "service_ref"), serviceLabel: optStr(row, "service_label"), reviewThreadId: optStr(row, "review_thread_id"),
    permissionMode: (optStr(row, "permission_mode") as PermissionMode | null),
    closeRequestedAt: typeof row.close_requested_at === "number" ? row.close_requested_at : null,
    closeReminders: typeof row.close_reminders === "number" ? row.close_reminders : 0,
    closeRemindedAt: typeof row.close_reminded_at === "number" ? row.close_reminded_at : null,
    createdAt: num(row, "created_at"), updatedAt: num(row, "updated_at")
  };
}
function messageFrom(row: Row): TranscriptMessage {
  return {
    id: str(row, "id"), channelId: str(row, "channel_id"), role: str(row, "role") as TranscriptRole,
    authorId: optStr(row, "author_id"), content: str(row, "content"), createdAt: num(row, "created_at"),
    delivered: num(row, "delivered") === 1,
    ...(typeof row.images === "string" ? { images: JSON.parse(row.images) as string[] } : {}),
    ...(typeof row.image_notes === "string" ? { imageNotes: JSON.parse(row.image_notes) as (string | null)[] } : {})
  };
}
function relayFrom(row: Row): RelayRecord {
  return {
    id: str(row, "id"), channelId: str(row, "channel_id"), question: str(row, "question"), context: str(row, "context"),
    status: str(row, "status") as RelayStatus, answer: optStr(row, "answer"), answeredBy: optStr(row, "answered_by"),
    managementMessageId: optStr(row, "management_message_id"), createdAt: num(row, "created_at"), answeredAt: optNum(row, "answered_at"),
    urgent: num(row, "urgent") === 1, reminders: num(row, "reminders"), remindedAt: optNum(row, "reminded_at"),
    scope: (optStr(row, "scope") as RelayRecord["scope"]) ?? null,
    supplements: typeof row.supplements === "string" ? JSON.parse(row.supplements) as string[] : []
  };
}
function actionFrom(row: Row): ActionRecord {
  return {
    id: str(row, "id"), channelId: str(row, "channel_id"), kind: str(row, "kind"), serviceRef: str(row, "service_ref"),
    params: JSON.parse(str(row, "params")) as Record<string, unknown>, risk: str(row, "risk") as ActionRisk,
    reason: str(row, "reason"), status: str(row, "status") as ActionStatus, ticketRevision: num(row, "ticket_revision"),
    decidedBy: optStr(row, "decided_by"), result: optStr(row, "result"), createdAt: num(row, "created_at"), updatedAt: num(row, "updated_at")
  };
}
function knowledgeFrom(row: Row): KnowledgeEntry {
  const embedding = optStr(row, "embedding");
  return {
    id: str(row, "id"), kind: str(row, "kind") as KnowledgeKind, title: str(row, "title"), body: str(row, "body"),
    tags: JSON.parse(str(row, "tags")) as string[], source: str(row, "source") as KnowledgeSource, sourceRef: optStr(row, "source_ref"),
    sensitive: num(row, "sensitive") === 1, status: str(row, "status") as KnowledgeStatus,
    embedding: embedding ? JSON.parse(embedding) as number[] : null, notifyMessageId: optStr(row, "notify_message_id"),
    createdAt: num(row, "created_at"), decidedAt: optNum(row, "decided_at"), decidedBy: optStr(row, "decided_by"),
    replaces: optStr(row, "replaces"), retire: num(row, "retire") === 1,
    scopeKind: optStr(row, "scope_kind"), scopeLine: optStr(row, "scope_line")
  };
}
function feedbackFrom(row: Row): FeedbackRecord {
  return {
    id: str(row, "id"), channelId: str(row, "channel_id"), messageId: str(row, "message_id"),
    rating: str(row, "rating") as FeedbackRating, reason: optStr(row, "reason"), correction: optStr(row, "correction"),
    staffId: str(row, "staff_id"), createdAt: num(row, "created_at")
  };
}

export interface NewTicket {
  channelId: string; guildId: string; customerId: string;
  categoryId?: string | null; categoryLabel?: string | null; mode: DeliveryMode; serviceRef?: string | null; serviceLabel?: string | null;
}
export interface NewKnowledge {
  kind: KnowledgeKind; title: string; body: string; tags?: readonly string[]; source: KnowledgeSource;
  sourceRef?: string | null; sensitive: boolean; embedding?: readonly number[] | null;
  /** 知識實際發生的時間（例如歷史客服單的日期）；預設為寫入時間。 */
  createdAt?: number;
  /** 一律交給擁有者審核，不論是否敏感。 */
  review?: boolean;
  replaces?: string | null;
  retire?: boolean;
  scopeKind?: string | null;
  scopeLine?: string | null;
}

/** 代理的持久狀態（ADR 0009）。所有方法同步執行，單一程序內天然序列化。 */
export class AgentStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(path: string, options: { now?: () => number } = {}) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
    // 既有資料庫補上後來新增的欄位。
    const messageColumns = (this.#db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map(column => column.name);
    const ticketColumns = (this.#db.prepare("PRAGMA table_info(tickets)").all() as { name: string }[]).map(column => column.name);
    if (!ticketColumns.includes("permission_mode")) this.#db.exec("ALTER TABLE tickets ADD COLUMN permission_mode TEXT");
    if (!ticketColumns.includes("close_requested_at")) {
      this.#db.exec(`ALTER TABLE tickets ADD COLUMN close_requested_at INTEGER; ALTER TABLE tickets ADD COLUMN close_reminders INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tickets ADD COLUMN close_reminded_at INTEGER`);
    }
    if (!messageColumns.includes("images")) this.#db.exec("ALTER TABLE messages ADD COLUMN images TEXT");
    if (!messageColumns.includes("image_notes")) this.#db.exec("ALTER TABLE messages ADD COLUMN image_notes TEXT");
    if (!messageColumns.includes("deleted")) this.#db.exec("ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    const orderColumns = (this.#db.prepare("PRAGMA table_info(order_reviews)").all() as { name: string }[]).map(column => column.name);
    if (!orderColumns.includes("rules_version")) this.#db.exec("ALTER TABLE order_reviews ADD COLUMN rules_version INTEGER NOT NULL DEFAULT 1");
    const knowledgeColumns = (this.#db.prepare("PRAGMA table_info(knowledge)").all() as { name: string }[]).map(column => column.name);
    const relayColumns = (this.#db.prepare("PRAGMA table_info(relays)").all() as { name: string }[]).map(column => column.name);
    if (!relayColumns.includes("urgent")) {
      this.#db.exec(`ALTER TABLE relays ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0; ALTER TABLE relays ADD COLUMN reminders INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE relays ADD COLUMN reminded_at INTEGER; ALTER TABLE relays ADD COLUMN scope TEXT`);
    }
    if (!relayColumns.includes("supplements")) this.#db.exec("ALTER TABLE relays ADD COLUMN supplements TEXT");
    if (!knowledgeColumns.includes("replaces")) this.#db.exec("ALTER TABLE knowledge ADD COLUMN replaces TEXT; ALTER TABLE knowledge ADD COLUMN retire INTEGER NOT NULL DEFAULT 0");
    if (!knowledgeColumns.includes("scope_kind")) this.#db.exec("ALTER TABLE knowledge ADD COLUMN scope_kind TEXT; ALTER TABLE knowledge ADD COLUMN scope_line TEXT");
    if (!ticketColumns.includes("service_label")) this.#db.exec("ALTER TABLE tickets ADD COLUMN service_label TEXT");
    this.#now = options.now ?? Date.now;
  }

  close(): void { this.#db.close(); }

  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  // ── 客服單 ────────────────────────────────────────────────

  /** 新增客服單；已存在時不覆寫，回傳既有紀錄。 */
  openTicket(ticket: NewTicket): TicketRecord {
    const now = this.#now();
    this.#db.prepare(`INSERT OR IGNORE INTO tickets (channel_id, guild_id, customer_id, category_id, category_label, state, revision, mode, service_ref, service_label, review_thread_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'AI_ACTIVE', 0, ?, ?, ?, NULL, ?, ?)`).run(
      ticket.channelId, ticket.guildId, ticket.customerId, ticket.categoryId ?? null, ticket.categoryLabel ?? null,
      ticket.mode, ticket.serviceRef ?? null, ticket.serviceLabel ?? null, now, now);
    return this.getTicket(ticket.channelId)!;
  }

  getTicket(channelId: string): TicketRecord | null {
    const row = this.#db.prepare("SELECT * FROM tickets WHERE channel_id = ?").get(channelId) as Row | undefined;
    return row ? ticketFrom(row) : null;
  }

  /** 同一位客戶在 since 之後開的其他客服單（新到舊）。 */
  customerTickets(customerId: string, since: number, excludeChannelId: string, limit = 5): TicketRecord[] {
    const rows = this.#db.prepare("SELECT * FROM tickets WHERE customer_id = ? AND created_at >= ? AND channel_id != ? ORDER BY created_at DESC LIMIT ?")
      .all(customerId, since, excludeChannelId, limit) as Row[];
    return rows.map(ticketFrom);
  }

  listTickets(states: readonly TicketState[]): TicketRecord[] {
    if (!states.length) return [];
    const rows = this.#db.prepare(`SELECT * FROM tickets WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY created_at`)
      .all(...states) as Row[];
    return rows.map(ticketFrom);
  }

  /**
   * 以 revision 比對寫入狀態。expectedRevision 不符時回傳 null，呼叫端應放棄這次轉換。
   * 只有 state 改變時 revision 遞增；其他欄位（服務、討論串）不影響投遞資格。
   */
  updateTicket(channelId: string, patch: Partial<Pick<TicketRecord, "state" | "serviceRef" | "serviceLabel" | "reviewThreadId" | "mode" | "categoryLabel" | "permissionMode">>,
    expectedRevision?: number): TicketRecord | null {
    const current = this.getTicket(channelId);
    if (!current || (expectedRevision !== undefined && current.revision !== expectedRevision)) return null;
    const next = { ...current, ...patch };
    const revision = patch.state !== undefined && patch.state !== current.state ? current.revision + 1 : current.revision;
    const result = this.#db.prepare(`UPDATE tickets SET state = ?, service_ref = ?, service_label = ?, review_thread_id = ?, mode = ?, category_label = ?, permission_mode = ?, revision = ?, updated_at = ?
      WHERE channel_id = ? AND revision = ?`).run(next.state, next.serviceRef, next.serviceLabel, next.reviewThreadId, next.mode, next.categoryLabel, next.permissionMode,
      revision, this.#now(), channelId, current.revision);
    return result.changes ? this.getTicket(channelId) : null;
  }

  /** 記錄 AI 已請求關閉（重新計算提醒）。 */
  markCloseRequested(channelId: string): void {
    this.#db.prepare("UPDATE tickets SET close_requested_at = ?, close_reminders = 0, close_reminded_at = NULL WHERE channel_id = ?").run(this.#now(), channelId);
  }

  markCloseReminded(channelId: string): void {
    this.#db.prepare("UPDATE tickets SET close_reminders = close_reminders + 1, close_reminded_at = ? WHERE channel_id = ? AND close_requested_at IS NOT NULL")
      .run(this.#now(), channelId);
  }

  /** 客戶回覆、真人接手或請求被取消時清除。 */
  clearCloseRequest(channelId: string): void {
    this.#db.prepare("UPDATE tickets SET close_requested_at = NULL, close_reminders = 0, close_reminded_at = NULL WHERE channel_id = ? AND close_requested_at IS NOT NULL")
      .run(channelId);
  }

  // ── 逐字稿 ────────────────────────────────────────────────

  /** 依 Discord 訊息 ID 去重；重複加入回傳 false。 */
  appendMessage(message: Omit<TranscriptMessage, "createdAt"> & { createdAt?: number }): boolean {
    const result = this.#db.prepare(`INSERT OR IGNORE INTO messages (id, channel_id, role, author_id, content, created_at, delivered, images, image_notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(message.id, message.channelId, message.role, message.authorId, message.content,
      message.createdAt ?? this.#now(), message.delivered ? 1 : 0, message.images?.length ? JSON.stringify(message.images) : null,
      message.imageNotes?.length ? JSON.stringify(message.imageNotes) : null);
    return result.changes > 0;
  }

  /** 存下訊息圖片的文字說明。 */
  setImageNotes(messageId: string, notes: readonly (string | null)[]): void {
    this.#db.prepare("UPDATE messages SET image_notes = ? WHERE id = ?").run(JSON.stringify(notes), messageId);
  }

  getMessage(id: string): TranscriptMessage | null {
    const row = this.#db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Row | undefined;
    return row ? messageFrom(row) : null;
  }

  /** 看圖說明快取（依圖片雜湊）。 */
  getImageNote(hash: string): string | null {
    const row = this.#db.prepare("SELECT note FROM image_notes WHERE hash = ?").get(hash) as { note: string } | undefined;
    return row?.note ?? null;
  }

  putImageNote(hash: string, note: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO image_notes (hash, note, created_at) VALUES (?, ?, ?)").run(hash, note, this.#now());
  }

  hasMessage(id: string): boolean {
    return this.#db.prepare("SELECT 1 FROM messages WHERE id = ?").get(id) !== undefined;
  }

  /** 最近的 limit 則訊息，依時間由舊到新。 */
  transcript(channelId: string, limit = 60): TranscriptMessage[] {
    const rows = this.#db.prepare(`SELECT * FROM (SELECT *, rowid AS seq FROM messages WHERE channel_id = ? AND deleted = 0 ORDER BY created_at DESC, rowid DESC LIMIT ?)
      ORDER BY created_at ASC, seq ASC`).all(channelId, limit) as Row[];
    return rows.map(messageFrom);
  }

  /** 訊息在 Discord 上被刪除：保留紀錄（去重用），但不再出現在逐字稿。 */
  markMessageDeleted(id: string): void {
    this.#db.prepare("UPDATE messages SET deleted = 1 WHERE id = ?").run(id);
  }

  // ── AI 回覆與來源訊息的對應（來源被刪就刪掉 AI 的回覆） ──────

  /** 記錄 AI 的回覆（可能分成多則）是在回應哪些訊息。 */
  linkReplies(channelId: string, replyIds: readonly string[], sourceIds: readonly string[]): void {
    if (!replyIds.length || !sourceIds.length) return;
    const insert = this.#db.prepare("INSERT OR IGNORE INTO reply_links (reply_id, source_id, channel_id, created_at) VALUES (?, ?, ?, ?)");
    const at = this.#now();
    this.transaction(() => { for (const reply of replyIds) for (const source of sourceIds) insert.run(reply, source, channelId, at); });
  }

  /**
   * 來源訊息被刪除；回傳因此該刪除的 AI 回覆（它回應的訊息已全部被刪、自己還沒刪）。
   * 只刪掉其中一部分來源時保留回覆，避免客戶刪一句「你好」就把整段解答刪掉。
   */
  sourceDeleted(sourceId: string): { replyId: string; channelId: string }[] {
    this.#db.prepare("UPDATE reply_links SET source_deleted = 1 WHERE source_id = ?").run(sourceId);
    return (this.#db.prepare(`SELECT reply_id, MIN(channel_id) AS channel_id FROM reply_links
      WHERE reply_id IN (SELECT reply_id FROM reply_links WHERE source_id = ?)
      GROUP BY reply_id HAVING MIN(source_deleted) = 1 AND MAX(reply_deleted) = 0`).all(sourceId) as Row[])
      .map(row => ({ replyId: str(row, "reply_id"), channelId: str(row, "channel_id") }));
  }

  /** AI 的回覆已刪除（被代理刪掉或被人手動刪掉）。 */
  replyDeleted(replyId: string): void {
    this.#db.prepare("UPDATE reply_links SET reply_deleted = 1 WHERE reply_id = ?").run(replyId);
  }

  /** since 之後、AI 回覆還在的對應（重新啟動時用來補查離線期間被刪的訊息）。 */
  liveReplyLinks(since: number): { replyId: string; channelId: string; sourceIds: string[] }[] {
    const rows = this.#db.prepare(`SELECT reply_id, channel_id, source_id FROM reply_links
      WHERE created_at >= ? AND reply_deleted = 0 AND source_deleted = 0 ORDER BY created_at, reply_id`).all(since) as Row[];
    const grouped = new Map<string, { replyId: string; channelId: string; sourceIds: string[] }>();
    for (const row of rows) {
      const replyId = str(row, "reply_id");
      const entry = grouped.get(replyId) ?? { replyId, channelId: str(row, "channel_id"), sourceIds: [] };
      entry.sourceIds.push(str(row, "source_id"));
      grouped.set(replyId, entry);
    }
    return [...grouped.values()];
  }

  /** 刪除超過追蹤期限的對應。 */
  pruneReplyLinks(before: number): number {
    return Number(this.#db.prepare("DELETE FROM reply_links WHERE created_at < ?").run(before).changes);
  }

  // ── 問真人 ────────────────────────────────────────────────

  createRelay(channelId: string, question: string, context: string, options: { urgent?: boolean } = {}): RelayRecord {
    const id = randomUUID();
    this.#db.prepare(`INSERT INTO relays (id, channel_id, question, context, status, answer, answered_by, management_message_id, created_at, answered_at, urgent)
      VALUES (?, ?, ?, ?, 'open', NULL, NULL, NULL, ?, NULL, ?)`).run(id, channelId, question, context, this.#now(), options.urgent ? 1 : 0);
    return this.getRelay(id)!;
  }

  /** 尚未回答的問題補充資料（客戶後來提供的內容）；變成緊急時一併標記。 */
  supplementRelay(id: string, supplement: string, options: { urgent?: boolean } = {}): RelayRecord | null {
    return this.transaction(() => {
      const relay = this.getRelay(id);
      if (relay?.status !== "open") return null;
      const supplements = [...relay.supplements, supplement.slice(0, 1_500)].slice(-10);
      this.#db.prepare("UPDATE relays SET supplements = ?, urgent = max(urgent, ?) WHERE id = ? AND status = 'open'")
        .run(JSON.stringify(supplements), options.urgent ? 1 : 0, id);
      return this.getRelay(id);
    });
  }

  /** 所有頻道中尚未回答的問題（提醒用）。 */
  allOpenRelays(): RelayRecord[] {
    return (this.#db.prepare("SELECT * FROM relays WHERE status = 'open' ORDER BY created_at").all() as Row[]).map(relayFrom);
  }

  markRelayReminded(id: string): void {
    this.#db.prepare("UPDATE relays SET reminders = reminders + 1, reminded_at = ? WHERE id = ? AND status = 'open'").run(this.#now(), id);
  }

  getRelay(id: string): RelayRecord | null {
    const row = this.#db.prepare("SELECT * FROM relays WHERE id = ?").get(id) as Row | undefined;
    return row ? relayFrom(row) : null;
  }

  openRelays(channelId: string): RelayRecord[] {
    return (this.#db.prepare("SELECT * FROM relays WHERE channel_id = ? AND status = 'open' ORDER BY created_at").all(channelId) as Row[]).map(relayFrom);
  }

  /** 這張客服單已回答的問真人（依時間排序，最多 limit 筆最新的）。 */
  answeredRelays(channelId: string, limit = 10): RelayRecord[] {
    return (this.#db.prepare("SELECT * FROM relays WHERE channel_id = ? AND status = 'answered' ORDER BY created_at DESC LIMIT ?").all(channelId, limit) as Row[])
      .map(relayFrom).reverse();
  }

  setRelayMessage(id: string, messageId: string): void {
    this.#db.prepare("UPDATE relays SET management_message_id = ? WHERE id = ?").run(messageId, id);
  }

  /** 只有開啟中的問題能被回答一次。 */
  answerRelay(id: string, answer: string, staffId: string, scope: "general" | "once" = "general"): RelayRecord | null {
    const result = this.#db.prepare("UPDATE relays SET status = 'answered', answer = ?, answered_by = ?, answered_at = ?, scope = ? WHERE id = ? AND status = 'open'")
      .run(answer, staffId, this.#now(), scope, id);
    return result.changes ? this.getRelay(id) : null;
  }

  cancelRelays(channelId: string): void {
    this.#db.prepare("UPDATE relays SET status = 'cancelled' WHERE channel_id = ? AND status = 'open'").run(channelId);
  }

  // ── 管理群的即時訊息（處理完或過期後刪除） ────────────────

  getOrderReview(orderId: string): OrderReviewRecord | null {
    const row = this.#db.prepare("SELECT * FROM order_reviews WHERE order_id = ?").get(orderId) as Row | undefined;
    return row ? orderReviewFrom(row) : null;
  }

  /** 儲存（或重審後覆寫）審核結果；重審會清掉提醒次數，但保留寄信時間與建立時間。 */
  saveOrderReview(review: { orderId: string; clientId: string; number: string | null; verdict: OrderReviewRecord["verdict"]; issue: string | null;
    reasons: readonly string[]; summary: OrderReviewRecord["summary"]; mode: OrderReviewRecord["mode"]; profileHash: string; rulesVersion?: number }): OrderReviewRecord {
    const now = this.#now();
    this.#db.prepare(`INSERT INTO order_reviews (order_id, client_id, number, verdict, issue, reasons, summary, mode, profile_hash, reviewed_at, created_at, rules_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_id) DO UPDATE SET verdict = excluded.verdict, issue = excluded.issue, reasons = excluded.reasons, summary = excluded.summary,
        mode = excluded.mode, profile_hash = excluded.profile_hash, reminders = 0, reviewed_at = excluded.reviewed_at, rules_version = excluded.rules_version`)
      .run(review.orderId, review.clientId, review.number, review.verdict, review.issue, JSON.stringify(review.reasons), JSON.stringify(review.summary),
        review.mode, review.profileHash, now, now, review.rulesVersion ?? 1);
    return this.getOrderReview(review.orderId)!;
  }

  setOrderOutcome(orderId: string, outcome: OrderOutcome, by: string | null = null): void {
    this.#db.prepare("UPDATE order_reviews SET outcome = ?, outcome_by = ? WHERE order_id = ? AND outcome IS NULL").run(outcome, by, orderId);
  }

  markOrderEmailSent(orderId: string): void {
    this.#db.prepare("UPDATE order_reviews SET email_sent_at = ? WHERE order_id = ?").run(this.#now(), orderId);
  }

  markOrderReminded(orderId: string): void {
    this.#db.prepare("UPDATE order_reviews SET reminders = reminders + 1 WHERE order_id = ?").run(orderId);
  }

  /** 還沒有結果的訂單審核。 */
  openOrderReviews(): OrderReviewRecord[] {
    return (this.#db.prepare("SELECT * FROM order_reviews WHERE outcome IS NULL ORDER BY created_at").all() as Row[]).map(orderReviewFrom);
  }

  orderReviewStats(since: number): OrderReviewStats {
    const rowsSince = (this.#db.prepare("SELECT * FROM order_reviews WHERE reviewed_at >= ? AND verdict != 'unpaid'").all(since) as Row[]).map(orderReviewFrom);
    const suggest = rowsSince.filter(review => review.mode === "suggest" && review.outcome !== null && review.outcome !== "other");
    const accepted = (review: OrderReviewRecord) => review.outcome === "accepted" || review.outcome === "accepted_by_ai";
    return {
      reviewed: rowsSince.length,
      suggestedAccept: rowsSince.filter(review => review.verdict === "accept").length,
      manual: rowsSince.filter(review => review.verdict === "manual").length,
      autoAccepted: rowsSince.filter(review => review.outcome === "accepted_by_ai").length,
      emailsSent: rowsSince.filter(review => review.emailSentAt !== null).length,
      agree: {
        acceptAccepted: suggest.filter(review => review.verdict === "accept" && accepted(review)).length,
        acceptRejected: suggest.filter(review => review.verdict === "accept" && !accepted(review)).length,
        manualAccepted: suggest.filter(review => review.verdict === "manual" && accepted(review)).length,
        manualRejected: suggest.filter(review => review.verdict === "manual" && !accepted(review)).length
      }
    };
  }

  addStaffNotice(notice: { messageId: string; channelId: string; kind: StaffNoticeKind; refId: string }): void {
    this.#db.prepare("INSERT OR IGNORE INTO staff_notices (message_id, channel_id, kind, ref_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(notice.messageId, notice.channelId, notice.kind, notice.refId, this.#now());
  }

  staffNotices(): StaffNotice[] {
    return (this.#db.prepare("SELECT * FROM staff_notices ORDER BY created_at").all() as Row[]).map(row => ({
      messageId: row.message_id as string, channelId: row.channel_id as string, kind: row.kind as StaffNoticeKind,
      refId: row.ref_id as string, createdAt: Number(row.created_at) }));
  }

  removeStaffNotice(messageId: string): void {
    this.#db.prepare("DELETE FROM staff_notices WHERE message_id = ?").run(messageId);
  }

  // ── 操作 ──────────────────────────────────────────────────

  createAction(action: { channelId: string; kind: string; serviceRef: string; params: Record<string, unknown>; risk: ActionRisk;
    reason: string; status: ActionStatus; ticketRevision: number }): ActionRecord {
    const id = randomUUID();
    const now = this.#now();
    this.#db.prepare(`INSERT INTO actions (id, channel_id, kind, service_ref, params, risk, reason, status, ticket_revision, decided_by, result, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`).run(id, action.channelId, action.kind, action.serviceRef,
      JSON.stringify(action.params), action.risk, action.reason, action.status, action.ticketRevision, now, now);
    return this.getAction(id)!;
  }

  getAction(id: string): ActionRecord | null {
    const row = this.#db.prepare("SELECT * FROM actions WHERE id = ?").get(id) as Row | undefined;
    return row ? actionFrom(row) : null;
  }

  /** 這張單已經實際執行完成的操作（依時間排序）；給審核模型核對「已經先備份」之類的說法。 */
  executedActions(channelId: string, limit = 30): ActionRecord[] {
    return (this.#db.prepare("SELECT * FROM actions WHERE channel_id = ? AND status = 'executed' ORDER BY created_at DESC LIMIT ?")
      .all(channelId, limit) as Row[]).map(actionFrom).reverse();
  }

  pendingActions(channelId: string): ActionRecord[] {
    return (this.#db.prepare("SELECT * FROM actions WHERE channel_id = ? AND status IN ('pending_customer', 'pending_staff') ORDER BY created_at")
      .all(channelId) as Row[]).map(actionFrom);
  }

  /** 狀態比對轉換；from 不符時回傳 null（例如已被別人決定）。 */
  transitionAction(id: string, from: readonly ActionStatus[], to: ActionStatus, patch: { decidedBy?: string; result?: string } = {}): ActionRecord | null {
    const current = this.getAction(id);
    if (!current || !from.includes(current.status)) return null;
    const result = this.#db.prepare("UPDATE actions SET status = ?, decided_by = COALESCE(?, decided_by), result = COALESCE(?, result), updated_at = ? WHERE id = ? AND status = ?")
      .run(to, patch.decidedBy ?? null, patch.result ?? null, this.#now(), id, current.status);
    return result.changes ? this.getAction(id) : null;
  }

  expireActions(channelId: string): ActionRecord[] {
    const pending = this.pendingActions(channelId);
    for (const action of pending) this.transitionAction(action.id, ["pending_customer", "pending_staff"], "expired");
    return pending;
  }

  // ── 知識 ──────────────────────────────────────────────────

  /** 同一來源參考只會學一次；重複時回傳 null。 */
  addKnowledge(entry: NewKnowledge): KnowledgeEntry | null {
    const id = randomUUID();
    const status: KnowledgeStatus = entry.sensitive || entry.review || entry.retire ? "pending_owner" : "active";
    const result = this.#db.prepare(`INSERT OR IGNORE INTO knowledge (id, kind, title, body, tags, source, source_ref, sensitive, status, embedding, notify_message_id, created_at, decided_at, decided_by, replaces, retire, scope_kind, scope_line)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, ?)`).run(id, entry.kind, entry.title, entry.body,
      JSON.stringify(entry.tags ?? []), entry.source, entry.sourceRef ?? null, entry.sensitive ? 1 : 0, status,
      entry.embedding ? JSON.stringify(entry.embedding) : null, entry.createdAt ?? this.#now(), entry.replaces ?? null, entry.retire ? 1 : 0,
      entry.scopeKind ?? null, entry.scopeLine ?? null);
    return result.changes ? this.getKnowledge(id) : null;
  }

  getKnowledge(id: string): KnowledgeEntry | null {
    const row = this.#db.prepare("SELECT * FROM knowledge WHERE id = ?").get(id) as Row | undefined;
    return row ? knowledgeFrom(row) : null;
  }

  knowledgeBySource(source: KnowledgeSource, sourceRef: string): KnowledgeEntry | null {
    const row = this.#db.prepare("SELECT * FROM knowledge WHERE source = ? AND source_ref = ?").get(source, sourceRef) as Row | undefined;
    return row ? knowledgeFrom(row) : null;
  }

  hasKnowledgeSource(source: KnowledgeSource, sourceRef: string): boolean {
    return this.#db.prepare("SELECT 1 FROM knowledge WHERE source = ? AND source_ref = ?").get(source, sourceRef) !== undefined;
  }

  activeKnowledge(): KnowledgeEntry[] {
    return (this.#db.prepare("SELECT * FROM knowledge WHERE status = 'active' ORDER BY created_at").all() as Row[]).map(knowledgeFrom);
  }

  listKnowledge(status?: KnowledgeStatus, limit = 50): KnowledgeEntry[] {
    const rows = status
      ? this.#db.prepare("SELECT * FROM knowledge WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(status, limit)
      : this.#db.prepare("SELECT * FROM knowledge ORDER BY created_at DESC LIMIT ?").all(limit);
    return (rows as Row[]).map(knowledgeFrom);
  }

  /** 生效或待批准、還沒有嵌入向量的知識（補建向量用）。 */
  knowledgeWithoutEmbedding(): KnowledgeEntry[] {
    return (this.#db.prepare("SELECT * FROM knowledge WHERE embedding IS NULL AND status IN ('active', 'pending_owner') ORDER BY created_at").all() as Row[]).map(knowledgeFrom);
  }

  setKnowledgeEmbedding(id: string, embedding: readonly number[]): void {
    this.#db.prepare("UPDATE knowledge SET embedding = ? WHERE id = ?").run(JSON.stringify(embedding), id);
  }

  setKnowledgeNotifyMessage(id: string, messageId: string): void {
    this.#db.prepare("UPDATE knowledge SET notify_message_id = ? WHERE id = ?").run(messageId, id);
  }

  /** 擁有者審核時修改內容；舊的嵌入向量失效，需重新建立。 */
  editKnowledge(id: string, patch: { title: string; body: string }): KnowledgeEntry | null {
    const result = this.#db.prepare("UPDATE knowledge SET title = ?, body = ?, embedding = NULL WHERE id = ?").run(patch.title, patch.body, id);
    return result.changes ? this.getKnowledge(id) : null;
  }

  /** 撤銷（active→revoked）、批准（pending_owner→active）、拒絕（pending_owner→rejected）、恢復（revoked→active）。 */
  decideKnowledge(id: string, from: readonly KnowledgeStatus[], to: KnowledgeStatus, by: string): KnowledgeEntry | null {
    const current = this.getKnowledge(id);
    if (!current || !from.includes(current.status)) return null;
    const result = this.#db.prepare("UPDATE knowledge SET status = ?, decided_at = ?, decided_by = ? WHERE id = ? AND status = ?")
      .run(to, this.#now(), by, id, current.status);
    return result.changes ? this.getKnowledge(id) : null;
  }

  /**
   * 擁有者審核待批准知識。批准一般條目即生效；批准新版本時舊版下架（生效中→撤銷、待批准→拒絕）；
   * 批准「建議下架」只下架舊版，本身不生效。拒絕則舊版維持原狀。
   */
  reviewKnowledge(id: string, decision: "approve" | "reject", by: string): KnowledgeEntry | null {
    return this.transaction(() => {
      const entry = this.getKnowledge(id);
      if (entry?.status !== "pending_owner") return null;
      if (decision === "reject") return this.decideKnowledge(id, ["pending_owner"], "rejected", by);
      const result = this.decideKnowledge(id, ["pending_owner"], entry.retire ? "revoked" : "active", by);
      if (result && entry.replaces) {
        const old = this.getKnowledge(entry.replaces);
        if (old?.status === "active") this.decideKnowledge(old.id, ["active"], "revoked", by);
        else if (old?.status === "pending_owner") this.decideKnowledge(old.id, ["pending_owner"], "rejected", by);
      }
      return result;
    });
  }

  // ── 回饋與指標 ────────────────────────────────────────────

  /** 每則代理訊息只接受一次回饋；重複回傳 null。 */
  addFeedback(feedback: Omit<FeedbackRecord, "id" | "createdAt">): FeedbackRecord | null {
    const id = randomUUID();
    const result = this.#db.prepare(`INSERT OR IGNORE INTO feedback (id, channel_id, message_id, rating, reason, correction, staff_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, feedback.channelId, feedback.messageId, feedback.rating, feedback.reason,
      feedback.correction, feedback.staffId, this.#now());
    if (!result.changes) return null;
    return feedbackFrom(this.#db.prepare("SELECT * FROM feedback WHERE id = ?").get(id) as Row);
  }

  logEvent(type: AgentEventType, channelId: string | null, data?: Record<string, unknown>): void {
    this.#db.prepare("INSERT INTO events (channel_id, type, at, data) VALUES (?, ?, ?, ?)")
      .run(channelId, type, this.#now(), data ? JSON.stringify(data) : null);
  }

  eventsFor(channelId: string): { type: AgentEventType; at: number; data: Record<string, unknown> | null }[] {
    return (this.#db.prepare("SELECT type, at, data FROM events WHERE channel_id = ? ORDER BY id").all(channelId) as Row[])
      .map(row => ({ type: str(row, "type") as AgentEventType, at: num(row, "at"),
        data: optStr(row, "data") ? JSON.parse(str(row, "data")) as Record<string, unknown> : null }));
  }

  /** since 之後的彙總指標。closedWithoutHuman 是 80% 目標的主要量測。 */
  metrics(since: number): AgentMetrics {
    const count = (type: AgentEventType) => num(this.#db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = ? AND at >= ?").get(type, since) as Row, "n");
    const closed = (condition: string) => num(this.#db.prepare(`SELECT COUNT(*) AS n FROM events e WHERE e.type = 'ticket_closed' AND e.at >= ? AND ${condition}`).get(since) as Row, "n");
    const had = (types: string) => `EXISTS (SELECT 1 FROM events h WHERE h.channel_id = e.channel_id AND h.type IN (${types}))`;
    // 客服直接在客服單回覆（不再自動接手，記為 staff_replied）也算真人處理。
    const takeover = had("'handoff', 'human_takeover', 'staff_replied'");
    const askedStaff = had("'ask_staff'");
    const closedHumanTakeover = closed(takeover);
    const closedStaffAssisted = closed(`NOT ${takeover} AND ${askedStaff}`);
    const closedAiOnly = closed(`NOT ${takeover} AND NOT ${askedStaff}`);
    const closedWithoutHuman = closedAiOnly + closedStaffAssisted;
    const rating = (value: FeedbackRating) => num(this.#db.prepare("SELECT COUNT(*) AS n FROM feedback WHERE rating = ? AND created_at >= ?").get(value, since) as Row, "n");
    return {
      ticketsOpened: count("ticket_opened"), ticketsClosed: count("ticket_closed"), closedWithoutHuman, closedAiOnly, closedStaffAssisted, closedHumanTakeover,
      replies: count("reply"), handoffs: count("handoff"), askStaff: count("ask_staff"),
      feedbackGood: rating("good"), feedbackBad: rating("bad"), learned: count("learned"), revoked: count("knowledge_revoked")
    };
  }

  #usageWrites = 0;

  /** 記一筆模型用量；每寫 500 筆清掉 180 天以前的資料。 */
  recordUsage(record: { at: number; channelId: string | null; purpose: string; model: string; input: number; cached: number; output: number; reasoning: number }): void {
    this.#db.prepare("INSERT INTO model_usage (at, channel_id, purpose, model, input, cached, output, reasoning) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(record.at, record.channelId, record.purpose.slice(0, 40), record.model.slice(0, 80), record.input, record.cached, record.output, record.reasoning);
    if (++this.#usageWrites % 500 === 0) this.#db.prepare("DELETE FROM model_usage WHERE at < ?").run(Date.now() - 180 * 86_400_000);
  }

  /** since 之後的模型用量，依用途、模型與客服單彙總（金額由呼叫端依單價計算）。 */
  usageRows(since: number): { purpose: string; model: string; channelId: string | null; calls: number; input: number; cached: number; output: number; reasoning: number }[] {
    return (this.#db.prepare(`SELECT purpose, model, channel_id, COUNT(*) AS calls, SUM(input) AS input, SUM(cached) AS cached, SUM(output) AS output, SUM(reasoning) AS reasoning
      FROM model_usage WHERE at >= ? GROUP BY purpose, model, channel_id`).all(since) as Row[])
      .map(row => ({ purpose: str(row, "purpose"), model: str(row, "model"), channelId: row.channel_id === null ? null : str(row, "channel_id"),
        calls: num(row, "calls"), input: num(row, "input"), cached: num(row, "cached"), output: num(row, "output"), reasoning: num(row, "reasoning") }));
  }

  /** since 之後的營運統計：回覆速度、解決時間、真人回答等待、打斷、審核核准率、每輪耗時。時間都是毫秒。 */
  serviceStats(since: number): ServiceStats {
    const median = (values: number[]) => { if (!values.length) return null; const sorted = [...values].sort((a, b) => a - b); return sorted[Math.floor(sorted.length / 2)]!; };
    const max = (values: number[]) => values.length ? Math.max(...values) : null;
    const pairs = (sql: string) => (this.#db.prepare(sql).all(since) as Row[]).map(row => num(row, "ms")).filter(ms => ms >= 0);
    const firstReply = pairs(`SELECT MIN(r.at) - o.at AS ms FROM events o JOIN events r ON r.channel_id = o.channel_id AND r.type = 'reply' AND r.at >= o.at
      WHERE o.type = 'ticket_opened' AND o.at >= ? GROUP BY o.channel_id`);
    const resolution = pairs(`SELECT MIN(c.at) - o.at AS ms FROM events o JOIN events c ON c.channel_id = o.channel_id AND c.type = 'ticket_closed' AND c.at >= o.at
      WHERE o.type = 'ticket_opened' AND o.at >= ? GROUP BY o.channel_id`);
    const staffWait = pairs("SELECT answered_at - created_at AS ms FROM relays WHERE answered_at IS NOT NULL AND created_at >= ?");
    const turns = (this.#db.prepare("SELECT data FROM events WHERE type = 'turn' AND at >= ?").all(since) as Row[]).flatMap(row => {
      try { const ms = (JSON.parse(str(row, "data")) as { ms?: unknown }).ms; return typeof ms === "number" ? [ms] : []; } catch { return []; }
    });
    const reviewed = (this.#db.prepare("SELECT data FROM events WHERE type = 'action_reviewed' AND at >= ?").all(since) as Row[]).map(row => {
      try { return (JSON.parse(str(row, "data")) as { approve?: unknown }).approve === true; } catch { return false; }
    });
    const count = (type: string) => num(this.#db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = ? AND at >= ?").get(type, since) as Row, "n");
    return {
      firstReplyMedianMs: median(firstReply), firstReplyMaxMs: max(firstReply), resolutionMedianMs: median(resolution),
      staffWaitMedianMs: median(staffWait), staffWaitMaxMs: max(staffWait), staffAnswers: staffWait.length,
      turnMedianMs: median(turns), interruptions: count("turn_interrupted"),
      reviewed: reviewed.length, reviewApproved: reviewed.filter(Boolean).length, openRelays: num(this.#db.prepare("SELECT COUNT(*) AS n FROM relays WHERE status = 'open'").get() as Row, "n")
    };
  }

  /** since 之後客服單代理呼叫工具的統計；工具名稱結尾的 ! 表示那次呼叫失敗。 */
  toolUsage(since: number): ToolUsage {
    const rows = this.#db.prepare("SELECT data FROM events WHERE type = 'turn' AND at >= ?").all(since) as Row[];
    const tools = new Map<string, { calls: number; failures: number }>();
    let noTool = 0, accountTurns = 0, calls = 0;
    for (const row of rows) {
      let used: string[] = [];
      try {
        const data = JSON.parse(str(row, "data")) as { tools?: unknown };
        if (Array.isArray(data.tools)) used = data.tools.filter((item): item is string => typeof item === "string");
      } catch { /* 格式不符的事件略過 */ }
      if (!used.length) noTool++;
      calls += used.length;
      let account = false;
      for (const raw of used) {
        const name = raw.replace(/!$/u, "");
        if (!KNOWLEDGE_TOOLS.has(name)) account = true;
        const entry = tools.get(name) ?? { calls: 0, failures: 0 };
        entry.calls++;
        if (raw.endsWith("!")) entry.failures++;
        tools.set(name, entry);
      }
      if (account) accountTurns++;
    }
    return { turns: rows.length, noTool, accountTurns, calls,
      tools: [...tools].map(([name, entry]) => ({ name, ...entry })).sort((left, right) => right.calls - left.calls || left.name.localeCompare(right.name)) };
  }
}
