import { ChannelType, type Client, type Message } from "discord.js";
import { activeStatusSummary, statusReport, type StatusBoard, type StatusChannelKind, type StatusMessage } from "@support-ai-agent/agent";

/** 公告與即時狀態頻道（2026-12-18 擁有者指定）。 */
export interface StatusChannels {
  readonly status?: string;
  readonly maintenance: readonly string[];
  readonly service: readonly string[];
  readonly customer: readonly string[];
}

const CACHE_MS = 2 * 60_000;
const LOOKBACK_MS = 14 * 24 * 60 * 60_000;

function toStatusMessage(message: Message, kind: StatusChannelKind): StatusMessage {
  return { channelId: message.channelId, kind, at: message.createdTimestamp, content: message.content,
    embeds: message.embeds.map(embed => ({ title: embed.title, description: embed.description })) };
}

/** 讀 Discord 公告與即時狀態頻道最近 14 天的訊息，2 分鐘快取；讀不到的頻道略過（不影響客服回覆）。 */
export function createStatusBoard(client: Client, channels: StatusChannels, log: (event: Record<string, unknown>) => void = () => undefined): StatusBoard {
  let cache: { at: number; messages: StatusMessage[] } | null = null;
  let loading: Promise<StatusMessage[]> | null = null;
  const sources: [string, StatusChannelKind][] = [
    ...(channels.status ? [[channels.status, "status"] as [string, StatusChannelKind]] : []),
    ...channels.maintenance.map(id => [id, "maintenance"] as [string, StatusChannelKind]),
    ...channels.service.map(id => [id, "service"] as [string, StatusChannelKind]),
    ...channels.customer.map(id => [id, "customer"] as [string, StatusChannelKind])
  ];
  const load = async (): Promise<StatusMessage[]> => {
    const since = Date.now() - LOOKBACK_MS;
    const all: StatusMessage[] = [];
    for (const [id, kind] of sources) {
      try {
        const channel = await client.channels.fetch(id);
        if (!channel || (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement)) continue;
        const messages = await channel.messages.fetch({ limit: kind === "status" ? 100 : 30 });
        for (const message of messages.values()) if (message.createdTimestamp >= since) all.push(toStatusMessage(message, kind));
      } catch (error) {
        log({ event: "status_channel_failed", channelId: id, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    return all;
  };
  const messages = async (): Promise<StatusMessage[]> => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache.messages;
    loading ??= load().then(result => { cache = { at: Date.now(), messages: result }; return result; }).finally(() => { loading = null; });
    return loading;
  };
  const visible = (list: StatusMessage[], includeCustomer: boolean) => includeCustomer ? list : list.filter(message => message.kind !== "customer");
  return {
    active: async includeCustomer => activeStatusSummary(visible(await messages(), includeCustomer), Date.now(), includeCustomer),
    report: async (includeCustomer, keyword) => statusReport(visible(await messages(), includeCustomer), Date.now(), includeCustomer, keyword)
  };
}

/** 預設的公告與即時狀態頻道（超大咖託管 Discord）；設定可覆蓋，設成空字串則不讀。 */
const DEFAULT_CHANNELS = {
  status: "1209854337581588543", maintenance: "1212317034747007037", service: "1209854335153086476", customer: "1361030038908047610"
} as const;

function ids(value: string | undefined, fallback: string): string[] {
  return (value ?? fallback).split(",").map(id => id.trim()).filter(id => /^\d{17,20}$/u.test(id));
}

/** 從設定讀頻道：AGENT_STATUS_CHANNEL_ID、AGENT_MAINTENANCE_CHANNEL_IDS、AGENT_ANNOUNCEMENT_CHANNEL_IDS、AGENT_CUSTOMER_ANNOUNCEMENT_CHANNEL_IDS。 */
export function statusChannels(env: NodeJS.ProcessEnv): StatusChannels {
  const status = ids(env.AGENT_STATUS_CHANNEL_ID, DEFAULT_CHANNELS.status)[0];
  return { ...(status ? { status } : {}), maintenance: ids(env.AGENT_MAINTENANCE_CHANNEL_IDS, DEFAULT_CHANNELS.maintenance),
    service: ids(env.AGENT_ANNOUNCEMENT_CHANNEL_IDS, DEFAULT_CHANNELS.service), customer: ids(env.AGENT_CUSTOMER_ANNOUNCEMENT_CHANNEL_IDS, DEFAULT_CHANNELS.customer) };
}
