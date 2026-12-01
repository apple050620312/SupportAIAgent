import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { ChannelType, Events, type Client } from "discord.js";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import { attachTicketObserverEvents, createTicketObserver } from "./ticket-observer.js";
import { loadTicketKnowledge, OBSERVER_BOT_ID, TicketSupportSetupError, type prepareTicketObserver } from "./ticket-support-setup.js";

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

  const observer = createTicketObserver(setup, { root, model, verifyDraft, knowledge, fetchChannel, guildMembers: guild.members });
  const handlerFailure = () => console.error("Ticket observer handler unavailable");
  const revoke = () => { void observer.revokeAdmissions().catch(handlerFailure); };
  const revokeForGuild = (unavailable: { id: string }) => { if (unavailable.id === setup.guildId) revoke(); };
  let detach: (() => void) | undefined;
  const close = async () => {
    client.off(Events.ShardDisconnect, revoke);
    client.off(Events.GuildUnavailable, revokeForGuild);
    client.off(Events.GuildDelete, revokeForGuild);
    if (detach) detach();
    else observer.dispose();
    await observer.app.close();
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
    return close;
  } catch {
    await close().catch(() => undefined);
    throw new TicketSupportSetupError("Ticket observer startup failed. Check gateway access, intents and the local Support Core port.");
  }
}
