import { access, appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ChannelType, Events, PermissionFlagsBits } from "discord.js";
import { createVercelTicketRunner, FileHistoryStore, SupportCoreClient, ticketHistoryKey, type AgentRunnerOptions, type TrustedAgentSession } from "@support-ai-agent/agent-loop";
import { HostingToolContracts, isCanonicalDiscordSnowflake, type HostingService, type TicketScope, type TicketSnapshot } from "@support-ai-agent/contracts";
import { DiscordTicketSupport, sameTicket, TicketBridge, TicketBridgeError, type TicketCustomerMessage, type TicketStore } from "@support-ai-agent/ticket-bridge";
import { buildApp } from "../../apps/support-core/dist/src/app.js";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { discordStaffRoleMembers, openDiscordShadowThread } from "./discord-shadow.js";
import { createShadowVerdictRecorder } from "./shadow-verdict-log.js";
import { OBSERVER_BOT_ID, TICKET_BOT_ID, type prepareTicketObserver } from "./ticket-support-setup.js";

const OPENING_WINDOW_MS = 30_000;
const TICKET_STAFF_ROLE_ID = "1211252450066169948";
const ticketName = /^(?:🎫｜|💰｜|🔔｜)\d+．(.+)$/u;
const openerTitle = /^(?:🎫．一般客服|💰．帳務支援|🔔．售後服務) - \S/u;
const closedTitle = "🔒．客服單已關閉";

interface ObservedChannel {
  readonly id: string;
  readonly name?: string | null;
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
  readonly messageId?: string;
  readonly scope: TicketScope;
  /** Undefined means there is no service hint. Null means the hint was unusable. */
  readonly serviceHint: string | null | undefined;
}
type GuildMemberDirectory = Parameters<typeof discordStaffRoleMembers>[0];
type GuildRoleMember = Awaited<ReturnType<GuildMemberDirectory["fetch"]>>;
type InspectionResult = ObservedMessage | "staff-takeover" | undefined;
interface InspectionMessages {
  messages: Map<string, ObservedMessage>;
  live: Set<string>;
  deleted: Set<string>;
  replay: boolean;
}
interface ObservedTicket {
  readonly categoryId: string;
  timer?: NodeJS.Timeout;
  opening?: Opening;
  admission?: Promise<void>;
  inspection?: { events: InspectionMessages; result: Promise<InspectionResult> };
  processedMessages?: Set<string>;
  started?: boolean;
  snapshot?: TicketSnapshot;
  selectedServiceRef: string | null;
  retired: boolean;
}
interface ObserverDependencies {
  root: string;
  model: AgentRunnerOptions["model"];
  verifyDraft: AgentRunnerOptions["verifyDraft"];
  knowledge: SupportKnowledgeService;
  fetchChannel(id: string): Promise<unknown>;
  readBacklog(id: string): Promise<{
    channel: ObservedChannel;
    messages: readonly ObservedMessage[];
    hasDraftThread: boolean;
  }>;
  guildMembers: GuildMemberDirectory & {
    search(options: { query: string; limit: number; cache: false }): Promise<ReadonlyMap<string, GuildRoleMember & {
      user: { username: string };
    }>>;
  };
  coreFetch?: typeof fetch;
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

function ownerCanSend(channel: ObservedChannel, owner: string): boolean {
  const allow = channel.permissionOverwrites?.cache.get(owner)?.allow;
  // The ticket bot grants these directly at open and revokes them at close.
  return !!allow?.has(PermissionFlagsBits.ViewChannel) && allow.has(PermissionFlagsBits.SendMessages);
}

function openingFrom(message: ObservedMessage, channel: ObservedChannel, guildId: string, servicePage: URL): Opening | null {
  if (!openingEmbed(message) || message.guildId !== guildId || message.channelId !== channel.id) return null;
  const [owner, extra] = message.mentions.users.keys();
  if (!isCanonicalDiscordSnowflake(owner) || extra !== undefined || !ownerCanSend(channel, owner)) return null;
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
  return { messageId: message.id, scope, serviceHint };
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
      if (autoAdmission) {
        const { scope } = tokens.verifyContext(request.ticketToken);
        const ticket = ticketFor(scope);
        if (!ticket || ticket.retired) throw new TicketBridgeError();
        // Claim the first turn before running it, including runs that end before history is saved.
        if (!ticket.started) {
          await mkdir(startedTickets, { recursive: true, mode: 0o700 });
          signal.throwIfAborted();
          await writeFile(join(startedTickets, scope.channelId), "", { flag: "wx", mode: 0o600 });
          ticket.started = true;
        }
        signal.throwIfAborted();
      }
      return runner.run(request, signal);
    }
  }, staff, undefined, {
    hasStaffRole: (guildId, userId) => guildId === setup.guildId ? staffRoles.has(userId) : Promise.resolve(false),
    shadow: {
      channelIds: setup.channelIds, autoAdmitGuildId: setup.guildId, autoAdmitCategoryIds: setup.categoryIds,
      assertDeliveryCurrent: ticketToken => { tokens.verify(ticketToken); },
      openThread: (scope, reportFailure) => openDiscordShadowThread(
        id => id === scope.channelId ? fetchOpenParent(scope) : deps.fetchChannel(id), scope, staff, OBSERVER_BOT_ID, staffRoles, reportFailure),
      recordVerdict: createShadowVerdictRecorder(deps.root)
    }
  });
  const app = buildApp({ logger: false, readOnly: {
    support: setup.support, tokens, tickets: bridge, knowledge: deps.knowledge, publicKnowledgeWithoutCustomer: true,
    selectedResources: {
      serviceForTicket: scope => Promise.resolve(ticketFor(scope)?.selectedServiceRef ?? null),
      invoiceForTicket: () => Promise.resolve(null)
    },
    permissions: {
      grants: () => Promise.resolve(["customer:read", "server:read", "knowledge:read"]),
      restartGate: () => Promise.resolve({ customerConfirmed: false, autonomousRecovery: false })
    },
    invocationAudit: { append: entry => appendFile(join(deps.root, "core-invocations.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 }) }
  } });

  function track(channel: ObservedChannel & { parentId: string }): ObservedTicket | undefined {
    if (observed.has(channel.id) || observed.size >= 1_000) return;
    const ticket: ObservedTicket = { categoryId: channel.parentId, retired: false, selectedServiceRef: null };
    observed.set(channel.id, ticket);
    return ticket;
  }

  function stopWatching(ticket: ObservedTicket) {
    clearTimeout(ticket.timer);
    delete ticket.timer;
  }

  function logAdmission(channelId: string, openerId: string | null, source: "embed" | "fallback",
    outcome: "admitted" | "skipped", username?: string, reason?: string) {
    const line = JSON.stringify({ event: "shadow_admission", channelId, openerId, source, outcome, username, reason });
    if (outcome === "skipped") console.error(line);
    else console.log(line);
  }

  async function recordOpening(ticket: ObservedTicket, channel: ObservedChannel, opening: Opening, username?: string) {
    stopWatching(ticket);
    ticket.opening = opening;
    if (setup.channelIds.size) {
      ticket.admission = tickets.enableChannel(setup.guildId, channel.id);
      await ticket.admission;
    } else {
      tickets.observeChannelCreated(channel);
    }
    logAdmission(channel.id, opening.scope.discordUserId, username === undefined ? "embed" : "fallback", "admitted", username);
  }

  async function retire(channelId: string): Promise<void> {
    const ticket = observed.get(channelId);
    if (!ticket || ticket.retired) return;
    stopWatching(ticket);
    ticket.retired = true;
    if (ticket.snapshot) ticket.snapshot = { ...ticket.snapshot, state: "CLOSED", revision: ticket.snapshot.revision + 1 };
    await tickets.retireChannel(channelId);
  }

  function isStaff(member: GuildRoleMember): boolean {
    return member.roles.cache.has(TICKET_STAFF_ROLE_ID) || [...setup.staffRoleIds].some(id => member.roles.cache.has(id));
  }

  async function previouslyStarted(scope: TicketScope): Promise<boolean> {
    try {
      await access(join(startedTickets, scope.channelId));
      return true;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    // Older deployments may have saved a turn without having created its review thread.
    return history.withSession(ticketHistoryKey(scope), messages => Promise.resolve(messages.length > 0));
  }

  async function inspect(ticket: ObservedTicket, channelId: string, events: InspectionMessages): Promise<InspectionResult> {
    const { messages, live, deleted } = events;
    const { channel, messages: backlog, hasDraftThread } = await deps.readBacklog(channelId);
    const current = () => observed.get(channelId) === ticket && !ticket.retired;
    if (!current() || channel.id !== channelId || !eligible(channel) || channel.parentId !== ticket.categoryId) return;
    if (hasDraftThread || backlog.some(closedEmbed)) {
      await retire(channelId);
      return;
    }
    for (const message of backlog) {
      if (message.guildId === setup.guildId && message.channelId === channelId && !messages.has(message.id)) messages.set(message.id, message);
    }
    if (![...messages.values()].some(humanMessage)) return;

    const openers = () => [...messages.values()].filter(openingEmbed);
    const members = new Map<string, GuildRoleMember>();
    async function memberFor(user: string) {
      const member = members.get(user) ?? await deps.guildMembers.fetch({ user, force: true, cache: false });
      if (member.id !== user || member.user.bot) throw new Error("Ticket participant could not be verified");
      members.set(user, member);
      return member;
    }

    // Gateway events can arrive while REST reads are in flight. Reconsider a newly arrived embed before admitting.
    for (;;) {
      const openingMessages = openers();
      if (openingMessages.length > 1) return;
      const embed = openingMessages[0];
      if (embed && deleted.has(embed.id)) {
        await retire(channelId);
        return;
      }
      const username = embed ? undefined : ticketName.exec(channel.name ?? "")?.[1];
      let opening = embed ? openingFrom(embed, channel, setup.guildId, servicePage) : null;
      if (username !== undefined) {
        const limit = 1000;
        const results = await deps.guildMembers.search({ query: username, limit, cache: false }).catch(() => null);
        const exact = [...(results?.values() ?? [])].filter(member => member.user.username === username);
        const member = exact.length === 1 ? exact[0] : undefined;
        const skip = (reason: string) => logAdmission(channelId, member?.id ?? null, "fallback", "skipped", username, reason);
        if (openers().length) {
          skip("opening embed found");
          continue;
        }
        if (!results || results.size >= limit || !member || !isCanonicalDiscordSnowflake(member.id) || member.user.bot) {
          skip(!results || results.size >= limit ? "member search incomplete" : "no unique exact member");
          return;
        }
        if (isStaff(member)) {
          skip("staff opener");
          await retire(channelId);
          return "staff-takeover";
        }
        if (!ownerCanSend(channel, member.id)) {
          skip("opener cannot write to ticket");
          return;
        }
        members.set(member.id, member);
        opening = { scope: { guildId: setup.guildId, channelId, discordUserId: member.id }, serviceHint: undefined };
      }
      if (!opening) return;
      const owner = opening.scope.discordUserId;
      if (!current()) {
        if (username !== undefined) logAdmission(channelId, owner, "fallback", "skipped", username, "ticket retired");
        return;
      }
      let staffReply: boolean;
      try {
        if (autoAdmission && await previouslyStarted(opening.scope)) {
          if (username !== undefined) logAdmission(channelId, owner, "fallback", "skipped", username, "agent already started");
          await retire(channelId);
          return;
        }
        staffReply = isStaff(await memberFor(owner));
        for (const message of messages.values()) {
          if (staffReply) break;
          if (humanMessage(message) && message.author.id !== owner) staffReply = isStaff(await memberFor(message.author.id));
        }
      } catch (error) {
        if (username === undefined) throw error;
        logAdmission(channelId, owner, "fallback", "skipped", username, "ticket participant could not be verified");
        return;
      }
      if (openers().length !== openingMessages.length) {
        if (username !== undefined) logAdmission(channelId, owner, "fallback", "skipped", username, "opening embed found");
        continue;
      }
      if (embed && deleted.has(embed.id)) {
        await retire(channelId);
        return;
      }
      let customer: ObservedMessage | undefined;
      for (const message of messages.values()) {
        if ((!events.replay && !live.has(message.id)) || deleted.has(message.id) ||
            message.author.id !== owner || !humanMessage(message) || !message.content.trim() || message.content.length > 4000) continue;
        if (!customer || BigInt(message.id) > BigInt(customer.id)) customer = message;
      }
      if (!current() || staffReply || !customer) {
        if (username !== undefined) logAdmission(channelId, owner, "fallback", "skipped", username,
          staffReply ? "staff reply" : !current() ? "ticket retired" : "no customer message");
        if (staffReply) {
          await retire(channelId);
          return "staff-takeover";
        }
        return;
      }
      ticket.processedMessages = new Set();
      await recordOpening(ticket, channel, opening, username);
      return customer;
    }
  }

  function inspectOnce(ticket: ObservedTicket, channelId: string, message?: ObservedMessage) {
    if (ticket.inspection) {
      if (message) {
        ticket.inspection.events.messages.set(message.id, message);
        ticket.inspection.events.live.add(message.id);
      } else {
        ticket.inspection.events.replay = true;
      }
      return ticket.inspection.result;
    }
    const events = { messages: new Map(message ? [[message.id, message]] : []), live: new Set(message ? [message.id] : []),
      deleted: new Set<string>(), replay: message === undefined };
    const result = inspect(ticket, channelId, events).catch(() => {
      console.error(JSON.stringify({ event: "shadow_admission", channelId, outcome: "skipped", reason: "ticket history could not be verified" }));
      return undefined;
    }).finally(() => {
      delete ticket.inspection;
      if (!ticket.timer && !ticket.opening && !ticket.retired && observed.get(channelId) === ticket) observed.delete(channelId);
    });
    ticket.inspection = { events, result };
    return result;
  }

  async function receiveAdmitted(ticket: ObservedTicket, message: ObservedMessage) {
    const owner = ticket.opening?.scope.discordUserId;
    if (!owner || !ownerCanSend(message.channel, owner)) return "ignored";
    await ticket.admission;
    if (ticket.retired || observed.get(message.channelId) !== ticket) return "ignored";
    if (ticket.processedMessages && message.author.id === owner) {
      if (ticket.processedMessages.has(message.id)) return "ignored";
      ticket.processedMessages.add(message.id);
    }
    return tickets.receive(message);
  }

  return {
    app,
    channelCreated(channel: ObservedChannel) {
      if (!(setup.autoAdmit || setup.channelIds.size) || !eligible(channel)) return;
      const ticket = track(channel);
      if (!ticket) return;
      ticket.timer = setTimeout(() => {
        delete ticket.timer;
        if (!ticket.inspection) observed.delete(channel.id);
      }, OPENING_WINDOW_MS).unref();
    },
    async admitExisting(channel: ObservedChannel, pinned: readonly ObservedMessage[]): Promise<boolean> {
      if (!setup.channelIds.has(channel.id) || !eligible(channel) || observed.has(channel.id)) return false;
      const openings = pinned.flatMap(message => openingFrom(message, channel, setup.guildId, servicePage) ?? []);
      if (openings.length !== 1) return false;
      const ticket = track(channel);
      if (!ticket) return false;
      await recordOpening(ticket, channel, openings[0]!);
      return true;
    },
    async scanExisting(channel: ObservedChannel): Promise<boolean> {
      if (!autoAdmission || !eligible(channel)) return false;
      const ticket = observed.get(channel.id) ?? track(channel);
      if (!ticket || ticket.opening || ticket.retired || ticket.categoryId !== channel.parentId) return false;
      const message = await inspectOnce(ticket, channel.id);
      return typeof message === "object" && await receiveAdmitted(ticket, message) === "drafted";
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
      if (message.guildId !== setup.guildId || message.channelId !== message.channel.id) return "ignored";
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
          if (opening) await recordOpening(ticket, channel, opening);
        }
        return "ignored";
      }
      if (message.author.bot) return "ignored";
      if (!ticket?.opening || ticket.inspection) {
        if (!humanMessage(message) || (!ticket?.inspection && !ticketName.test(channel.name ?? ""))) return "ignored";
        ticket ??= track(channel);
        if (!ticket) return "ignored";
        const pending = inspectOnce(ticket, channel.id, message);
        const deleted = ticket.inspection?.events.deleted;
        if (await pending === "staff-takeover") return "staff-takeover";
        if (deleted?.has(message.id)) return "ignored";
      }
      return receiveAdmitted(ticket, message);
    },
    async revokeAdmissions() {
      await Promise.all([...observed.keys()].map(retire));
    },
    dispose() {
      for (const ticket of observed.values()) clearTimeout(ticket.timer);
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
