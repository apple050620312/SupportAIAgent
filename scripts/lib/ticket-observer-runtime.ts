import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { ChannelType, Events, PermissionFlagsBits, type Client, type Message, type TextChannel } from "discord.js";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import { DRAFT_THREAD_NAME } from "./discord-shadow.js";
import { attachTicketObserverEvents, createTicketObserver } from "./ticket-observer.js";
import { loadTicketKnowledge, OBSERVER_BOT_ID, TicketSupportSetupError, type prepareTicketObserver } from "./ticket-support-setup.js";

export async function readTicketBacklog(channel: TextChannel) {
  const bot = channel.guild.members.me;
  if (!bot || !channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    throw new Error("Ticket history is unavailable");
  }
  const [active, privateArchive] = await Promise.all([
    channel.threads.fetchActive(false),
    channel.threads.fetchArchived({ type: "private", fetchAll: true, limit: 100 }, false)
  ]);
  const draftThreadIds = new Set<string>();
  for (const { threads } of [active, privateArchive]) {
    for (const thread of threads.values()) {
      if (thread.name === DRAFT_THREAD_NAME && thread.type === ChannelType.PrivateThread && thread.invitable === false &&
          thread.ownerId === OBSERVER_BOT_ID && thread.parentId === channel.id && thread.guildId === channel.guildId) {
        draftThreadIds.add(thread.id);
      }
    }
  }
  if (draftThreadIds.size > 1) throw new Error("有多個私人審閱討論串，無法確認要沿用哪一個");
  const [draftThreadId] = draftThreadIds;
  if (!draftThreadId && privateArchive.hasMore !== false) {
    throw new Error("私人討論串的封存清單不完整，無法確認是否已有審閱討論串");
  }

  const messages: Message<true>[] = [];
  const limit = 100;
  let before: string | undefined;
  for (;;) {
    const page = await channel.messages.fetch({ limit, ...(before ? { before } : {}), cache: false });
    messages.push(...page.values());
    if (page.size < limit) break;
    const oldest = page.lastKey();
    if (!oldest || (before && BigInt(oldest) >= BigInt(before))) throw new Error("客服單歷史訊息的分頁未前進");
    before = oldest;
  }
  return { channel, messages, draftThreadId };
}

/** Start the observer on the ready client owned by the Discord launcher. */
export async function attachTicketObserver(client: Client<true>, setup: ReturnType<typeof prepareTicketObserver>, environment: NodeJS.ProcessEnv) {
  if (client.user.id !== OBSERVER_BOT_ID) throw new TicketSupportSetupError("Discord token must belong to 超大 GPT");
  const guild = client.guilds.cache.get(setup.guildId);
  if (!guild?.available) throw new TicketSupportSetupError("The configured ticket guild is unavailable to 超大 GPT");
  const fetchChannel = (id: string) => {
    if (!client.isReady() || !guild.available) return Promise.reject(new Error("Discord ticket guild unavailable"));
    return client.channels.fetch(id, { force: true });
  };

  const categories = await Promise.all([...setup.categoryIds].map(id => fetchChannel(id))).catch(() => []);
  if (categories.length !== setup.categoryIds.size ||
      categories.some(channel => channel?.type !== ChannelType.GuildCategory || channel.guildId !== setup.guildId)) {
    throw new TicketSupportSetupError("A configured ticket category is unavailable to 超大 GPT");
  }
  const model = createLiveModel(environment);
  const verifyDraft = createLiveDraftVerifier(environment);
  const knowledge = await loadTicketKnowledge(setup.knowledgeRoot, environment);
  const root = resolve(".ticket-shadow");
  await mkdir(root, { recursive: true, mode: 0o700 });

  const observer = createTicketObserver(setup, {
    root, model, verifyDraft, knowledge, fetchChannel, guildMembers: guild.members,
    async readBacklog(id) {
      const channel = await fetchChannel(id);
      if (channel?.type !== ChannelType.GuildText || channel.guildId !== setup.guildId ||
          !channel.parentId || !setup.categoryIds.has(channel.parentId)) throw new Error("Ticket channel is unavailable");
      return readTicketBacklog(channel);
    }
  });
  const handlerFailure = () => console.error("Ticket observer handler unavailable");
  const startupScan = new AbortController();
  const revoke = () => {
    startupScan.abort();
    void observer.revokeAdmissions().catch(handlerFailure);
  };
  const revokeForGuild = (unavailable: { id: string }) => { if (unavailable.id === setup.guildId) revoke(); };
  let detach: (() => void) | undefined;
  const close = async () => {
    startupScan.abort();
    client.off(Events.ShardDisconnect, revoke);
    client.off(Events.GuildUnavailable, revokeForGuild);
    client.off(Events.GuildDelete, revokeForGuild);
    if (detach) detach();
    else observer.dispose();
    await observer.app.close();
  };

  const scanExistingTickets = async () => {
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (startupScan.signal.aborted || !client.isReady() || !guild.available) return;
      if (channel?.type !== ChannelType.GuildText || !channel.parentId || !setup.categoryIds.has(channel.parentId)) continue;
      await observer.scanExisting(channel).catch(() => console.error(JSON.stringify({
        event: "shadow_admission", channelId: channel.id, outcome: "failed", reason: "startup scan could not process ticket"
      })));
    }
  };

  try {
    await observer.app.listen({ host: "127.0.0.1", port: setup.port });
    client.on(Events.ShardDisconnect, revoke);
    client.on(Events.GuildUnavailable, revokeForGuild);
    client.on(Events.GuildDelete, revokeForGuild);
    detach = attachTicketObserverEvents(client, observer, handlerFailure);

    for (const channelId of setup.channelIds) {
      try {
        const channel = await fetchChannel(channelId);
        if (channel?.type !== ChannelType.GuildText || channel.guildId !== setup.guildId ||
            !channel.parentId || !setup.categoryIds.has(channel.parentId)) throw new Error();
        const pins = await channel.messages.fetchPins({ limit: 50, cache: false });
        const freshChannel = await fetchChannel(channelId);
        if (!freshChannel || pins.hasMore || !await observer.admitExisting(freshChannel, pins.items.map(pin => pin.message))) throw new Error();
      } catch {
        console.error("A listed ticket could not be admitted from its pinned opener");
      }
    }

    const admission = setup.autoAdmit || setup.channelIds.size ? "admission enabled" : "admission paused";
    console.log(`Ticket observer ready in draft-only shadow mode for guild ${setup.guildId}. Categories ${[...setup.categoryIds].join(", ")}. Ticket ${admission}.`);
    if (setup.autoAdmit && !setup.channelIds.size) {
      void scanExistingTickets().catch(() => console.error("Ticket observer startup scan could not list guild channels"));
    }
    return close;
  } catch {
    await close().catch(() => undefined);
    throw new TicketSupportSetupError("Ticket observer startup failed. Check gateway access, intents and the local Support Core port.");
  }
}
