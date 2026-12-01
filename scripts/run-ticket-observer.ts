import { once } from "node:events";
import { mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { ChannelType, Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import { attachTicketObserverEvents, createTicketObserver } from "./lib/ticket-observer.js";
import { loadTicketKnowledge, OBSERVER_BOT_ID, prepareTicketObserver, TicketSupportSetupError } from "./lib/ticket-support-setup.js";

async function readObserverToken(): Promise<string> {
  try {
    const file = await open(resolve(homedir(), ".config/support-ai-agent/discord-bot-token"), "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error();
      const token = (await file.readFile("utf8")).trim();
      if (!token || token.startsWith("REPLACE_")) throw new Error();
      return token;
    } finally { await file.close(); }
  } catch {
    throw new TicketSupportSetupError("Read the observer token from ~/.config/support-ai-agent/discord-bot-token with mode 600");
  }
}

async function start(environment: NodeJS.ProcessEnv): Promise<() => Promise<void>> {
  const setup = prepareTicketObserver(environment);
  if (!setup.autoAdmit && !setup.channelIds.size) {
    console.log("Ticket observer is disabled. Auto-admission is off and the channel allowlist is empty.");
    return () => Promise.resolve();
  }
  const token = await readObserverToken();
  const model = createLiveModel(environment);
  const verifyDraft = createLiveDraftVerifier(environment);
  const knowledge = await loadTicketKnowledge(setup.knowledgeRoot, environment);
  const root = resolve(".ticket-shadow");
  await mkdir(root, { recursive: true, mode: 0o700 });

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers],
    partials: [Partials.Message]
  });
  const gatewayError = () => console.error("Ticket observer Discord gateway error");
  client.on(Events.Error, gatewayError);
  client.on(Events.ShardError, gatewayError);
  let observer: ReturnType<typeof createTicketObserver> | undefined;
  let detach: (() => void) | undefined;
  const close = async () => {
    detach?.();
    await Promise.all([client.destroy(), observer?.app.close()]);
  };
  try {
    await Promise.all([
      once(client, Events.ClientReady, { signal: AbortSignal.timeout(30_000) }),
      client.login(token)
    ]);
    if (client.user?.id !== OBSERVER_BOT_ID) throw new TicketSupportSetupError("Discord token must belong to 超大 GPT");
    const guild = client.guilds.cache.get(setup.guildId);
    if (!guild?.available) throw new TicketSupportSetupError("The configured ticket guild is unavailable to 超大 GPT");
    const fetchChannel = (id: string) => {
      if (!client.isReady() || !guild.available) return Promise.reject(new Error("Discord ticket guild unavailable"));
      return client.channels.fetch(id, { force: true });
    };
    observer = createTicketObserver(setup, { root, model, verifyDraft, knowledge, fetchChannel, guildMembers: guild.members });
    await observer.app.listen({ host: "127.0.0.1", port: setup.port });
    const handlerFailure = () => console.error("Ticket observer handler unavailable");
    const revoke = () => { void observer?.revokeAdmissions().catch(handlerFailure); };
    client.on(Events.ShardDisconnect, revoke);
    client.on(Events.GuildUnavailable, unavailable => { if (unavailable.id === setup.guildId) revoke(); });
    client.on(Events.GuildDelete, removed => { if (removed.id === setup.guildId) revoke(); });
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
    console.log("Ticket observer ready in draft-only shadow mode");
    return close;
  } catch (error) {
    await close().catch(() => undefined);
    if (error instanceof TicketSupportSetupError) throw error;
    throw new TicketSupportSetupError("Ticket observer startup failed. Check gateway access, intents and the local Support Core port.");
  }
}

if (import.meta.main) {
  try {
    const close = await start(process.env);
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      void close().catch(() => {
        console.error("Ticket observer shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    console.error(error instanceof TicketSupportSetupError ? error.message : "Ticket observer setup failed");
    process.exitCode = 1;
  }
}
