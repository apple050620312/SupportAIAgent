import { createSupportAuditRecorder } from "@support-ai-agent/ticket-bridge";

interface Overwrite { id: string; type: number; allow: { has(flag: bigint): boolean }; deny: { has(flag: bigint): boolean }; }
export interface PrivateAuditChannel {
  id: string; guildId: string; type: number;
  permissionOverwrites: { cache: { values(): IterableIterator<Overwrite> } };
  send(options: { content: string; allowedMentions: { parse: string[] } }): Promise<unknown>;
}

/** 只接受直接授予客服人員與 bot 成員的權限。管理員的可見範圍由操作者核對。 */
export function privateDiscordAudit(channel: unknown, guildId: string, channelId: string,
  staffIds: ReadonlySet<string>, botId: string,
  onFailure: (code: "SUPPORT_AUDIT_UNAVAILABLE") => void) {
  const unavailable = () => new Error("稽核頻道須經審查，且僅開放客服人員存取");
  function assertPrivate(): PrivateAuditChannel {
    if (!channel || typeof channel !== "object") throw unavailable();
    const data = channel as PrivateAuditChannel;
    if (data.id !== channelId || data.guildId !== guildId || data.type !== 0 ||
        typeof data.send !== "function" || typeof data.permissionOverwrites?.cache?.values !== "function") throw unavailable();
    const viewChannel = 1024n;
    const overwrites = [...data.permissionOverwrites.cache.values()];
    const everyone = overwrites.find((item) => item.id === guildId && item.type === 0);
    if (!everyone?.deny.has(viewChannel) || everyone.allow.has(viewChannel)) throw unavailable();
    for (const item of overwrites) {
      if (item.allow.has(viewChannel) && (item.type !== 1 || (!staffIds.has(item.id) && item.id !== botId))) throw unavailable();
    }
    return data;
  }
  assertPrivate();
  return createSupportAuditRecorder(async (text) => {
    const reviewed = assertPrivate(); // 每次發送前重新核對快取中的權限變更。
    return reviewed.send({ content: text, allowedMentions: { parse: [] } });
  }, onFailure);
}
