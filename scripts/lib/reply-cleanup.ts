import { DiscordAPIError, Events, RESTJSONErrorCodes, type Client, type Message, type PartialMessage } from "discord.js";
import type { AgentStore } from "@support-ai-agent/store";

export const DEFAULT_REPLY_TRACK_DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;

type Log = (event: Record<string, unknown>) => void;

/** 訊息確定已不存在（被刪除或頻道已刪除）。 */
function gone(error: unknown): boolean {
  return error instanceof DiscordAPIError &&
    (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel);
}

/**
 * 客戶刪掉訊息時，AI 對那些訊息的回覆也跟著刪除（客服單與公開頻道都適用）。
 * 對應關係存在 SQLite，重新啟動後仍然有效；啟動時會補查離線期間被刪的訊息。
 * 只追蹤 trackDays 天內的回覆（AGENT_REPLY_TRACK_DAYS，預設 7 天）。
 */
export class ReplyCleanup {
  readonly #trackMs: number;

  constructor(private readonly client: Client, private readonly store: AgentStore, private readonly log: Log, trackDays = DEFAULT_REPLY_TRACK_DAYS) {
    this.#trackMs = Math.max(0, trackDays) * DAY_MS;
  }

  attach(): () => void {
    const onDelete = (message: Message | PartialMessage) => { void this.onDeleted(message.id).catch(error => this.#fail(error)); };
    const onBulk = (messages: { keys(): Iterable<string> }) => {
      void (async () => { for (const id of messages.keys()) await this.onDeleted(id); })().catch(error => this.#fail(error));
    };
    this.client.on(Events.MessageDelete, onDelete);
    this.client.on(Events.MessageBulkDelete, onBulk);
    // 每天清掉超過追蹤期限的對應。
    const prune = setInterval(() => { this.store.pruneReplyLinks(Date.now() - this.#trackMs); }, DAY_MS);
    prune.unref();
    return () => {
      clearInterval(prune);
      this.client.off(Events.MessageDelete, onDelete);
      this.client.off(Events.MessageBulkDelete, onBulk);
    };
  }

  /** 有訊息被刪除：從逐字稿移除；若它是某則 AI 回覆所回應的最後一則訊息，就刪掉那則回覆。 */
  async onDeleted(messageId: string): Promise<number> {
    this.store.markMessageDeleted(messageId);
    // 被刪的也可能是 AI 自己的回覆（代理刪的或有人手動刪的）。
    this.store.replyDeleted(messageId);
    const targets = this.store.sourceDeleted(messageId);
    for (const target of targets) await this.#deleteReply(target.channelId, target.replyId, messageId);
    return targets.length;
  }

  async #deleteReply(channelId: string, replyId: string, sourceId: string): Promise<void> {
    try {
      const channel = await this.client.channels.fetch(channelId.replace(/^public:/u, ""));
      if (!channel?.isTextBased()) return;
      await channel.messages.delete(replyId);
    } catch (error) {
      if (!gone(error)) throw error;
    }
    this.store.replyDeleted(replyId);
    this.store.markMessageDeleted(replyId);
    this.store.logEvent("reply_deleted", channelId, { replyId, sourceId });
    this.log({ event: "reply_deleted", channelId, replyId, sourceId });
  }

  /**
   * 重新啟動後補查：追蹤期限內、AI 回覆還在的對應，逐一確認來源訊息是否還在；
   * 離線期間被刪掉的照常處理。依序查詢，交給 discord.js 處理速率限制。
   */
  async reconcile(): Promise<{ checked: number; deleted: number }> {
    const since = Date.now() - this.#trackMs;
    this.store.pruneReplyLinks(since);
    const exists = new Map<string, boolean>();
    let checked = 0;
    let deleted = 0;
    for (const link of this.store.liveReplyLinks(since)) {
      const channelId = link.channelId.replace(/^public:/u, "");
      for (const sourceId of link.sourceIds) {
        if (!exists.has(sourceId)) {
          checked++;
          exists.set(sourceId, await this.#exists(channelId, sourceId));
        }
        if (exists.get(sourceId) === false) deleted += await this.onDeleted(sourceId);
      }
    }
    return { checked, deleted };
  }

  /** 查不到（已刪除）回傳 false；其他錯誤（權限、網路）當作還在，不誤刪。 */
  async #exists(channelId: string, messageId: string): Promise<boolean> {
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased()) return true;
      await channel.messages.fetch({ message: messageId, cache: false, force: true });
      return true;
    } catch (error) {
      return !gone(error);
    }
  }

  #fail(error: unknown): void {
    this.log({ event: "reply_cleanup_failed", error: error instanceof Error ? error.message : String(error) });
  }
}
