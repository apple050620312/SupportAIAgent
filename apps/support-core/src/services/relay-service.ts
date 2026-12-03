import { randomUUID } from "node:crypto";
import { isCanonicalDiscordSnowflake, type TicketScope } from "@support-ai-agent/contracts";
import { type ManagementPolicy, TeachingError, type ManagementActor } from "../domain/teaching-policy.js";
import type { WorkflowJournal } from "./teaching-service.js";

export type RelayTicket = Pick<TicketScope, "guildId" | "channelId">;
export type RelayPolisher = (input: { question: string; answer: string }) => Promise<string>;

interface StaffEntry {
  readonly text: string;
  readonly staffUserId: string;
  readonly at: string;
}

interface ShadowRelay {
  readonly checks: string;
  /** 轉人工時向客戶追問的具體問題，每行一則。 */
  readonly questions?: string;
  readonly draftPublished?: true;
  readonly standingPolicy?: string | null;
  readonly outcome?: StaffEntry;
}

export interface RelayRecord {
  readonly id: string;
  readonly ticket: RelayTicket;
  readonly question: string;
  readonly openedAt: string;
  readonly messageId?: string;
  // 公開頻道 relay 的來源訊息（用於同一頻道多則問題時按訊息去重）。
  readonly sourceMessageId?: string;
  readonly answer?: StaffEntry;
  readonly draft?: { readonly text: string; readonly at: string };
  readonly outcome?: StaffEntry;
  readonly shadow?: ShadowRelay;
}

function bounded(text: string, limit: number): string {
  if (typeof text !== "string" || !text.trim() || text.length > limit || text.includes("\0")) throw new TeachingError("invalid_edit");
  return text;
}

/** Draft and staff records only. Delivery to the ticket is outside this interface. */
export class AdminRelayService {
  #drafts = new Map<string, Promise<RelayRecord>>();

  constructor(
    private readonly policy: ManagementPolicy,
    private readonly journal: WorkflowJournal<RelayRecord>,
    private readonly polish: RelayPolisher,
    private readonly now = () => new Date(),
    private readonly shadowGuildId?: string
  ) {}

  async open(ticket: RelayTicket, question: string, checks?: string, questions?: string, sourceMessageId?: string): Promise<RelayRecord> {
    const guildId = checks === undefined ? this.policy.config.guildId : this.shadowGuildId;
    if (!guildId || ticket.guildId !== guildId || ticket.channelId === this.policy.config.channelId ||
        !isCanonicalDiscordSnowflake(ticket.channelId) ||
        (sourceMessageId !== undefined && !isCanonicalDiscordSnowflake(sourceMessageId))) throw new TeachingError("forbidden");
    const record: RelayRecord = { id: randomUUID(), ticket: { guildId, channelId: ticket.channelId },
      question: bounded(question, checks === undefined ? 3_000 : 4_000), openedAt: this.now().toISOString(),
      ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
      ...(checks === undefined ? {} : { shadow: { checks: bounded(checks, 240),
        ...(questions?.trim() ? { questions: bounded(questions.trim(), 1_200) } : {}) } }) };
    for (;;) {
      const rows = await this.journal.read();
      if (record.shadow) {
        const ticketRows = rows.filter(row => row.ticket.guildId === guildId && row.ticket.channelId === ticket.channelId &&
          (sourceMessageId === undefined || row.sourceMessageId === sourceMessageId));
        const latest = new Map(ticketRows.map(row => [row.id, row]));
        const open = [...latest.values()].find(row => row.shadow ? !row.shadow.outcome : !row.draft);
        if (open) return open;
      }
      if (await this.journal.append(rows.length, record)) return record;
    }
  }

  async bind(id: string, message: { guildId: string; channelId: string; messageId: string }): Promise<RelayRecord> {
    if (message.guildId !== this.policy.config.guildId || message.channelId !== this.policy.config.channelId ||
        !isCanonicalDiscordSnowflake(message.messageId)) throw new TeachingError("forbidden");
    return this.update(id, (record, rows) => {
      if (record.messageId === message.messageId) return record;
      if (record.messageId || rows.some(row => row.messageId === message.messageId)) throw new TeachingError("conflict");
      return { ...record, messageId: message.messageId };
    });
  }

  async questionForAnswer(actor: ManagementActor, id: string, messageId: string): Promise<RelayRecord> {
    this.policy.assertStaff(actor);
    const record = (await this.journal.read()).findLast(row => row.id === id);
    if (record?.messageId !== messageId || (record.answer && record.answer.staffUserId !== actor.userId)) {
      throw new TeachingError("forbidden");
    }
    return record;
  }

  async answer(actor: ManagementActor, id: string, messageId: string, text: string): Promise<RelayRecord> {
    this.policy.assertStaff(actor);
    const entry = this.staffEntry(actor, text);
    const answered = await this.update(id, record => {
      if (record.messageId !== messageId) throw new TeachingError("forbidden");
      if (record.answer) {
        if (record.answer.staffUserId !== actor.userId || record.answer.text !== text) throw new TeachingError("conflict");
        return record;
      }
      return { ...record, answer: entry };
    });
    if (answered.draft) return answered;
    const inFlight = this.#drafts.get(id);
    if (inFlight) return inFlight;
    const drafting = this.generateDraft(answered, entry).finally(() => { this.#drafts.delete(id); });
    this.#drafts.set(id, drafting);
    return drafting;
  }

  private async generateDraft(record: RelayRecord, answer: StaffEntry) {
    const text = bounded(await this.polish({ question: record.question, answer: answer.text }), 3_200);
    return this.update(record.id, current => current.draft ? current : { ...current, draft: { text, at: this.now().toISOString() } });
  }

  async recordShadowProgress(actor: ManagementActor, id: string,
    progress: { draftPublished: true } | { standingPolicy: string | null }): Promise<RelayRecord> {
    this.policy.assertStaff(actor);
    return this.update(id, record => {
      const shadow = record.shadow;
      if (!shadow || !record.draft || record.answer?.staffUserId !== actor.userId) throw new TeachingError("forbidden");
      if ("draftPublished" in progress) {
        return shadow.draftPublished ? record : { ...record, shadow: { ...shadow, draftPublished: true } };
      }
      if (!shadow.draftPublished) throw new TeachingError("conflict");
      if (shadow.standingPolicy !== undefined) return record;
      const standingPolicy = progress.standingPolicy === null ? null : bounded(progress.standingPolicy, 3_900);
      return { ...record, shadow: { ...shadow, standingPolicy } };
    });
  }

  async recordOutcome(actor: ManagementActor, id: string, text: string, kind: "manual" | "shadow" = "manual"): Promise<RelayRecord> {
    this.policy.assertStaff(actor);
    const outcome = this.staffEntry(actor, text);
    return this.update(id, record => {
      if (!record.draft) throw new TeachingError("conflict");
      const shadow = kind === "shadow" ? record.shadow : undefined;
      if (kind === "shadow" && (!shadow?.draftPublished || shadow.standingPolicy === undefined ||
          record.answer?.staffUserId !== actor.userId)) throw new TeachingError("conflict");
      const previous = shadow ? shadow.outcome : record.outcome;
      if (previous) {
        if (previous.staffUserId !== actor.userId || previous.text !== text) throw new TeachingError("conflict");
        return record;
      }
      return shadow ? { ...record, shadow: { ...shadow, outcome } } : { ...record, outcome };
    });
  }

  private staffEntry(actor: ManagementActor, text: string): StaffEntry {
    return { text: bounded(text, 4_000), staffUserId: actor.userId, at: this.now().toISOString() };
  }

  private async update(id: string, change: (record: RelayRecord, rows: readonly RelayRecord[]) => RelayRecord): Promise<RelayRecord> {
    for (;;) {
      const rows = await this.journal.read();
      const record = rows.findLast(row => row.id === id);
      if (!record) throw new TeachingError("not_found");
      const next = change(record, rows);
      if (next === record || await this.journal.append(rows.length, next)) return next;
    }
  }
}
