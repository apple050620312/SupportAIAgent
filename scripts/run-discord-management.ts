import { once } from "node:events";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { DiscordManagementConfigError, managementIntents, prepareDiscordManagement } from "./lib/discord-management-setup.js";
import { attachPublicChannelAgent } from "./lib/public-channel-runtime.js";
import { attachTicketObserver } from "./lib/ticket-observer-runtime.js";
import { prepareTicketObserver, TicketSupportSetupError } from "./lib/ticket-support-setup.js";

const startupFailure = "Discord 管理 bot 的 Gateway 啟動失敗";

export async function startDiscordManagement(environment: NodeJS.ProcessEnv) {
  let management: ReturnType<typeof prepareDiscordManagement>;
  let observer: Awaited<ReturnType<typeof attachTicketObserver>> | undefined;
  let publicAgent: Awaited<ReturnType<typeof attachPublicChannelAgent>> | undefined;
  try {
    management = prepareDiscordManagement(environment, undefined, async (ticket, id, text) => {
      if (!observer) throw new TicketSupportSetupError("客服單觀察器尚未就緒");
      await observer.publishRelayDraft(ticket, id, text);
    }, {
      postAnswer: async (channelId, _sourceMessageId, text) => {
        if (!publicAgent) throw new TicketSupportSetupError("公開頻道代理尚未就緒");
        await publicAgent.postAnswer(channelId, text);
      }
    });
  } catch (error) {
    if (error instanceof DiscordManagementConfigError) throw error;
    throw new DiscordManagementConfigError("Discord 管理 bot 的模型、嵌入向量或知識庫設定無效");
  }

  const observerSetup = environment.TICKET_OBSERVER_ENABLED === "true" ? prepareTicketObserver(environment) : undefined;
  const client = new Client(observerSetup ? {
    intents: [...managementIntents, GatewayIntentBits.GuildMembers],
    partials: [Partials.Message]
  } : { intents: managementIntents });
  const reportGatewayError = () => console.error("Discord 管理 bot 的 Gateway 發生錯誤");
  client.on(Events.Error, reportGatewayError);
  client.on(Events.ShardError, reportGatewayError);
  if (!observerSetup) client.once(Events.ClientReady, () => console.log("Discord 管理 bot 已就緒。"));
  const detach = management.attach(client, () => console.error("Discord 管理 bot 無法處理事件"));
  const close = async () => {
    detach();
    publicAgent?.close();
    await Promise.all([observer?.close(), client.destroy()]);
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
        throw new DiscordManagementConfigError("無法存取 Discord 管理頻道");
      });
      console.log(`Discord 管理 bot 已就緒。伺服器 ${channel.guildId} 的管理頻道 ${channel.id} 可存取。`);
      observer = await attachTicketObserver(client, observerSetup, environment,
        (ticket, handoff) => management.escalate(client, ticket, handoff));
      publicAgent = await attachPublicChannelAgent(client, observerSetup, environment,
        { escalate: (source, handoff) => management.escalatePublic(client, source, handoff) });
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
      catch { throw new TicketSupportSetupError("無法從 .env.ticket-support 載入客服單觀察器設定"); }
    }
    const close = await startDiscordManagement(process.env);
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void close().catch(() => {
        console.error("Discord 管理 bot 關閉失敗");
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
