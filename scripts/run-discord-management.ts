import { once } from "node:events";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { DiscordManagementConfigError, managementIntents, prepareDiscordManagement } from "./lib/discord-management-setup.js";
import { attachTicketObserver } from "./lib/ticket-observer-runtime.js";
import { prepareTicketObserver, TicketSupportSetupError } from "./lib/ticket-support-setup.js";

const startupFailure = "Discord management gateway startup failed";

export async function startDiscordManagement(environment: NodeJS.ProcessEnv) {
  let management: ReturnType<typeof prepareDiscordManagement>;
  try {
    management = prepareDiscordManagement(environment);
  } catch (error) {
    if (error instanceof DiscordManagementConfigError) throw error;
    throw new DiscordManagementConfigError("Invalid Discord management model, embeddings or knowledge settings");
  }

  const observerSetup = environment.TICKET_OBSERVER_ENABLED === "true" ? prepareTicketObserver(environment) : undefined;
  const client = new Client(observerSetup ? {
    intents: [...managementIntents, GatewayIntentBits.GuildMembers],
    partials: [Partials.Message]
  } : { intents: managementIntents });
  const reportGatewayError = () => console.error("Discord management gateway error");
  client.on(Events.Error, reportGatewayError);
  client.on(Events.ShardError, reportGatewayError);
  if (!observerSetup) client.once(Events.ClientReady, () => console.log("Discord management ready"));
  const detach = management.attach(client, () => console.error("Discord management handler failed"));
  let closeObserver: (() => Promise<void>) | undefined;
  const close = async () => {
    detach();
    await Promise.all([closeObserver?.(), client.destroy()]);
  };

  const startup = new AbortController();
  const ready = observerSetup && once(client, Events.ClientReady, {
    signal: AbortSignal.any([startup.signal, AbortSignal.timeout(30_000)])
  });
  try {
    await Promise.all([ready, client.login(management.botToken)]);
    if (observerSetup) {
      if (!client.isReady()) throw new Error(startupFailure);
      const channel = await management.fetchChannel(client, true).catch(() => {
        throw new DiscordManagementConfigError("Discord management channel is unavailable");
      });
      console.log(`Discord management ready in guild ${channel.guildId}. Channel ${channel.id} reachable.`);
      closeObserver = await attachTicketObserver(client, observerSetup, environment);
    }
  } catch (error) {
    await close().catch(() => undefined);
    if (error instanceof DiscordManagementConfigError || error instanceof TicketSupportSetupError) throw error;
    throw new Error(startupFailure);
  } finally {
    startup.abort();
  }
  return close;
}

if (import.meta.main) {
  try {
    if (process.env.TICKET_OBSERVER_ENABLED === "true") {
      try { process.loadEnvFile(".env.ticket-support"); }
      catch { throw new TicketSupportSetupError("Could not load the observer settings from .env.ticket-support"); }
    }
    const close = await startDiscordManagement(process.env);
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void close().catch(() => {
        console.error("Discord management shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error(error instanceof DiscordManagementConfigError || error instanceof TicketSupportSetupError ? error.message : startupFailure);
    process.exitCode = 1;
  }
}
