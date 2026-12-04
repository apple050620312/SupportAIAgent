import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { ChannelType, Events, PermissionFlagsBits, type Client, type Message, type PrivateThreadChannel, type TextChannel } from "discord.js";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import { DRAFT_THREAD_NAME, TICKET_STAFF_ROLE_ID } from "./discord-shadow.js";
import { attachDraftVerdictHandler } from "./draft-verdict.js";
import { attachTicketObserverEvents, createTicketObserver, type EscalateShadowHandoff } from "./ticket-observer.js";
import { loadTicketKnowledge, OBSERVER_BOT_ID, TicketSupportSetupError, type prepareTicketObserver } from "./ticket-support-setup.js";

const TICKET_BACKFILL_INTERVAL_MS = 30 * 60_000;
// 掃描也辨識改名前已建立的討論串。
const legacyDraftThreadName = "Support draft review";
const draftHeader = /^(?:草稿|Draft) [0-9a-f-]{36}\n/u;

async function* messagePages(channel: TextChannel | PrivateThreadChannel) {
  const limit = 100;
  let before: string | undefined;
  for (;;) {
    const page = await channel.messages.fetch({ limit, ...(before ? { before } : {}), cache: false });
    yield page;
    if (page.size < limit) return;
    const oldest = page.lastKey();
    if (!oldest || (before && BigInt(oldest) >= BigInt(before))) throw new Error("客服單歷史訊息的分頁未前進");
    before = oldest;
  }
}

async function lastPublishedDraft(thread: PrivateThreadChannel): Promise<string | undefined> {
  for await (const page of messagePages(thread)) {
    const draft = page.find(message => message.author.id === OBSERVER_BOT_ID && message.webhookId === null && draftHeader.test(message.content));
    if (draft) return draft.id;
  }
}

export async function readTicketBacklog(channel: TextChannel, checkDraftHistory = true) {
  const bot = channel.guild.members.me;
  if (!bot || !channel.permissionsFor(bot)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    throw new Error("無法讀取客服單歷史訊息");
  }
  const [active, privateArchive] = await Promise.all([
    channel.threads.fetchActive(false),
    channel.threads.fetchArchived({ type: "private", fetchAll: true, limit: 100 }, false)
  ]);
  const draftThreads = new Map<string, PrivateThreadChannel>();
  for (const { threads } of [active, privateArchive]) {
    for (const thread of threads.values()) {
      if ((thread.name === DRAFT_THREAD_NAME || thread.name === legacyDraftThreadName) &&
          thread.type === ChannelType.PrivateThread && thread.invitable === false &&
          thread.ownerId === OBSERVER_BOT_ID && thread.parentId === channel.id && thread.guildId === channel.guildId) {
        draftThreads.set(thread.id, thread);
      }
    }
  }
  if (draftThreads.size > 1) throw new Error("有多個私人審閱討論串，無法確認要沿用哪一個");
  const [draftThread] = draftThreads.values();
  if (!draftThread && privateArchive.hasMore !== false) {
    throw new Error("私人討論串的封存清單不完整，無法確認是否已有審閱討論串");
  }

  const messages: Message<true>[] = [];
  for await (const page of messagePages(channel)) {
    messages.push(...page.values());
  }
  const lastDraftId = draftThread && checkDraftHistory ? await lastPublishedDraft(draftThread) : undefined;
  return { channel, messages, draftThreadId: draftThread?.id, lastDraftId };
}

/** 在 Discord 管理 bot 就緒後啟用客服單觀察器。 */
export async function attachTicketObserver(client: Client<true>, setup: ReturnType<typeof prepareTicketObserver>, environment: NodeJS.ProcessEnv,
  escalate: EscalateShadowHandoff) {
  if (client.user.id !== OBSERVER_BOT_ID) throw new TicketSupportSetupError("Discord token 必須屬於超大 GPT");
  const guild = client.guilds.cache.get(setup.guildId);
  if (!guild?.available) throw new TicketSupportSetupError("超大 GPT 無法存取設定的客服 Discord 伺服器");
  const fetchChannel = (id: string) => {
    if (!client.isReady() || !guild.available) return Promise.reject(new Error("無法存取客服 Discord 伺服器"));
    return client.channels.fetch(id, { force: true });
  };

  const categories = await Promise.all([...setup.categoryIds].map(id => fetchChannel(id))).catch(() => []);
  if (categories.length !== setup.categoryIds.size ||
      categories.some(channel => channel?.type !== ChannelType.GuildCategory || channel.guildId !== setup.guildId)) {
    throw new TicketSupportSetupError("超大 GPT 無法存取設定的客服分類");
  }
  const model = createLiveModel(environment);
  const verifyDraft = createLiveDraftVerifier(environment);
  const knowledge = await loadTicketKnowledge(setup.knowledgeRoot, environment);
  const root = resolve(".ticket-shadow");
  await mkdir(root, { recursive: true, mode: 0o700 });

  const observer = createTicketObserver(setup, {
    root, model, verifyDraft, knowledge, fetchChannel, guildMembers: guild.members, escalate,
    async readBacklog(id, checkDraftHistory) {
      const channel = await fetchChannel(id);
      if (channel?.type !== ChannelType.GuildText || channel.guildId !== setup.guildId ||
          !channel.parentId || !setup.categoryIds.has(channel.parentId)) throw new Error("無法存取客服單頻道");
      return readTicketBacklog(channel, checkDraftHistory);
    }
  });
  const handlerFailure = () => console.error("客服單觀察器無法處理事件");
  let activeScan: AbortController | undefined;
  let sweepInterval: NodeJS.Timeout | undefined;
  const revoke = () => {
    activeScan?.abort();
    void observer.revokeAdmissions().catch(handlerFailure);
  };
  const revokeForGuild = (unavailable: { id: string }) => { if (unavailable.id === setup.guildId) revoke(); };
  let detach: (() => void) | undefined;
  let detachVerdict: (() => void) | undefined;
  const close = async () => {
    clearInterval(sweepInterval);
    activeScan?.abort();
    client.off(Events.ShardDisconnect, revoke);
    client.off(Events.GuildUnavailable, revokeForGuild);
    client.off(Events.GuildDelete, revokeForGuild);
    detachVerdict?.();
    if (detach) detach();
    else observer.dispose();
    await observer.app.close();
  };

  const scanExistingTickets = async (signal: AbortSignal) => {
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (signal.aborted || !client.isReady() || !guild.available) return;
      if (channel?.type !== ChannelType.GuildText || !channel.parentId || !setup.categoryIds.has(channel.parentId)) continue;
      await observer.scanExisting(channel).catch(() => console.error(JSON.stringify({
        event: "shadow_admission", channelId: channel.id, outcome: "failed", reason: "補稿掃描無法處理客服單"
      })));
    }
  };

  const startScan = () => {
    if (activeScan || !client.isReady() || !guild.available) return;
    activeScan = new AbortController();
    void scanExistingTickets(activeScan.signal)
      .catch(() => console.error("客服單觀察器的補稿掃描無法列出伺服器頻道"))
      .finally(() => { activeScan = undefined; });
  };

  try {
    await observer.app.listen({ host: "127.0.0.1", port: setup.port });
    client.on(Events.ShardDisconnect, revoke);
    client.on(Events.GuildUnavailable, revokeForGuild);
    client.on(Events.GuildDelete, revokeForGuild);
    detach = attachTicketObserverEvents(client, observer, handlerFailure);
    detachVerdict = attachDraftVerdictHandler(client, {
      guildId: setup.guildId,
      staffRoleIds: new Set([...(setup.staffRoleIds ?? []), TICKET_STAFF_ROLE_ID]),
      root, fetchChannel, botId: OBSERVER_BOT_ID
    });

    for (const channelId of setup.channelIds) {
      try {
        const channel = await fetchChannel(channelId);
        if (channel?.type !== ChannelType.GuildText || channel.guildId !== setup.guildId ||
            !channel.parentId || !setup.categoryIds.has(channel.parentId)) throw new Error();
        const pins = await channel.messages.fetchPins({ limit: 50, cache: false });
        const freshChannel = await fetchChannel(channelId);
        if (!freshChannel || pins.hasMore || !await observer.admitExisting(freshChannel, pins.items.map(pin => pin.message))) throw new Error();
      } catch {
        console.error("無法透過置頂的開單訊息納入指定的客服單");
      }
    }

    const admission = setup.autoAdmit || setup.channelIds.size ? "已啟用" : "已暫停";
    console.log(`客服單觀察器已就緒。Discord 伺服器 ${setup.guildId}，分類 ${[...setup.categoryIds].join(", ")}，客服單納入${admission}。`);
    if (setup.autoAdmit && !setup.channelIds.size) {
      startScan();
      sweepInterval = setInterval(startScan, TICKET_BACKFILL_INTERVAL_MS).unref();
    }
    return { close, publishRelayDraft: observer.publishRelayDraft };
  } catch {
    await close().catch(() => undefined);
    throw new TicketSupportSetupError("客服單觀察器啟動失敗。請檢查 Gateway 存取權限、Discord Intents 與本機 Support Core 連接埠。");
  }
}
