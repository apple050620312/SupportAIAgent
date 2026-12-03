import { randomUUID } from "node:crypto";
import { isCanonicalDiscordSnowflake, type TicketScope, type TicketSnapshot, type SupportAuditEvent } from "@support-ai-agent/contracts";
import { InvalidTicketContextError } from "@support-ai-agent/trusted-context";
import type { AuditRecorder } from "./audit.js";
import { sameTicket, TicketBridgeError, type TicketBridge } from "./index.js";

export interface TicketCustomerMessage {
  readonly guildId: string | null; readonly channelId: string;
  readonly author: { id: string; bot: boolean }; readonly content: string;
  readonly channel?: { readonly parentId?: string | null };
}
export interface TicketAgentRunner {
  run(request: { sessionId: string; ticketToken: string; prompt: string }, signal: AbortSignal): Promise<{ reply: string }>;
}
export type ShadowVerdict = "accepted-as-is" | "accepted-with-edits" | "rejected";
/** Use a fixed stage and a journal-safe message. Include a staff reviewer's ID for failures that apply only to them. */
export type ReportShadowDraftFailure = (stage: string, error?: string, reviewerId?: string) => void;
export interface ShadowThread {
  readonly id: string;
  publish(draftId: string, text: string, assertCurrent: () => Promise<void>,
    reportFailure?: ReportShadowDraftFailure): Promise<() => Promise<void>>;
  /** 發佈一則不帶草稿標頭的說明訊息（例如開單摘要），不登記為草稿。 */
  publishNote(text: string, assertCurrent: () => Promise<void>,
    reportFailure?: ReportShadowDraftFailure): Promise<void>;
}
export interface ShadowVerdictEntry {
  timestamp: string;
  channelId: string;
  verdict: ShadowVerdict;
  staffId: string;
}
export interface ShadowMode {
  readonly channelIds: ReadonlySet<string>;
  readonly autoAdmitGuildId?: string;
  readonly autoAdmitCategoryIds?: ReadonlySet<string>;
  readonly excludedChannelId?: string;
  assertDeliveryCurrent?(ticketToken: string): void;
  openThread(scope: TicketScope, reportFailure?: ReportShadowDraftFailure): Promise<ShadowThread>;
  recordVerdict(entry: ShadowVerdictEntry): Promise<void>;
}
interface TicketOwnerReader {
  readByChannel(channelId: string): Promise<unknown>;
}
interface TicketAdmission {
  enable(scope: TicketScope): Promise<TicketSnapshot>;
  onRetirement?(listener: (channelId: string) => void): () => void;
}
export interface DiscordTicketSupportOptions {
  readonly shadow?: ShadowMode;
  readonly hasStaffRole?: (guildId: string, userId: string) => Promise<boolean>;
  /** How long a customer follow-up waits after the latest staff activity. */
  readonly humanIdleMs?: number;
}
export const DEFAULT_HUMAN_IDLE_MS = 120_000;
const SHADOW_DRAFT_PENDING_LOG_MS = 30_000;
type Lease = { scope: TicketScope; sessionId: string; abort: AbortController; queued: number; tail: Promise<unknown>;
  retired: boolean; lastStaffActivity: number;
  thread?: ShadowThread; drafts: Map<string, { snapshot: TicketSnapshot; discard: () => Promise<void> }> };
type ReceiveResult = "ignored" | "sent" | "silenced" | "staff-takeover" | "drafted" | "reviewed";

function safeTicketError(error: unknown): string | undefined {
  if (error instanceof InvalidTicketContextError) return "客服單簽章憑證無效或已過期";
  if (error instanceof TicketBridgeError) return "客服單操作無法使用或未獲授權";
}

type DraftSource = "backfill";

function logShadowDraft(channelId: string, outcome: "drafted" | "silenced" | "failed" | "pending",
  stage: string, error?: string, reviewerId?: string, source?: DraftSource): void {
  const line = JSON.stringify({ event: "shadow_draft", channelId, outcome, stage, error, reviewerId,
    ...(source ? { source } : {}) });
  try {
    if (outcome === "failed") console.error(line);
    else console.log(line);
  } catch { /* 日誌寫入失敗時仍繼續處理客服單。 */ }
}

function logShadowNote(channelId: string, outcome: "posted" | "failed", stage: string, error?: string): void {
  const line = JSON.stringify({ event: "shadow_greeting", channelId, outcome, stage, error });
  try {
    if (outcome === "failed") console.error(line);
    else console.log(line);
  } catch { /* 日誌寫入失敗時仍繼續處理客服單。 */ }
}

/** Drive ticket sessions from an authenticated Discord stream and a host-owned admission source. */
export class DiscordTicketSupport {
  #leases = new Map<string, Lease>();
  #newChannels = new Map<string, { pending?: Promise<void> }>();
  #unsubscribe: (() => void) | undefined;
  #humanIdleMs: number;
  #shadow: ShadowMode | undefined;
  #hasStaffRole: DiscordTicketSupportOptions["hasStaffRole"];
  constructor(private readonly tickets: TicketOwnerReader, private readonly adapter: TicketAdmission,
    private readonly bridge: TicketBridge, private readonly agent: TicketAgentRunner,
    private readonly staffUserIds: ReadonlySet<string>, private readonly audit?: AuditRecorder,
    options: DiscordTicketSupportOptions = {}) {
    const humanIdleMs = options.humanIdleMs ?? DEFAULT_HUMAN_IDLE_MS;
    if (!Number.isSafeInteger(humanIdleMs) || humanIdleMs < 5_000 || humanIdleMs > 86_400_000) {
      throw new TicketBridgeError();
    }
    this.#humanIdleMs = humanIdleMs;
    this.#shadow = options.shadow;
    this.#hasStaffRole = options.hasStaffRole;
    this.#unsubscribe = adapter.onRetirement?.((channelId) => {
      const lease = this.#leases.get(channelId);
      if (lease) { lease.retired = true; this.invalidate(lease); }
      this.record("ticket_retired", "success");
    });
  }

  private invalidate(lease: Lease): void {
    lease.abort.abort();
    for (const draft of lease.drafts.values()) {
      void draft.discard().catch(() => this.record("agent_turn", "failed"));
    }
    lease.drafts.clear();
  }

  private async assertDraftCurrent(lease: Lease, snapshot: TicketSnapshot): Promise<void> {
    const current = await this.bridge.read(lease.scope);
    if (lease.abort.signal.aborted || this.#leases.get(lease.scope.channelId) !== lease ||
        current?.state !== "AI_ACTIVE" || current.revision !== snapshot.revision) throw new TicketBridgeError();
  }

  private async deliverDraft(shadow: ShadowMode, lease: Lease, snapshot: TicketSnapshot, ticketToken: string,
    id: string, text: string, reportFailure: ReportShadowDraftFailure, setStage: (stage: string) => void): Promise<boolean> {
    const assertCurrent = async () => {
      await this.assertDraftCurrent(lease, snapshot);
      shadow.assertDeliveryCurrent?.(ticketToken);
    };
    setStage("assertCurrent");
    await assertCurrent();
    setStage("openThread");
    lease.thread ??= await shadow.openThread(lease.scope, reportFailure);
    setStage("publish");
    const discard = await lease.thread.publish(id, text, assertCurrent, reportFailure);
    setStage("assertPublished");
    try { await assertCurrent(); }
    catch (error) {
      setStage("publish.discard");
      await discard();
      reportFailure("assertPublished", safeTicketError(error) ?? "客服單狀態已變更，草稿失效");
      return false;
    }
    lease.drafts.set(id, { snapshot, discard });
    setStage("publish");
    return true;
  }

  /** 說明訊息的發佈資格：客服單仍由 AI 處理且未被接管或關閉；不綁定快照版本（草稿送出後版本前進是正常現象）。 */
  private async assertNoteCurrent(lease: Lease): Promise<void> {
    const current = await this.bridge.read(lease.scope);
    if (lease.abort.signal.aborted || this.#leases.get(lease.scope.channelId) !== lease ||
        !current || !["AI_ACTIVE", "WAITING_CUSTOMER"].includes(current.state)) throw new TicketBridgeError();
  }

  private async deliverNote(shadow: ShadowMode, lease: Lease,
    text: string, reportFailure: ReportShadowDraftFailure, setStage: (stage: string) => void): Promise<boolean> {
    const assertCurrent = () => this.assertNoteCurrent(lease);
    setStage("assertCurrent");
    await assertCurrent();
    setStage("openThread");
    lease.thread ??= await shadow.openThread(lease.scope, reportFailure);
    setStage("publish");
    await lease.thread.publishNote(text, assertCurrent, reportFailure);
    setStage("assertPublished");
    try { await assertCurrent(); }
    catch (error) {
      setStage("publish.assertCurrent");
      reportFailure("assertPublished", safeTicketError(error) ?? "客服單狀態已變更，說明訊息已發佈但未再確認");
      return false;
    }
    setStage("publish");
    return true;
  }

  /** 由主程式針對已驗證的客服單投遞人工轉介草稿。 */
  async publishShadowDraft(scope: TicketScope, parentId: string, id: string, text: string): Promise<void> {
    const shadow = this.#shadow;
    if (!shadow || !/^[0-9a-f-]{36}$/u.test(id) || !text.trim() || text.length > 6000) throw new TicketBridgeError();
    if (this.#newChannels.has(scope.channelId)) await this.admitNewChannel(scope.guildId, scope.channelId, parentId);
    const lease = this.#leases.get(scope.channelId);
    if (!lease || !sameTicket(lease.scope, scope)) throw new TicketBridgeError();

    const next = lease.tail.then(async () => {
      const snapshot = await this.bridge.read(scope);
      if (!snapshot) throw new TicketBridgeError();
      await this.assertDraftCurrent(lease, snapshot);
      if (lease.drafts.has(id)) return;
      const token = await this.bridge.contextForCustomer(scope);
      let stage = "prepare";
      let diagnostic: string | undefined;
      try {
        const sent = await this.deliverDraft(shadow, lease, snapshot, token, id, text, (failedStage, error, reviewerId) => {
          if (reviewerId) logShadowDraft(scope.channelId, "failed", failedStage, error, reviewerId);
          else { stage = failedStage; diagnostic = error; }
        }, nextStage => { stage = nextStage; });
        if (!sent) throw new TicketBridgeError();
        logShadowDraft(scope.channelId, "drafted", stage);
      } catch (error) {
        logShadowDraft(scope.channelId, "failed", stage, diagnostic ?? safeTicketError(error));
        throw error;
      }
    });
    lease.tail = next.catch(() => undefined);
    await next;
  }

  /** 由主程式針對已驗證的客服單投遞開單摘要（非草稿，不登記審閱流程）。 */
  async publishShadowNote(scope: TicketScope, parentId: string, text: string): Promise<void> {
    const shadow = this.#shadow;
    if (!shadow || !text.trim() || text.length > 6000) throw new TicketBridgeError();
    if (this.#newChannels.has(scope.channelId)) await this.admitNewChannel(scope.guildId, scope.channelId, parentId);
    const lease = this.#leases.get(scope.channelId);
    if (!lease || !sameTicket(lease.scope, scope)) throw new TicketBridgeError();

    const next = lease.tail.then(async () => {
      const snapshot = await this.bridge.read(scope);
      if (!snapshot) throw new TicketBridgeError();
      await this.assertNoteCurrent(lease);
      let stage = "prepare";
      let diagnostic: string | undefined;
      try {
        const sent = await this.deliverNote(shadow, lease, text, (failedStage, error, reviewerId) => {
          if (reviewerId) logShadowNote(scope.channelId, "failed", failedStage, error);
          else { stage = failedStage; diagnostic = error; }
        }, nextStage => { stage = nextStage; });
        if (!sent) throw new TicketBridgeError();
      } catch (error) {
        logShadowNote(scope.channelId, "failed", stage, diagnostic ?? safeTicketError(error));
        throw error;
      }
    });
    lease.tail = next.catch(() => undefined);
    await next;
  }

  private review(message: TicketCustomerMessage): Promise<ReceiveResult> {
    const shadow = this.#shadow;
    const listedStaff = this.staffUserIds.has(message.author.id);
    if (!shadow || (!listedStaff && !this.#hasStaffRole)) return Promise.resolve("ignored");
    const lease = [...this.#leases.values()].find(candidate => candidate.thread?.id === message.channelId &&
      candidate.scope.guildId === message.guildId && candidate.scope.discordUserId !== message.author.id);
    const command = /^!draft ([0-9a-f-]{36}) (accept|edit|reject)(?:\s+([\s\S]+))?$/.exec(message.content.trim());
    if (!lease || !command || (command[2] === "edit" ? !command[3]?.trim() : command[3] !== undefined)) {
      return Promise.resolve("ignored");
    }
    // Resolve the exact draft once, even when two staff submit a verdict concurrently.
    const next = lease.tail.then(async () => {
      const draft = lease.drafts.get(command[1]!);
      if (!draft) return "ignored" as const;
      if (!listedStaff && !await this.#hasStaffRole?.(lease.scope.guildId, message.author.id)) return "ignored" as const;
      try { await this.assertDraftCurrent(lease, draft.snapshot); }
      catch { return "silenced" as const; }
      const verdict = command[2] === "accept" ? "accepted-as-is" : command[2] === "edit" ? "accepted-with-edits" : "rejected";
      await shadow.recordVerdict({ timestamp: new Date().toISOString(), channelId: lease.scope.channelId,
        verdict, staffId: message.author.id });
      lease.drafts.delete(command[1]!);
      return "reviewed" as const;
    });
    lease.tail = next.catch(() => undefined);
    return next;
  }

  private record(operation: SupportAuditEvent["operation"], outcome: SupportAuditEvent["outcome"]): void {
    try { void this.audit?.record({ operation, outcome, correlationId: randomUUID() }).catch(() => undefined); }
    catch { /* Audit cannot grant or delay customer authority. */ }
  }

  private inAutoAdmitCategory(parentId: string | null | undefined): boolean {
    const categories = this.#shadow?.autoAdmitCategoryIds;
    return !categories || (!!parentId && categories.has(parentId));
  }

  observeChannelCreated(channel: { id: string; guildId?: string; type: number; parentId?: string | null }): void {
    const shadow = this.#shadow;
    // Discord GuildText is type 0. A channel event alone does not prove it's a ticket.
    if (!shadow?.autoAdmitGuildId || channel.type !== 0 || channel.guildId !== shadow.autoAdmitGuildId ||
        !isCanonicalDiscordSnowflake(channel.id) || channel.id === shadow.excludedChannelId || !this.inAutoAdmitCategory(channel.parentId) ||
        (shadow.channelIds.size && !shadow.channelIds.has(channel.id)) ||
        this.#leases.has(channel.id) || this.#newChannels.has(channel.id)) return;
    this.#newChannels.set(channel.id, {});
  }

  private async admitNewChannel(guildId: string | null, channelId: string, parentId?: string | null): Promise<void> {
    const candidate = this.#newChannels.get(channelId);
    if (!candidate || !guildId || guildId !== this.#shadow?.autoAdmitGuildId || !this.inAutoAdmitCategory(parentId)) return;
    candidate.pending ??= this.enableChannel(guildId, channelId).then(async () => {
      if (this.#newChannels.get(channelId) !== candidate) {
        await this.retireChannel(channelId);
        return;
      }
      this.#newChannels.delete(channelId);
    }).catch((error: unknown) => {
      // A ticket row may not exist yet. Allow a later message to retry.
      delete candidate.pending;
      if (!(error instanceof TicketBridgeError)) throw error;
    });
    await candidate.pending;
  }

  /** Owner comes from the host's admission source. Auto-admission requires an observed channel. */
  async enableChannel(guildId: string, channelId: string): Promise<void> {
    if (this.#shadow && (channelId === this.#shadow.excludedChannelId ||
        (this.#shadow.channelIds.size ? !this.#shadow.channelIds.has(channelId)
          : guildId !== this.#shadow.autoAdmitGuildId || !this.#newChannels.has(channelId)) || this.#leases.has(channelId))) {
      throw new TicketBridgeError();
    }
    if (![guildId, channelId].every(isCanonicalDiscordSnowflake) ||
        (!this.#leases.has(channelId) && this.#leases.size >= 1000)) throw new TicketBridgeError();
    const row = await this.tickets.readByChannel(channelId);
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new TicketBridgeError();
    const data = row as Record<string, unknown>;
    if (data.guildId !== guildId || data.channelId !== channelId || typeof data.userId !== "string" ||
        !isCanonicalDiscordSnowflake(data.userId)) throw new TicketBridgeError();
    this.#leases.get(channelId)?.abort.abort();
    const scope = { guildId, channelId, discordUserId: data.userId };
    await this.adapter.enable(scope);
    this.#leases.set(channelId, { scope, sessionId: this.#shadow ? channelId : randomUUID(), abort: new AbortController(), queued: 0,
      tail: Promise.resolve(), retired: false, lastStaffActivity: 0, drafts: new Map() });
    this.record("ticket_admitted", "success");
  }

  async receive(message: TicketCustomerMessage, source?: DraftSource): Promise<ReceiveResult> {
    if (message.author.bot || !isCanonicalDiscordSnowflake(message.author.id)) return "ignored";
    if (this.#newChannels.has(message.channelId)) await this.admitNewChannel(message.guildId, message.channelId, message.channel?.parentId);
    const lease = this.#leases.get(message.channelId);
    if (!lease) return this.review(message);
    if (message.guildId !== lease.scope.guildId || lease.retired) return "ignored";
    const shadow = this.#shadow;
    const owner = message.author.id === lease.scope.discordUserId;
    if (shadow && !owner) return "ignored";
    const staff = (shadow || !owner) &&
        (this.staffUserIds.has(message.author.id) ||
          (this.#hasStaffRole && await this.#hasStaffRole(lease.scope.guildId, message.author.id)));
    if (lease.retired || this.#leases.get(message.channelId) !== lease) return "ignored";
    if (staff) {
      if (shadow) return "ignored";
      // Abort before reading ticket state. Customer generation does not hold the send gate.
      this.invalidate(lease);
      lease.lastStaffActivity = Date.now();
      await this.bridge.humanTakeover(lease.scope);
      this.record("human_takeover", "success");
      return "staff-takeover";
    }
    if (!owner || !message.content.trim() || message.content.length > 4000 || lease.queued >= 16) return "ignored";
    let stage = "prepare";
    let errorMessage: string | undefined;
    let agentFailed = false;
    const logDraft = (outcome: "drafted" | "silenced" | "failed" | "pending",
      details = { stage, error: errorMessage }, reviewerId?: string) => {
      if (!shadow) return;
      logShadowDraft(lease.scope.channelId, outcome, details.stage, details.error, reviewerId, source);
    };
    const reportFailure: ReportShadowDraftFailure = (failedStage, error, reviewerId) => {
      if (reviewerId) {
        logDraft("failed", { stage: failedStage, error: error ?? `${failedStage} 階段失敗` }, reviewerId);
        return;
      }
      stage = failedStage;
      errorMessage = error;
    };
    lease.queued++;
    const next = lease.tail.then(async () => {
      if (lease.retired || this.#leases.get(message.channelId) !== lease) return "silenced" as const;
      if (this.#shadow && lease.abort.signal.aborted) return "silenced" as const;
      await this.bridge.customerMessage(lease.scope);
      let snapshot = await this.bridge.read(lease.scope);
      if (snapshot?.state === "HUMAN_ACTIVE") {
        if (this.#shadow) return "silenced" as const;
        // A customer follow-up waits for a human response. Staff activity refreshes this deadline.
        while (!lease.retired) {
          const waitFor = Math.max(1, lease.lastStaffActivity + this.#humanIdleMs - Date.now());
          await new Promise((resolve) => setTimeout(resolve, waitFor));
          if (Date.now() < lease.lastStaffActivity + this.#humanIdleMs) continue;
          try { await this.bridge.resumeAfterHuman(lease.scope); } catch { return "silenced" as const; }
          lease.abort = new AbortController();
          snapshot = await this.bridge.read(lease.scope);
          break;
        }
        if (lease.retired || !snapshot || snapshot.state !== "AI_ACTIVE") return "silenced" as const;
      }
      if (!snapshot || snapshot.state !== "AI_ACTIVE") return "silenced" as const;
      const ticketToken = await this.bridge.contextForCustomer(lease.scope);
      if (lease.abort.signal.aborted) return "silenced" as const;
      let response: { reply: string };
      stage = "agent.run";
      try {
        response = await this.agent.run({ sessionId: lease.sessionId, ticketToken, prompt: message.content }, lease.abort.signal);
      } catch {
        this.record("agent_turn", lease.abort.signal.aborted ? "denied" : "failed");
        if (lease.abort.signal.aborted || this.#leases.get(message.channelId) !== lease) return "silenced" as const;
        if (shadow) {
          agentFailed = true;
          errorMessage = "Agent run failed";
          return "silenced" as const;
        }
        // No retries after an uncertain model/tool run. Stop proactive access and notify staff.
        await this.bridge.handoff(lease.scope, { summary: "AI 客服流程暫時無法完成", reason: "需要人工核對工具或 Harness 結果", attemptedSteps: [] });
        return "silenced" as const;
      }
      stage = "checkReply";
      if (typeof response.reply !== "string" || !response.reply.trim() || response.reply.length > 6000 ||
          response.reply.includes(ticketToken)) throw new TicketBridgeError();
      this.record("agent_turn", lease.abort.signal.aborted ? "denied" : "success");
      if (shadow) {
        const id = randomUUID();
        stage = "assertCurrent";
        // Report the current stage even if delivery never settles.
        const pendingLog = setTimeout(() => logDraft("pending"), SHADOW_DRAFT_PENDING_LOG_MS).unref();
        try {
          const sent = await this.deliverDraft(shadow, lease, snapshot, ticketToken, id, response.reply, reportFailure,
            nextStage => { stage = nextStage; });
          return sent ? "drafted" as const : "silenced" as const;
        } catch (error) {
          if (lease.abort.signal.aborted) {
            errorMessage ??= stage === "assertCurrent" ? "草稿的發佈資格已撤銷" : safeTicketError(error) ?? `${stage} 階段失敗`;
            return "silenced" as const;
          }
          throw error;
        } finally {
          clearTimeout(pendingLog);
        }
      }
      let rest = response.reply;
      while (rest) {
        if (lease.abort.signal.aborted || this.#leases.get(message.channelId) !== lease) return "silenced" as const;
        let end = Math.min(rest.length, 1800);
        if (end < rest.length && /[\uD800-\uDBFF]/.test(rest[end - 1] ?? "")) end--;
        if (!await this.bridge.replyIfCurrent(snapshot, rest.slice(0, end))) return "silenced" as const;
        rest = rest.slice(end);
      }
      if (lease.abort.signal.aborted) return "silenced" as const;
      const current = await this.bridge.read(lease.scope);
      if (current?.revision === snapshot.revision && current.state === "AI_ACTIVE") {
        await this.bridge.waitForCustomer(lease.scope);
      }
      return "sent" as const;
    });
    lease.tail = next.catch(() => undefined);
    try {
      const result = await next;
      if (result === "silenced" || result === "drafted") logDraft(agentFailed ? "failed" : result);
      return result;
    } catch (error) {
      if (shadow) {
        errorMessage ??= safeTicketError(error) ?? `${stage} 階段失敗`;
        logDraft("failed");
      }
      throw error;
    } finally { lease.queued--; }
  }

  async retireChannel(channelId: string): Promise<void> {
    this.#newChannels.delete(channelId);
    const lease = this.#leases.get(channelId);
    if (!lease) return;
    lease.retired = true;
    this.invalidate(lease);
    await this.bridge.close(lease.scope);
  }

  dispose(): void { this.#newChannels.clear(); this.#unsubscribe?.(); for (const lease of this.#leases.values()) { lease.retired = true; this.invalidate(lease); } }
}

/** Existing Discord client, no second login or bot token. Errors are static, never raw causes. */
export function attachTicketSupportEvents(client: {
  on(event: string, listener: (...args: never[]) => void): unknown;
  off(event: string, listener: (...args: never[]) => void): unknown;
}, support: DiscordTicketSupport, onFailure: (code: "TICKET_SUPPORT_UNAVAILABLE") => void): () => void {
  const message = (input: TicketCustomerMessage) => { void support.receive(input).catch(() => onFailure("TICKET_SUPPORT_UNAVAILABLE")); };
  const deleted = (channel: { id: string }) => { void support.retireChannel(channel.id).catch(() => onFailure("TICKET_SUPPORT_UNAVAILABLE")); };
  const created = (channel: Parameters<DiscordTicketSupport["observeChannelCreated"]>[0]) => support.observeChannelCreated(channel);
  client.on("channelCreate", created);
  client.on("messageCreate", message);
  client.on("channelDelete", deleted);
  return () => { support.dispose(); client.off("channelCreate", created); client.off("messageCreate", message); client.off("channelDelete", deleted); };
}
