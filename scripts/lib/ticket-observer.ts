import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ChannelType, Events, PermissionFlagsBits } from "discord.js";
import { createVercelTicketRunner, FileHistoryStore, SupportCoreClient, ticketHistoryKey, type AgentHandoff, type AgentRunnerOptions, type TrustedAgentSession } from "@support-ai-agent/agent-loop";
import { HostingToolContracts, isCanonicalDiscordSnowflake, type HostingService, type TicketScope, type TicketSnapshot } from "@support-ai-agent/contracts";
import { DiscordTicketSupport, sameTicket, TicketBridge, TicketBridgeError, type TicketCustomerMessage, type TicketStore } from "@support-ai-agent/ticket-bridge";
import { WHMCS_LATEST_INVOICE_REF } from "@support-ai-agent/whmcs";
import { buildApp } from "../../apps/support-core/dist/src/app.js";
import type { RelayTicket } from "../../apps/support-core/dist/src/services/relay-service.js";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { discordStaffRoleMembers, openDiscordShadowThread, TICKET_STAFF_ROLE_ID } from "./discord-shadow.js";
import { logShadowRelay } from "./shadow-relay-log.js";
import { createShadowVerdictRecorder } from "./shadow-verdict-log.js";
import { OBSERVER_BOT_ID, TICKET_BOT_ID, type prepareTicketObserver } from "./ticket-support-setup.js";

const OPENING_WINDOW_MS = 30_000;
/** 連續訊息的靜默等待期：客戶 60 秒內沒有新訊息，才把整批訊息合併成一則草稿。 */
export const SHADOW_BURST_QUIET_MS = 60_000;
/** 合併後的單則提示長度上限（與客服迴圈的單則訊息上限一致）。 */
const SHADOW_BURST_MAX_PROMPT_LENGTH = 4_000;
const openerTitle = /^(?:🎫．一般客服|💰．帳務支援|🔔．售後服務) - \S/u;
const closedTitle = "🔒．客服單已關閉";

interface ObservedChannel {
  readonly id: string;
  readonly guildId?: string;
  readonly parentId?: string | null;
  readonly type: ChannelType;
  readonly permissionOverwrites?: { cache: ReadonlyMap<string, { allow: { has(permission: bigint): boolean } }> };
}
interface ObservedMessage extends TicketCustomerMessage {
  readonly id: string;
  readonly channel: ObservedChannel;
  readonly embeds: readonly { title: string | null; url: string | null }[];
  readonly mentions: { users: { keys(): IterableIterator<string> } };
  readonly webhookId: string | null;
}
interface Opening {
  readonly messageId: string;
  readonly source: "embed" | "message";
  readonly scope: TicketScope;
  /** Undefined means there is no service hint. Null means the hint was unusable. */
  readonly serviceHint: string | null | undefined;
  /** 開單嵌入標題的類別與子類別（例如「售後服務 - 伺服器問題」），供客服迴圈參考；非嵌入開單時沒有。 */
  readonly categoryLabel: string | undefined;
}
type GuildMemberDirectory = Parameters<typeof discordStaffRoleMembers>[0];
type GuildRoleMember = Awaited<ReturnType<GuildMemberDirectory["fetch"]>>;
interface InspectionMessages {
  messages: Map<string, ObservedMessage>;
  live: Set<string>;
  deleted: Set<string>;
  replay: boolean;
}
interface ObservedTicket {
  readonly categoryId: string;
  timer?: NodeJS.Timeout;
  /** 待合併的連續客戶訊息，靜默滿 SHADOW_BURST_QUIET_MS 後一次處理。 */
  burstTimer?: NodeJS.Timeout;
  burst: { message: ObservedMessage; source: "backfill" | undefined }[];
  burstWaiters: PromiseWithResolvers<"drafted" | "sent" | "silenced" | "ignored">[];
  opening?: Opening;
  admission?: Promise<boolean>;
  inspection?: { events: InspectionMessages; result: Promise<ObservedMessage[]> };
  processedMessages: Set<string>;
  processedThrough: bigint;
  draftThreadId: string | undefined;
  sweep?: Promise<boolean>;
  snapshot?: TicketSnapshot;
  selectedServiceRef: string | null;
  retired: boolean;
  /** 客服在單內的最新回覆內容（截短），供後續草稿參考，避免重複詢問已回答的事。 */
  lastStaffMessage?: string;
}
export type EscalateShadowHandoff = (ticket: RelayTicket, handoff: AgentHandoff) => Promise<void>;
export type PublishShadowRelayDraft = (ticket: RelayTicket, id: string, text: string) => Promise<void>;
interface ObserverDependencies {
  root: string;
  model: AgentRunnerOptions["model"];
  verifyDraft: AgentRunnerOptions["verifyDraft"];
  knowledge: SupportKnowledgeService;
  fetchChannel(id: string): Promise<unknown>;
  readBacklog(id: string, checkDraftHistory: boolean): Promise<{
    channel: ObservedChannel;
    messages: readonly ObservedMessage[];
    draftThreadId: string | undefined;
    lastDraftId?: string | undefined;
  }>;
  guildMembers: GuildMemberDirectory;
  coreFetch?: typeof fetch;
  escalate?: EscalateShadowHandoff;
  /** 覆寫連續訊息的靜默等待期（毫秒），預設 SHADOW_BURST_QUIET_MS；測試用短值加速。 */
  burstQuietMs?: number;
}
interface TicketObserver {
  app: ReturnType<typeof buildApp>;
  channelCreated(channel: ObservedChannel): void;
  admitExisting(channel: ObservedChannel, pinned: readonly ObservedMessage[]): Promise<boolean>;
  scanExisting(channel: ObservedChannel): Promise<boolean>;
  channelUpdated(channel: ObservedChannel): Promise<void>;
  channelDeleted(channelId: string): Promise<void>;
  messageDeleted(message: Pick<ObservedMessage, "id" | "channelId">): Promise<void>;
  receive(message: ObservedMessage): ReturnType<DiscordTicketSupport["receive"]>;
  publishRelayDraft: PublishShadowRelayDraft;
  revokeAdmissions(): Promise<void>;
  dispose(): void;
}

function ticketBotMessage(message: ObservedMessage): boolean {
  return message.author.bot && message.author.id === TICKET_BOT_ID && message.webhookId === null;
}

function openingEmbed(message: ObservedMessage): boolean {
  return ticketBotMessage(message) && openerTitle.test(message.embeds[0]?.title ?? "");
}

function closedEmbed(message: ObservedMessage): boolean {
  return ticketBotMessage(message) && message.embeds[0]?.title === closedTitle;
}

function humanMessage(message: ObservedMessage): boolean {
  return !message.author.bot && message.webhookId === null && isCanonicalDiscordSnowflake(message.author.id);
}

function customerPrompt(message: ObservedMessage, owner: string): boolean {
  return message.author.id === owner && humanMessage(message) && !!message.content.trim() && message.content.length <= 4000;
}

function ownerCanSend(channel: ObservedChannel, owner: string): boolean {
  const allow = channel.permissionOverwrites?.cache.get(owner)?.allow;
  // The ticket bot grants these directly at open and revokes them at close.
  return !!allow?.has(PermissionFlagsBits.ViewChannel) && allow.has(PermissionFlagsBits.SendMessages);
}

function openingFrom(message: ObservedMessage, channel: ObservedChannel, guildId: string, servicePage: URL): Opening | null {
  if (!openingEmbed(message) || message.guildId !== guildId || message.channelId !== channel.id) return null;
  const [owner, extra] = message.mentions.users.keys();
  if (!isCanonicalDiscordSnowflake(owner) || extra !== undefined) return null;
  const scope = { guildId, channelId: channel.id, discordUserId: owner };
  // The archived opener identifies a chosen service with a WHMCS service title and link.
  // Panel URLs, client names and WHMCS customer IDs are intentionally never copied.
  const product = message.embeds[1];
  const id = /^#([1-9][0-9]{0,15}) - /u.exec(product?.title ?? "")?.[1];
  const expected = new URL(servicePage);
  if (id) expected.searchParams.set("id", id);
  const serviceHint = id && Number.isSafeInteger(Number(id)) && product?.url === expected.href
    ? `whmcs-service:${id}`
    : product?.title?.startsWith("#") || product?.url?.startsWith(servicePage.href) ? null : undefined;
  return { messageId: message.id, source: "embed", scope, serviceHint, categoryLabel: openerCategoryLabel(message.embeds[0]?.title ?? null) };
}

/** 從開單嵌入標題取出類別與子類別（例如「售後服務 - 伺服器問題」）；格式不符時不回傳。 */
function openerCategoryLabel(title: string | null): string | undefined {
  if (!title || !openerTitle.test(title)) return undefined;
  return title.replace(/^[^\s．]+．\s*/u, "");
}

/** Shadow composition using Discord as ticket ingress and Core as the account authorization boundary. */
export function createTicketObserver(setup: ReturnType<typeof prepareTicketObserver>, deps: ObserverDependencies): TicketObserver {
  const observed = new Map<string, ObservedTicket>();
  const whmcsBase = new URL(setup.whmcsBaseUrl);
  whmcsBase.pathname = whmcsBase.pathname.replace(/\/+$/, "") + "/";
  const servicePage = new URL("admin/clientsservices.php", whmcsBase);
  const staffRoles = discordStaffRoleMembers(deps.guildMembers, setup.staffRoleIds);
  const staff = new Set<string>();
  const core = new SupportCoreClient(`http://127.0.0.1:${setup.port}/`, deps.coreFetch);
  const history = new FileHistoryStore(join(deps.root, "history"));
  const startedTickets = join(deps.root, "started");
  const autoAdmission = setup.autoAdmit && !setup.channelIds.size;
  const { tokens } = setup;

  function eligible(channel: ObservedChannel): channel is ObservedChannel & { parentId: string } {
    return channel.guildId === setup.guildId && channel.type === ChannelType.GuildText &&
      isCanonicalDiscordSnowflake(channel.id) && !!channel.parentId && setup.categoryIds.has(channel.parentId) &&
      (!setup.channelIds.size || setup.channelIds.has(channel.id));
  }

  function ticketFor(scope: TicketScope): ObservedTicket | undefined {
    const ticket = observed.get(scope.channelId);
    return ticket?.opening && sameTicket(ticket.opening.scope, scope) ? ticket : undefined;
  }

  async function fetchOpenParent(scope: TicketScope): Promise<unknown> {
    const parent = await deps.fetchChannel(scope.channelId) as ObservedChannel | null;
    const ticket = ticketFor(scope);
    if (!parent || parent.id !== scope.channelId || !ticket || ticket.retired || !eligible(parent) ||
        ticket.categoryId !== parent.parentId || !ownerCanSend(parent, scope.discordUserId)) throw new TicketBridgeError();
    return parent;
  }

  const store: TicketStore = {
    read: scope => Promise.resolve(ticketFor(scope)?.snapshot ?? null),
    compareAndSet(snapshot, state) {
      const ticket = ticketFor(snapshot.scope);
      if (!ticket || ticket.snapshot?.revision !== snapshot.revision || ticket.snapshot.state !== snapshot.state) return Promise.resolve(false);
      ticket.snapshot = { scope: snapshot.scope, state, revision: snapshot.revision + 1 };
      return Promise.resolve(true);
    }
  };
  // No Discord transport exists for Core handoff or customer replies in observer mode.
  const bridge = new TicketBridge(store, {
    send: () => Promise.reject(new TicketBridgeError()),
    sendIfCurrent: () => Promise.resolve(false)
  }, tokens);
  const runner = createVercelTicketRunner({
    model: deps.model, verifyDraft: deps.verifyDraft, draftOnly: true,
    history, core,
    async authenticate({ sessionId, ticketToken }, signal) {
      const { scope, expiresAtMs } = tokens.verifyContext(ticketToken);
      const ticket = ticketFor(scope);
      const initial = await bridge.read(scope);
      if (sessionId !== scope.channelId || !ticket?.opening || initial?.state !== "AI_ACTIVE") throw new TicketBridgeError();
      const session: TrustedAgentSession = {
        scope, expiresAtMs, selectedServiceRef: null,
        async assertCurrent() {
          tokens.verify(ticketToken);
          const current = await bridge.read(scope);
          if (current?.state !== "AI_ACTIVE" || current.revision !== initial.revision) throw new TicketBridgeError();
        }
      };
      ticket.selectedServiceRef = null;
      await fetchOpenParent(scope);
      signal.throwIfAborted();
      // This call uses the verified Discord author. Core resolves WHMCS identity and ownership.
      const services = await core.call("v1/me/services", undefined, HostingToolContracts.list_my_services.output,
        ticketToken, session, signal).catch(() => []) as Omit<HostingService, "customerRef">[];
      signal.throwIfAborted();
      await session.assertCurrent();
      const active = services.filter(service => service.runtimeProvider === "pterodactyl" && service.status === "active");
      const hint = ticket.opening.serviceHint;
      const ref = hint === undefined && active.length === 1 ? active[0]!.serviceRef
        : active.find(service => service.serviceRef === hint)?.serviceRef ?? null;
      ticket.selectedServiceRef = ref;
      return { ...session, selectedServiceRef: ref };
    }
  });
  const tickets = new DiscordTicketSupport({
    readByChannel(id) {
      const ticket = observed.get(id);
      const scope = ticket?.opening?.scope;
      if (!scope || ticket.retired) return Promise.resolve(null);
      return Promise.resolve({ guildId: scope.guildId, channelId: scope.channelId, userId: scope.discordUserId });
    }
  }, {
    enable(scope) {
      const ticket = ticketFor(scope);
      if (!ticket || ticket.retired || ticket.snapshot) return Promise.reject(new TicketBridgeError());
      ticket.snapshot = { scope, state: "AI_ACTIVE", revision: 0 };
      return Promise.resolve(ticket.snapshot);
    }
  }, bridge, {
    async run(request, signal) {
      const { scope } = tokens.verifyContext(request.ticketToken);
      const result = await runner.run(request, signal);
      const { escalate } = deps;
      if (result.handoff && escalate) {
        const handoff = result.handoff;
        void (async () => {
          if (isStaff(await verifiedMember(scope.discordUserId))) return;
          await fetchOpenParent(scope);
          signal.throwIfAborted();
          await escalate({ guildId: scope.guildId, channelId: scope.channelId }, handoff);
        })().catch(() => { logShadowRelay(scope.channelId, "failed", { stage: "open" }); });
      }
      return result;
    }
  }, staff, undefined, {
    hasStaffRole: (guildId, userId) => guildId === setup.guildId ? staffRoles.has(userId) : Promise.resolve(false),
    shadow: {
      channelIds: setup.channelIds, autoAdmitGuildId: setup.guildId, autoAdmitCategoryIds: setup.categoryIds,
      assertDeliveryCurrent: ticketToken => { tokens.verify(ticketToken); },
      async openThread(scope, reportFailure) {
        const ticket = ticketFor(scope);
        if (!ticket || ticket.retired) throw new TicketBridgeError();
        const thread = await openDiscordShadowThread(
          id => id === scope.channelId ? fetchOpenParent(scope) : deps.fetchChannel(id),
          scope, staff, OBSERVER_BOT_ID, staffRoles, reportFailure, ticket.draftThreadId);
        ticket.draftThreadId = thread.id;
        return thread;
      },
      recordVerdict: createShadowVerdictRecorder(deps.root)
    }
  });
  const app = buildApp({ logger: false, readOnly: {
    support: setup.support, tokens, tickets: bridge, knowledge: deps.knowledge, publicKnowledgeWithoutCustomer: true,
    selectedResources: {
      serviceForTicket: scope => Promise.resolve(ticketFor(scope)?.selectedServiceRef ?? null),
      invoiceForTicket: scope => Promise.resolve(ticketFor(scope) ? WHMCS_LATEST_INVOICE_REF : null)
    },
    permissions: {
      grants: () => Promise.resolve(["customer:read", "server:read", "invoice:read", "knowledge:read"]),
      restartGate: () => Promise.resolve({ customerConfirmed: false, autonomousRecovery: false })
    },
    invocationAudit: { append: entry => appendFile(join(deps.root, "core-invocations.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 }) }
  } });

  function track(channel: ObservedChannel & { parentId: string }): ObservedTicket | undefined {
    if (observed.has(channel.id) || observed.size >= 1_000) return;
    const ticket: ObservedTicket = { categoryId: channel.parentId, retired: false, selectedServiceRef: null, draftThreadId: undefined,
      burst: [], burstWaiters: [],
      processedMessages: new Set(), processedThrough: 0n };
    observed.set(channel.id, ticket);
    return ticket;
  }

  function stopWatching(ticket: ObservedTicket) {
    clearTimeout(ticket.timer);
    delete ticket.timer;
  }

  function clearBurstTimer(ticket: ObservedTicket) {
    clearTimeout(ticket.burstTimer);
    delete ticket.burstTimer;
  }

  /** 捨棄待處理的訊息批次（客服單關閉或觀察器停止時），不產生草稿。 */
  function dropBurst(ticket: ObservedTicket) {
    clearBurstTimer(ticket);
    ticket.burst.splice(0);
    const waiters = ticket.burstWaiters.splice(0);
    for (const waiter of waiters) waiter.resolve("ignored");
  }

  /** 標記整批訊息已處理（重啟後不再補稿），寫入方式與原本單則標記一致。 */
  async function persistBurstProcessed(ticket: ObservedTicket, channelId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    for (const id of ids) ticket.processedMessages.add(id);
    if (autoAdmission) {
      try {
        await mkdir(startedTickets, { recursive: true, mode: 0o700 });
        await appendFile(join(startedTickets, channelId), ids.map(id => `${id}\n`).join(""), { mode: 0o600 });
      } catch (error) {
        for (const id of ids) ticket.processedMessages.delete(id);
        throw error;
      }
    }
    for (const id of ids) markProcessed(ticket, id);
  }

  /** 傳送未完成時取消已處理標記（記憶體與開始紀錄），讓下次掃描重新補稿。 */
  async function unmarkBurstProcessed(ticket: ObservedTicket, channelId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    for (const id of ids) ticket.processedMessages.delete(id);
    ticket.processedThrough = [...ticket.processedMessages].reduce((max, id) => {
      const snowflake = BigInt(id);
      return snowflake > max ? snowflake : max;
    }, 0n);
    if (!autoAdmission) return;
    const path = join(startedTickets, channelId);
    try {
      const recorded = await readFile(path, "utf8");
      const remaining = recorded.split("\n").filter(Boolean).filter(id => !ids.includes(id));
      if (!remaining.length) {
        await rm(path, { force: true });
      } else {
        await writeFile(path, remaining.map(id => `${id}\n`).join(""), { mode: 0o600 });
      }
    } catch {
      // 開始紀錄重寫失敗時，記憶體內的標記已取消；重啟後仍可能略過，但不會重複發草稿。
    }
  }

  /** 把一批連續客戶訊息合併成一則提示，依訊息順序串接；客服單背景另外帶在 context，不混進客戶訊息。 */
  function combineBurstMessages(pending: { message: ObservedMessage }[], context?: string): ObservedMessage {
    const sorted = [...pending].sort((a, b) => BigInt(a.message.id) < BigInt(b.message.id) ? -1 : 1);
    const last = sorted[sorted.length - 1]!.message;
    const content = sorted.map(({ message }) => message.content).join("\n").slice(0, SHADOW_BURST_MAX_PROMPT_LENGTH);
    return { ...last, content, ...(context ? { context } : {}) };
  }

  /** 客服單背景：類別與客服最新回覆，供客服迴圈判讀意圖與避免重複詢問。 */
  function ticketContext(ticket: ObservedTicket): string | undefined {
    const parts: string[] = [];
    if (ticket.opening?.categoryLabel) parts.push(`Category: ${ticket.opening.categoryLabel}`);
    if (ticket.lastStaffMessage) parts.push(`Latest staff reply: ${ticket.lastStaffMessage}`);
    return parts.length ? parts.join("\n") : undefined;
  }

  function logAdmission(channelId: string, openerId: string | null, source: Opening["source"], outcome: "admitted" | "skipped", reason?: string) {
    const line = JSON.stringify({ event: "shadow_admission", channelId, openerId, source, outcome, reason });
    if (outcome === "skipped") console.error(line);
    else console.log(line);
  }

  function recordOpening(ticket: ObservedTicket, channel: ObservedChannel, opening: Opening, isUnique = () => true) {
    const owner = opening.scope.discordUserId;
    // 先記錄開單訊息，讓其他訊息等待驗證，並可在開單訊息遭刪除時撤銷資格。
    ticket.opening = opening;
    const admit = async () => {
      const member = await verifiedMember(owner);
      if (ticket.retired || observed.get(channel.id) !== ticket || !ownerCanSend(channel, owner) || !isUnique()) return false;
      if (isStaff(member)) {
        logAdmission(channel.id, owner, opening.source, "skipped", "開單者具有客服身分組");
        await retire(channel.id);
        return false;
      }
      stopWatching(ticket);
      if (setup.channelIds.size) await tickets.enableChannel(setup.guildId, channel.id);
      else tickets.observeChannelCreated(channel);
      if (ticket.retired) {
        await tickets.retireChannel(channel.id);
        return false;
      }
      logAdmission(channel.id, owner, opening.source, "admitted");
      return true;
    };
    ticket.admission = admit().catch(() => {
      logAdmission(channel.id, owner, opening.source, "skipped", "無法驗證開單者並納入客服單");
      return false;
    }).then(admitted => {
      delete ticket.admission;
      if (!admitted) {
        delete ticket.opening;
        if (!ticket.timer && !ticket.inspection && !ticket.retired && observed.get(channel.id) === ticket) observed.delete(channel.id);
      }
      return admitted;
    });
    return ticket.admission;
  }

  async function retire(channelId: string): Promise<void> {
    const ticket = observed.get(channelId);
    if (!ticket || ticket.retired) return;
    stopWatching(ticket);
    dropBurst(ticket);
    ticket.retired = true;
    if (ticket.snapshot) ticket.snapshot = { ...ticket.snapshot, state: "CLOSED", revision: ticket.snapshot.revision + 1 };
    await tickets.retireChannel(channelId);
  }

  function isStaff(member: GuildRoleMember): boolean {
    return member.roles.cache.has(TICKET_STAFF_ROLE_ID) || [...setup.staffRoleIds].some(id => member.roles.cache.has(id));
  }

  async function verifiedMember(user: string): Promise<GuildRoleMember> {
    const member = await deps.guildMembers.fetch({ user, force: true, cache: false });
    if (member.id !== user || member.user.bot) throw new Error("無法驗證客服單參與者");
    return member;
  }

  async function readProcessedMessages(scope: TicketScope): Promise<{ ids: string[]; legacy: boolean }> {
    try {
      const recorded = await readFile(join(startedTickets, scope.channelId), "utf8");
      const ids = recorded.split("\n").filter(Boolean);
      if (!ids.every(isCanonicalDiscordSnowflake)) throw new Error("客服單訊息處理紀錄格式無效");
      return { ids, legacy: ids.length === 0 };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const legacy = await history.withSession(ticketHistoryKey(scope), messages => Promise.resolve(messages.length > 0));
    return { ids: [], legacy };
  }

  function markProcessed(ticket: ObservedTicket, id: string) {
    ticket.processedMessages.add(id);
    const snowflake = BigInt(id);
    if (snowflake > ticket.processedThrough) ticket.processedThrough = snowflake;
  }

  async function openingFromCustomer(channel: ObservedChannel, { messages, deleted }: InspectionMessages): Promise<Opening | undefined> {
    const candidates = [...messages.values()].filter(message => humanMessage(message) && ownerCanSend(channel, message.author.id));
    candidates.sort((left, right) => BigInt(left.id) < BigInt(right.id) ? -1 : 1);
    const checked = new Set<string>();
    for (const message of candidates) {
      const owner = message.author.id;
      if (deleted.has(message.id) || checked.has(owner)) continue;
      checked.add(owner);
      if (isStaff(await verifiedMember(owner))) continue;
      return { messageId: message.id, source: "message", scope: { guildId: setup.guildId, channelId: channel.id, discordUserId: owner },
        serviceHint: undefined, categoryLabel: undefined };
    }
  }

  async function inspect(ticket: ObservedTicket, channelId: string, events: InspectionMessages): Promise<ObservedMessage[]> {
    const { messages, live, deleted } = events;
    const { channel, messages: backlog, draftThreadId, lastDraftId } = await deps.readBacklog(channelId, !ticket.opening);
    const current = () => observed.get(channelId) === ticket && !ticket.retired;
    if (!current() || channel.id !== channelId) return [];
    for (const message of backlog) {
      if (message.guildId === setup.guildId && message.channelId === channelId && !messages.has(message.id)) messages.set(message.id, message);
    }
    if (!eligible(channel) || channel.parentId !== ticket.categoryId || [...messages.values()].some(closedEmbed)) {
      await retire(channelId);
      return [];
    }
    ticket.draftThreadId ??= draftThreadId;
    if (await ticket.admission === false || !current()) return [];
    if (!ticket.opening && !await admitFromBacklog(ticket, channel, events, lastDraftId)) return [];
    const owner = ticket.opening?.scope.discordUserId;
    if (!owner || !current()) return [];
    if (!ownerCanSend(channel, owner)) {
      await retire(channelId);
      return [];
    }
    if (!events.replay) return [];

    // 收集尚未處理的客戶訊息（依 ID 排序）；較新的訊息已處理時，一併略過更早的歷史訊息。
    const candidates = [...messages.values()]
      .filter(message => !deleted.has(message.id) && customerPrompt(message, owner) && BigInt(message.id) > ticket.processedThrough)
      .sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
    if (!candidates.length) return [];
    // 客服已回覆的歷史訊息略過補稿，後續客戶訊息仍可處理。
    const staffByAuthor = new Map<string, boolean>();
    const staffIds: bigint[] = [];
    const earliestCandidate = BigInt(candidates[0]!.id);
    let latestStaff: { id: bigint; content: string } | undefined;
    for (const message of messages.values()) {
      const author = message.author.id;
      if (author === owner || !humanMessage(message) || deleted.has(message.id) || BigInt(message.id) <= earliestCandidate) continue;
      let staff = staffByAuthor.get(author);
      if (staff === undefined) {
        staff = isStaff(await verifiedMember(author));
        staffByAuthor.set(author, staff);
      }
      if (staff) {
        staffIds.push(BigInt(message.id));
        const content = message.content.trim();
        if (content && (!latestStaff || BigInt(message.id) > latestStaff.id)) {
          latestStaff = { id: BigInt(message.id), content: content.slice(0, 200) };
        }
      }
    }
    if (latestStaff) ticket.lastStaffMessage = latestStaff.content;
    const burst: ObservedMessage[] = [];
    for (const candidate of candidates) {
      if (staffIds.some(id => id > BigInt(candidate.id))) {
        if (!live.has(candidate.id)) markProcessed(ticket, candidate.id);
      } else if (!deleted.has(candidate.id) && current()) {
        burst.push({ ...candidate, channel });
      }
    }
    return burst;
  }

  async function admitFromBacklog(ticket: ObservedTicket, channel: ObservedChannel, events: InspectionMessages, lastDraftId?: string) {
    const { messages, live, deleted } = events;
    const channelId = channel.id;
    const current = () => observed.get(channelId) === ticket && !ticket.retired;
    const openers = () => [...messages.values()].filter(openingEmbed);
    let [embed, extra] = openers();
    if (extra) return;
    const fromCustomer = !embed && autoAdmission ? await openingFromCustomer(channel, events).catch(() => undefined) : undefined;
    if (!current()) return;
    [embed, extra] = openers();
    if (extra) return;
    const opening = embed ? openingFrom(embed, channel, setup.guildId, servicePage) : fromCustomer;
    if (!embed && !opening) {
      if (autoAdmission) logAdmission(channelId, null, "message", "skipped", "找不到可驗證的客戶訊息作者，請由人工處理");
      else logAdmission(channelId, null, "embed", "skipped", "找不到開單嵌入訊息");
    }
    if (!opening) return;
    const { ids, legacy } = autoAdmission ? await readProcessedMessages(opening.scope) : { ids: [], legacy: false };
    if (!current()) return;
    if (deleted.has(opening.messageId)) {
      await retire(channelId);
      return;
    }
    const owner = opening.scope.discordUserId;
    if (!ownerCanSend(channel, owner)) {
      await retire(channelId);
      return;
    }
    if (!await recordOpening(ticket, channel, opening, () => {
      const currentOpeners = openers();
      return opening.source === "embed"
        ? currentOpeners.length === 1 && currentOpeners[0]?.id === opening.messageId
        : currentOpeners.length === 0 && !deleted.has(opening.messageId);
    })) return;
    for (const id of ids) markProcessed(ticket, id);
    // 舊版開始標記與對話檔沒有訊息 ID。已有草稿時，以發佈時間辨識當時的歷史訊息。
    const coveredThrough = !ids.length && lastDraftId ? BigInt(lastDraftId) - 1n : ticket.processedThrough;
    const legacyWithoutDraftId = legacy && !lastDraftId;
    for (const message of messages.values()) {
      if (customerPrompt(message, owner) && !live.has(message.id) && (legacyWithoutDraftId || BigInt(message.id) <= coveredThrough)) {
        markProcessed(ticket, message.id);
      }
    }
    return true;
  }

  function inspectOnce(ticket: ObservedTicket, channelId: string, replay = false, message?: ObservedMessage) {
    if (ticket.inspection) {
      if (message) {
        ticket.inspection.events.messages.set(message.id, message);
        ticket.inspection.events.live.add(message.id);
      }
      ticket.inspection.events.replay ||= replay;
      return ticket.inspection.result;
    }
    const events = { messages: new Map(message ? [[message.id, message]] : []), live: new Set(message ? [message.id] : []),
      deleted: new Set<string>(), replay };
    const result = inspect(ticket, channelId, events).catch(() => {
      logAdmission(channelId, null, "embed", "skipped", "無法驗證客服單歷史訊息");
      return [];
    }).finally(() => {
      delete ticket.inspection;
      if (!ticket.timer && !ticket.opening && !ticket.retired && observed.get(channelId) === ticket) observed.delete(channelId);
    });
    ticket.inspection = { events, result };
    return result;
  }

  /** 把一則客戶訊息排入待合併的批次（不含 admission 檢查，呼叫端已確認）。 */
  function enqueueBurstMessage(ticket: ObservedTicket, message: ObservedMessage, source: "backfill" | undefined): boolean {
    if (ticket.retired || observed.get(message.channelId) !== ticket) return false;
    if (ticket.processedMessages.has(message.id) || ticket.burst.some(entry => entry.message.id === message.id)) return false;
    if (source === "backfill" && BigInt(message.id) <= ticket.processedThrough) return false;
    ticket.burst.push({ message, source });
    return true;
  }

  /** 重新計算靜默等待期，並回傳本批訊息共用的處理結果。 */
  function burstOutcome(ticket: ObservedTicket): Promise<"drafted" | "sent" | "silenced" | "ignored"> {
    const outcome = Promise.withResolvers<"drafted" | "sent" | "silenced" | "ignored">();
    ticket.burstWaiters.push(outcome);
    clearBurstTimer(ticket);
    ticket.burstTimer = setTimeout(() => { void flushBurst(ticket); }, deps.burstQuietMs ?? SHADOW_BURST_QUIET_MS).unref();
    return outcome.promise;
  }

  async function queueBurst(ticket: ObservedTicket, message: ObservedMessage, source: "backfill" | undefined = undefined): Promise<"drafted" | "sent" | "silenced" | "ignored"> {
    const owner = ticket.opening?.scope.discordUserId;
    if (!owner || !customerPrompt(message, owner) || !ownerCanSend(message.channel, owner)) return "ignored";
    if (await ticket.admission === false) return "ignored";
    if (!enqueueBurstMessage(ticket, message, source)) return "ignored";
    return burstOutcome(ticket);
  }

  async function queueBurstMany(ticket: ObservedTicket, messages: ObservedMessage[], source: "backfill" | undefined): Promise<"drafted" | "sent" | "silenced" | "ignored"> {
    if (await ticket.admission === false) return "ignored";
    if (ticket.retired || observed.get(messages[0]?.channelId ?? "") !== ticket) return "ignored";
    let added = false;
    for (const message of messages) {
      if (enqueueBurstMessage(ticket, message, source)) added = true;
    }
    if (!added) return "ignored";
    return burstOutcome(ticket);
  }

  /** 靜默期滿：標記整批訊息已處理，再合併成一則交給客服迴圈。 */
  async function flushBurst(ticket: ObservedTicket): Promise<void> {
    clearBurstTimer(ticket);
    const pending = ticket.burst.splice(0);
    const waiters = ticket.burstWaiters.splice(0);
    const settle = (result: "drafted" | "sent" | "silenced" | "ignored") => { for (const waiter of waiters) waiter.resolve(result); };
    const fail = (error: unknown) => {
      const reason = error instanceof Error ? error : new Error("客服單批次處理失敗");
      for (const waiter of waiters) waiter.reject(reason);
    };
    if (!pending.length || ticket.retired) { settle("ignored"); return; }
    const scope = ticket.opening?.scope;
    if (!scope || await ticket.admission === false || observed.get(scope.channelId) !== ticket) { settle("ignored"); return; }
    const channelId = scope.channelId;
    try {
      await persistBurstProcessed(ticket, channelId, pending.map(({ message }) => message.id));
    } catch (error) {
      fail(error);
      return;
    }
    if (ticket.retired || observed.get(channelId) !== ticket) { settle("ignored"); return; }
    try {
      const combined = combineBurstMessages(pending, ticketContext(ticket));
      const source = pending.every(entry => entry.source === "backfill") ? "backfill" as const : undefined;
      const outcome = await tickets.receive(combined, source);
      if (outcome === "ignored") {
        // 草稿未發佈：取消已處理標記，讓下次掃描重新補稿，並記錄原因以便追查。
        await unmarkBurstProcessed(ticket, channelId, pending.map(({ message }) => message.id));
        console.error(JSON.stringify({ event: "shadow_draft", channelId, outcome: "failed",
          stage: "deliver", error: "客服單訊息未被接納，稍後重新補稿" }));
      }
      settle(outcome === "drafted" || outcome === "sent" ? outcome : outcome === "silenced" ? "silenced" : "ignored");
    } catch (error) {
      // 草稿未發佈：取消已處理標記，讓下次掃描重新補稿。
      await unmarkBurstProcessed(ticket, channelId, pending.map(({ message }) => message.id)).catch(() => undefined);
      fail(error);
    }
  }

  /** 客服已接手待處理的訊息：標記為已處理，不再為它們產生草稿。 */
  async function cancelBurst(ticket: ObservedTicket): Promise<void> {
    clearBurstTimer(ticket);
    const pending = ticket.burst.splice(0);
    const waiters = ticket.burstWaiters.splice(0);
    if (pending.length && ticket.opening) {
      try {
        await persistBurstProcessed(ticket, pending[0]!.message.channelId, pending.map(({ message }) => message.id));
      } catch {
        // 標記失敗時，後續掃描仍會依客服回覆略過這些訊息。
      }
    }
    for (const waiter of waiters) waiter.resolve("ignored");
  }

  return {
    app,
    async publishRelayDraft({ guildId, channelId }, id, text) {
      if (guildId !== setup.guildId) throw new TicketBridgeError();
      const parent = await deps.fetchChannel(channelId) as ObservedChannel | null;
      if (!parent || parent.id !== channelId || !eligible(parent)) throw new TicketBridgeError();
      const ticket = observed.get(channelId) ?? (autoAdmission ? track(parent) : undefined);
      if (!ticket || ticket.retired || ticket.categoryId !== parent.parentId) throw new TicketBridgeError();
      if (autoAdmission && (!ticket.opening || ticket.inspection)) await inspectOnce(ticket, channelId);
      const scope = ticket.opening?.scope;
      if (!scope || await ticket.admission === false || isStaff(await verifiedMember(scope.discordUserId))) throw new TicketBridgeError();
      if (!ticket.draftThreadId) {
        const backlog = await deps.readBacklog(channelId, false);
        ticket.draftThreadId ??= backlog.draftThreadId;
      }
      await fetchOpenParent(scope);
      await tickets.publishShadowDraft(scope, parent.parentId, id, text);
    },
    channelCreated(channel: ObservedChannel) {
      if (!(setup.autoAdmit || setup.channelIds.size) || !eligible(channel)) return;
      const ticket = track(channel);
      if (!ticket) return;
      ticket.timer = setTimeout(() => {
        delete ticket.timer;
        if (!ticket.inspection && !ticket.admission) observed.delete(channel.id);
      }, OPENING_WINDOW_MS).unref();
    },
    async admitExisting(channel: ObservedChannel, pinned: readonly ObservedMessage[]): Promise<boolean> {
      if (!setup.channelIds.has(channel.id) || !eligible(channel) || observed.has(channel.id)) return false;
      const openings = pinned.flatMap(message => openingFrom(message, channel, setup.guildId, servicePage) ?? [])
        .filter(opening => ownerCanSend(channel, opening.scope.discordUserId));
      if (openings.length !== 1) return false;
      const ticket = track(channel);
      if (!ticket) return false;
      return recordOpening(ticket, channel, openings[0]!);
    },
    async scanExisting(channel: ObservedChannel): Promise<boolean> {
      if (!autoAdmission || !eligible(channel)) return false;
      const ticket = observed.get(channel.id) ?? track(channel);
      if (!ticket || ticket.retired || ticket.sweep) return false;
      if (ticket.categoryId !== channel.parentId) {
        await retire(channel.id);
        return false;
      }
      const sweep = async () => {
        const messages = await inspectOnce(ticket, channel.id, true);
        if (!messages.length) return false;
        const result = await queueBurstMany(ticket, messages, "backfill");
        return result === "drafted" || result === "sent";
      };
      ticket.sweep = sweep();
      try { return await ticket.sweep; }
      finally { delete ticket.sweep; }
    },
    async channelUpdated(channel: ObservedChannel) {
      const ticket = observed.get(channel.id);
      if (!ticket) return;
      if (!eligible(channel) || channel.parentId !== ticket.categoryId ||
          (ticket.opening && !ownerCanSend(channel, ticket.opening.scope.discordUserId))) await retire(channel.id);
    },
    channelDeleted: retire,
    async messageDeleted(message: Pick<ObservedMessage, "id" | "channelId">) {
      const ticket = observed.get(message.channelId);
      ticket?.inspection?.events.deleted.add(message.id);
      if (ticket?.opening?.messageId === message.id) await retire(message.channelId);
    },
    async receive(message: ObservedMessage) {
      if (message.guildId !== setup.guildId || message.channelId !== message.channel.id || !isCanonicalDiscordSnowflake(message.id)) return "ignored";
      const channel = message.channel;
      if (channel.type === ChannelType.PrivateThread) return tickets.receive(message);
      if (!(setup.autoAdmit || setup.channelIds.size) || !eligible(channel)) return "ignored";
      let ticket = observed.get(channel.id);
      if (ticket && (ticket.retired || channel.parentId !== ticket.categoryId)) return "ignored";
      if (ticketBotMessage(message)) {
        if (closedEmbed(message)) {
          if (!ticket) track(channel);
          await retire(channel.id);
        } else if (ticket?.inspection && openingEmbed(message)) {
          ticket.inspection.events.messages.set(message.id, message);
        } else if (ticket?.timer && !ticket.opening) {
          const opening = openingFrom(message, channel, setup.guildId, servicePage);
          if (opening && ownerCanSend(channel, opening.scope.discordUserId)) await recordOpening(ticket, channel, opening);
        }
        return "ignored";
      }
      if (message.author.bot) return "ignored";
      if (!ticket?.opening || ticket.inspection) {
        if (!humanMessage(message)) return "ignored";
        ticket ??= track(channel);
        if (!ticket) return "ignored";
        const pending = inspectOnce(ticket, channel.id, false, message);
        const deleted = ticket.inspection?.events.deleted;
        await pending;
        if (deleted?.has(message.id)) return "ignored";
      }
      // 客服回覆時，記錄最新回覆內容供後續草稿參考；若有待處理的訊息批次，一併取消（已由客服接手，不再草稿）。
      if (ticket && humanMessage(message) && message.author.id !== ticket.opening?.scope.discordUserId) {
        if (isStaff(await verifiedMember(message.author.id))) {
          if (message.content.trim()) ticket.lastStaffMessage = message.content.trim().slice(0, 200);
          if (ticket.burst.length) await cancelBurst(ticket);
        }
        return "ignored";
      }
      return queueBurst(ticket, message);
    },
    async revokeAdmissions() {
      await Promise.all([...observed.keys()].map(retire));
    },
    dispose() {
      for (const ticket of observed.values()) {
        clearTimeout(ticket.timer);
        dropBurst(ticket);
      }
      observed.clear();
      tickets.dispose();
    }
  };
}

export interface TicketObserverEvents {
  [Events.ChannelCreate]: [channel: ObservedChannel];
  [Events.ChannelUpdate]: [oldChannel: ObservedChannel, newChannel: ObservedChannel];
  [Events.ChannelDelete]: [channel: ObservedChannel];
  [Events.MessageCreate]: [message: ObservedMessage];
  [Events.MessageDelete]: [message: Pick<ObservedMessage, "id" | "channelId">];
}
export function attachTicketObserverEvents(client: {
  on<K extends keyof TicketObserverEvents>(event: K, listener: (...args: TicketObserverEvents[K]) => void): unknown;
  off<K extends keyof TicketObserverEvents>(event: K, listener: (...args: TicketObserverEvents[K]) => void): unknown;
}, observer: TicketObserver, failure: () => void): () => void {
  const created: TicketObserver["channelCreated"] = channel => observer.channelCreated(channel);
  const updated = (_old: ObservedChannel, channel: ObservedChannel) => { void observer.channelUpdated(channel).catch(failure); };
  const deleted = (channel: ObservedChannel) => { void observer.channelDeleted(channel.id).catch(failure); };
  const message = (input: ObservedMessage) => { void observer.receive(input).catch(failure); };
  const removed = (input: Pick<ObservedMessage, "id" | "channelId">) => { void observer.messageDeleted(input).catch(failure); };
  client.on(Events.ChannelCreate, created);
  client.on(Events.ChannelUpdate, updated);
  client.on(Events.ChannelDelete, deleted);
  client.on(Events.MessageCreate, message);
  client.on(Events.MessageDelete, removed);
  return () => {
    client.off(Events.ChannelCreate, created);
    client.off(Events.ChannelUpdate, updated);
    client.off(Events.ChannelDelete, deleted);
    client.off(Events.MessageCreate, message);
    client.off(Events.MessageDelete, removed);
    observer.dispose();
  };
}
