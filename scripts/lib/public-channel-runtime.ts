// 公開頻道代理的 Discord 接線：驗證三個頻道的存取權限、掛上訊息監聽、
// 以 allowedMentions parse: [] 發送（絕不 @任何人）。
import { ChannelType, Events, type Client, type Message, type TextChannel } from "discord.js";
import { createLiveDraftVerifier, createLiveModel } from "@support-ai-agent/agent-loop";
import {
  canUsePublicChannel, createPublicChannelAgent, PUBLIC_CHANNEL_NAMES, stripPublicMentions,
  type PublicChannelAgentDependencies
} from "./public-channel-agent.js";
import { loadTicketKnowledge, OBSERVER_BOT_ID, TicketSupportSetupError, type prepareTicketObserver } from "./ticket-support-setup.js";

export interface PublicChannelHooks {
  /** 無法回答的託管問題，在內部群開啟 ask-human relay。 */
  escalate: (source: { guildId: string; channelId: string; messageId: string }, handoff: import("@support-ai-agent/agent-loop").AgentHandoff) => Promise<void>;
}

/** 在 Discord 管理 bot 就緒後啟用公開頻道代理；未設定 PUBLIC_CHANNEL_IDS 時停用。 */
export async function attachPublicChannelAgent(client: Client<true>, setup: ReturnType<typeof prepareTicketObserver>,
  environment: NodeJS.ProcessEnv, hooks: PublicChannelHooks) {
  const noOp = { close: () => undefined, postAnswer: async () => undefined };
  if (!setup.publicChannelIds.size) {
    console.warn("公開頻道代理：未設定 PUBLIC_CHANNEL_IDS，已停用。");
    return noOp;
  }
  if (client.user.id !== OBSERVER_BOT_ID) throw new TicketSupportSetupError("Discord token 必須屬於超大 GPT");
  const guild = client.guilds.cache.get(setup.guildId);
  if (!guild?.available) throw new TicketSupportSetupError("超大 GPT 無法存取設定的客服 Discord 伺服器");
  const me = guild.members.me;
  if (!me) throw new TicketSupportSetupError("無法取得超大 GPT 的伺服器成員資料");

  // 驗證每個頻道：公開文字頻道、同一伺服器、機器人可看、可發、可讀歷史。
  // 驗證失敗的頻道只記錄並跳過，不讓整個代理掛掉。
  const channels = new Map<string, TextChannel>();
  for (const channelId of setup.publicChannelIds) {
    const name = PUBLIC_CHANNEL_NAMES[channelId] ?? channelId;
    let channel: TextChannel | undefined;
    try {
      const fetched = await client.channels.fetch(channelId, { force: true });
      if (fetched?.type === ChannelType.GuildText && fetched.guildId === setup.guildId) channel = fetched;
    } catch {
      channel = undefined;
    }
    if (!channel || !canUsePublicChannel(channel, me)) {
      console.warn(`公開頻道代理：無法存取 #${name}（${channelId}），已跳過此頻道。請確認機器人有檢視、發送與讀取歷史的權限。`);
      continue;
    }
    channels.set(channelId, channel);
  }
  if (!channels.size) {
    console.warn("公開頻道代理：三個頻道皆無法存取，已停用。");
    return noOp;
  }

  const knowledge = await loadTicketKnowledge(setup.knowledgeRoot, environment);
  const sendMessage = async (channelId: string, text: string): Promise<void> => {
    const channel = channels.get(channelId);
    if (!channel) throw new Error(`公開頻道 ${channelId} 未啟用`);
    // 去提及是安全網；allowedMentions parse: [] 才是真正阻擋 ping 的機制。
    await channel.send({ content: stripPublicMentions(text), allowedMentions: { parse: [] } });
  };
  const deps: PublicChannelAgentDependencies = {
    guildId: setup.guildId,
    channelIds: new Set(channels.keys()),
    model: createLiveModel(environment),
    verifyDraft: createLiveDraftVerifier(environment),
    knowledge,
    support: setup.support,
    guildMembers: guild.members,
    staffRoleIds: setup.staffRoleIds,
    botId: OBSERVER_BOT_ID,
    sendMessage,
    escalate: hooks.escalate
  };
  const agent = createPublicChannelAgent(deps);
  const onMessage = (message: Message) => {
    void agent.receive(message as unknown as Parameters<typeof agent.receive>[0]).catch(error => {
      console.warn(`公開頻道代理：處理訊息失敗（${message.id}）：${error instanceof Error ? error.message : String(error)}`);
    });
  };
  client.on(Events.MessageCreate, onMessage);
  console.warn(`公開頻道代理已啟用：${[...channels.keys()].map(id => `#${PUBLIC_CHANNEL_NAMES[id] ?? id}`).join("、")}`);
  return {
    close() {
      client.off(Events.MessageCreate, onMessage);
      agent.dispose();
    },
    postAnswer: agent.postAnswer
  };
}
