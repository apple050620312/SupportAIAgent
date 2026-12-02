import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { ChannelType, Events, PermissionFlagsBits } from "discord.js";
import { createVercelTicketRunner, FileHistoryStore, SupportCoreClient, type AgentRunnerOptions, type TrustedAgentSession } from "@support-ai-agent/agent-loop";
import { HostingToolContracts, isCanonicalDiscordSnowflake, type HostingService, type TicketScope, type TicketSnapshot } from "@support-ai-agent/contracts";
import { DiscordTicketSupport, sameTicket, TicketBridge, TicketBridgeError, type TicketCustomerMessage, type TicketStore } from "@support-ai-agent/ticket-bridge";
import { buildApp } from "../../apps/support-core/dist/src/app.js";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { discordStaffRoleMembers, openDiscordShadowThread } from "./discord-shadow.js";
import { createShadowVerdictRecorder } from "./shadow-verdict-log.js";
import { OBSERVER_BOT_ID, TICKET_BOT_ID, type prepareTicketObserver } from "./ticket-support-setup.js";

const OPENING_WINDOW_MS = 30_000;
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
  readonly scope: TicketScope;
  /** Undefined means there is no service hint. Null means the hint was unusable. */
  readonly serviceHint: string | null | undefined;
}
interface ObservedTicket {
  readonly categoryId: string;
  timer?: NodeJS.Timeout;
  opening?: Opening;
  admission?: Promise<void>;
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
  guildMembers: Parameters<typeof discordStaffRoleMembers>[0];
  coreFetch?: typeof fetch;
}
interface TicketObserver {
  app: ReturnType<typeof buildApp>;
  channelCreated(channel: ObservedChannel): void;
  admitExisting(channel: ObservedChannel, pinned: readonly ObservedMessage[]): Promise<boolean>;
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

function ownerCanSend(channel: ObservedChannel, owner: string): boolean {
  const allow = channel.permissionOverwrites?.cache.get(owner)?.allow;
  // The ticket bot grants these directly at open and revokes them at close.
  return !!allow?.has(PermissionFlagsBits.ViewChannel) && allow.has(PermissionFlagsBits.SendMessages);
}

function openingFrom(message: ObservedMessage, channel: ObservedChannel, guildId: string, servicePage: URL): Opening | null {
  if (!ticketBotMessage(message) || message.guildId !== guildId || message.channelId !== channel.id ||
      !openerTitle.test(message.embeds[0]?.title ?? "")) return null;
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
    history: new FileHistoryStore(join(deps.root, "history")), core,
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
  }, bridge, runner, staff, undefined, {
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

  function watch(channel: ObservedChannel & { parentId: string }): ObservedTicket | undefined {
    if (observed.has(channel.id) || observed.size >= 1_000) return;
    const ticket: ObservedTicket = { categoryId: channel.parentId, retired: false, selectedServiceRef: null };
    ticket.timer = setTimeout(() => { observed.delete(channel.id); }, OPENING_WINDOW_MS).unref();
    observed.set(channel.id, ticket);
    return ticket;
  }

  async function recordOpening(ticket: ObservedTicket, channel: ObservedChannel, opening: Opening) {
    clearTimeout(ticket.timer);
    ticket.opening = opening;
    if (setup.channelIds.size) {
      ticket.admission = tickets.enableChannel(setup.guildId, channel.id);
      await ticket.admission;
    } else {
      tickets.observeChannelCreated(channel);
    }
  }

  async function retire(channelId: string): Promise<void> {
    const ticket = observed.get(channelId);
    if (!ticket || ticket.retired) return;
    clearTimeout(ticket.timer);
    ticket.retired = true;
    if (ticket.snapshot) ticket.snapshot = { ...ticket.snapshot, state: "CLOSED", revision: ticket.snapshot.revision + 1 };
    await tickets.retireChannel(channelId);
  }

  return {
    app,
    channelCreated(channel: ObservedChannel) {
      if ((setup.autoAdmit || setup.channelIds.size) && eligible(channel)) watch(channel);
    },
    async admitExisting(channel: ObservedChannel, pinned: readonly ObservedMessage[]): Promise<boolean> {
      if (!setup.channelIds.has(channel.id) || !eligible(channel) || observed.has(channel.id)) return false;
      const openings = pinned.flatMap(message => openingFrom(message, channel, setup.guildId, servicePage) ?? []);
      if (openings.length !== 1) return false;
      const ticket = watch(channel);
      if (!ticket) return false;
      await recordOpening(ticket, channel, openings[0]!);
      return true;
    },
    async channelUpdated(channel: ObservedChannel) {
      const ticket = observed.get(channel.id);
      if (!ticket) return;
      if (!eligible(channel) || channel.parentId !== ticket.categoryId ||
          (ticket.opening && !ownerCanSend(channel, ticket.opening.scope.discordUserId))) await retire(channel.id);
    },
    channelDeleted: retire,
    async messageDeleted(message: Pick<ObservedMessage, "id" | "channelId">) {
      if (observed.get(message.channelId)?.opening?.messageId === message.id) await retire(message.channelId);
    },
    async receive(message: ObservedMessage) {
      if (message.guildId !== setup.guildId || message.channelId !== message.channel.id) return "ignored";
      const channel = message.channel;
      if (channel.type === ChannelType.PrivateThread) return tickets.receive(message);
      const ticket = observed.get(channel.id);
      if (!ticket || ticket.retired || !eligible(channel) || channel.parentId !== ticket.categoryId) return "ignored";
      if (ticketBotMessage(message)) {
        if (message.embeds[0]?.title === closedTitle) await retire(channel.id);
        else if (!ticket.opening) {
          const opening = openingFrom(message, channel, setup.guildId, servicePage);
          if (opening) await recordOpening(ticket, channel, opening);
        }
        return "ignored";
      }
      if (message.author.bot || !ticket.opening || !ownerCanSend(channel, ticket.opening.scope.discordUserId)) return "ignored";
      await ticket.admission;
      if (ticket.retired) return "ignored";
      return tickets.receive(message);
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
