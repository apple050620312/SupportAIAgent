import type { TicketScope } from "@support-ai-agent/contracts";
import type { ReportShadowDraftFailure, ShadowThread } from "@support-ai-agent/ticket-bridge";
import { DiscordAPIError, HTTPError, PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";

export const DRAFT_THREAD_NAME = "客服草稿審閱";
export const TICKET_STAFF_ROLE_ID = "1211252450066169948";

type FetchChannel = (id: string) => Promise<unknown>;

interface GuildRoleMember {
  id: string;
  user: { bot: boolean };
  roles: { cache: ReadonlyMap<string, unknown> };
}

interface GuildMemberDirectory {
  fetch(options: { user: string; force: true; cache: false }): Promise<GuildRoleMember>;
  list(options: { limit: number; after?: string; cache: false }): Promise<ReadonlyMap<string, GuildRoleMember>>;
}

interface StaffRoleMembers {
  readonly roleIds: ReadonlySet<string>;
  get(userId: string): Promise<GuildRoleMember | undefined>;
  has(userId: string): Promise<boolean>;
  list(): Promise<ReadonlyMap<string, GuildRoleMember>>;
}

export function discordStaffRoleMembers(members: GuildMemberDirectory, roleIds: ReadonlySet<string>): StaffRoleMembers {
  const roles = [...roleIds];
  const matches = (member: GuildRoleMember) => !member.user.bot && roles.some(id => member.roles.cache.has(id));
  async function get(userId: string): Promise<GuildRoleMember | undefined> {
    try {
      const member = await members.fetch({ user: userId, force: true, cache: false });
      if (member.id === userId && matches(member)) return member;
    } catch { return undefined; }
  }
  return {
    roleIds,
    get,
    async has(userId) { return (await get(userId)) !== undefined; },
    async list() {
      // 以 REST 分頁列出成員（實測無須 Server Members Intent）；身分組提及的成員 ID
      // 端點不開放給機器人，故不用它。
      const limit = 1000;
      const reviewers = new Map<string, GuildRoleMember>();
      let after: string | undefined;
      for (;;) {
        const page = await members.list({ limit, cache: false, ...(after ? { after } : {}) });
        let lastId: string | undefined;
        for (const member of page.values()) {
          lastId = member.id;
          if (matches(member)) reviewers.set(member.id, member);
        }
        if (page.size < limit) return reviewers;
        if (!lastId || lastId === after) throw new Error("客服身分組成員清單的分頁未前進");
        after = lastId;
      }
    }
  };
}

interface ParentChannel {
  id: string;
  guildId: string;
  type: number;
  guild: { members: { fetch(options: { user: string; force: true; cache?: false }): Promise<GuildRoleMember> } };
  permissionsFor(member: GuildRoleMember): { has(permission: bigint): boolean } | null;
  threads: { create(options: { name: string; type: 12; invitable: false }): Promise<PrivateThread> };
}
interface PrivateThread {
  id: string;
  guildId: string;
  parentId: string;
  type: number;
  invitable: boolean;
  ownerId: string;
  members: {
    fetch(options: { cache: false }): Promise<{ keys(): IterableIterator<string>; has(id: string): boolean }>;
  };
  send(content: string): Promise<{ edit(content: string): Promise<unknown> }>;
  send(options: { content: string; allowedMentions: { parse: []; repliedUser: false }; flags: number }): Promise<{ delete(): Promise<unknown> }>;
}

class PrivateDraftThreadError extends Error {
  constructor(readonly diagnostic: string) { super("無法使用私人草稿審閱討論串"); }
}

function discordDraftErrorMessage(error: unknown): string | undefined {
  if (error instanceof PrivateDraftThreadError) return error.diagnostic;
  // 只記錄已知的 Discord REST 錯誤代碼或 HTTP 狀態，避免洩露請求內容與 URL。
  if (error instanceof DiscordAPIError && typeof error.code === "number") {
    const name = RESTJSONErrorCodes[error.code];
    if (name) return `Discord API 錯誤 ${error.code} (${name})`;
  }
  if (error instanceof HTTPError && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    return `Discord HTTP 錯誤 ${error.status}`;
  }
}

export async function openDiscordShadowThread(fetchChannel: FetchChannel, scope: TicketScope,
  staff: ReadonlySet<string>, botId: string, roleMembers?: StaffRoleMembers,
  reportFailure?: ReportShadowDraftFailure, existingThreadId?: string): Promise<ShadowThread> {
  async function parent(): Promise<ParentChannel> {
    const channel = await fetchChannel(scope.channelId) as ParentChannel | null;
    if (channel?.type !== 0 || channel.id !== scope.channelId || channel.guildId !== scope.guildId) {
      throw new PrivateDraftThreadError("無法驗證客服單上層頻道");
    }
    const customer = await channel.guild.members.fetch({ user: scope.discordUserId, force: true });
    if ([...(roleMembers?.roleIds ?? [])].some(id => customer.roles.cache.has(id))) {
      throw new PrivateDraftThreadError("客服單建立者具有審閱人員身分組");
    }
    const permissions = channel.permissionsFor(customer);
    // 具備 Manage Threads 或 Administrator 權限的成員可直接檢視私人討論串。
    if (!permissions) throw new PrivateDraftThreadError("無法確認客戶在客服單的權限");
    if (permissions.has(PermissionFlagsBits.ManageThreads) || permissions.has(PermissionFlagsBits.Administrator)) {
      throw new PrivateDraftThreadError("客服單客戶可以存取私人討論串");
    }
    return channel;
  }
  async function currentReviewer(channel: ParentChannel, id: string): Promise<GuildRoleMember | undefined> {
    if (!staff.has(id)) return roleMembers?.get(id);
    const member = await channel.guild.members.fetch({ user: id, force: true, cache: false });
    if (member.id === id && !member.user.bot) return member;
  }
  function verifyThread(thread: PrivateThread | null, threadId: string) {
    if (thread?.type !== 12 || thread.id !== threadId || thread.parentId !== scope.channelId ||
        thread.guildId !== scope.guildId || thread.invitable !== false || thread.ownerId !== botId) {
      throw new PrivateDraftThreadError("私人審閱討論串的資料與客服單不符");
    }
    return thread;
  }
  let openStage = "openThread.checkParticipants";
  let threadId: string;
  let created: PrivateThread | undefined;
  try {
    if (!botId || botId === scope.discordUserId || staff.has(scope.discordUserId)) {
      throw new PrivateDraftThreadError("此客服單的 bot 或審閱人員設定無效");
    }
    if (existingThreadId) {
      threadId = existingThreadId;
    } else {
      openStage = "openThread.parent";
      const channel = await parent();
      openStage = "openThread.create";
      created = await channel.threads.create({ name: DRAFT_THREAD_NAME, type: 12, invitable: false });
      openStage = "openThread.verifyBeforeMention";
      threadId = verifyThread(created, created.id).id;
    }
  } catch (error) {
    reportFailure?.(openStage, discordDraftErrorMessage(error));
    throw error;
  }
  let checkRoster = false;
  if (created && roleMembers?.roleIds.has(TICKET_STAFF_ROLE_ID)) {
    checkRoster = true;
    let error: string | undefined;
    let outcome: "succeeded" | "failed" | "skipped" = "succeeded";
    let mentioned = 0;
    try {
      // 身分組提及在私人頻道會跳過部分成員，因此先掃描身分組成員，再編輯同一則
      // 暫時訊息逐一提及每位成員。編輯既有訊息不會發送提及通知。
      // 名單取自 REST 身分組成員清單（無須 Server Members Intent），保持動態。
      const roster = await roleMembers.list();
      if (roster.size === 0) {
        outcome = "skipped";
        error = "客服身分組成員名單為空";
      } else {
        const tempMessage = await created.send("正在初始化討論串...");
        await tempMessage.edit([...roster.keys()].map(id => `<@${id}>`).join(" "));
        mentioned = roster.size;
      }
    } catch (cause) {
      outcome = "failed";
      error = discordDraftErrorMessage(cause) ?? "無法透過編輯訊息逐一提及客服身分組成員";
    }
    const line = JSON.stringify({ event: "shadow_draft", channelId: scope.channelId,
      outcome, stage: "openThread.individualMentions", mentioned, error });
    try {
      if (outcome === "failed") console.error(line);
      else console.log(line);
    } catch { /* 日誌寫入失敗時仍繼續檢查發佈條件。 */ }
  }
  return {
    id: threadId,
    async publishNote(text, assertCurrent, reportFailure) {
      // 與草稿發佈相同的成員檢查（客戶不得在討論串內、成員須通過審閱身分
      // 驗證、至少一位客服人員可檢視），但不帶草稿標頭、不登記草稿、不撤回。
      let remaining = text;
      let stage = "publishNote";
      try {
        while (remaining) {
          stage = "publishNote.parent";
          const channel = await parent();
          stage = "publishNote.verify";
          const thread = verifyThread(await fetchChannel(threadId) as PrivateThread | null, threadId);
          const members = await thread.members.fetch({ cache: false });
          let staffCanView = false;
          for (const memberId of members.keys()) {
            if (memberId === scope.discordUserId) throw new PrivateDraftThreadError("客服單客戶已加入私人審閱討論串");
            if (memberId === botId) continue;
            const reviewer = await currentReviewer(channel, memberId);
            if (!reviewer) throw new PrivateDraftThreadError("討論串成員未通過客服審閱身分驗證");
            staffCanView ||= channel.permissionsFor(reviewer)?.has(PermissionFlagsBits.ViewChannel) === true;
          }
          if (!staffCanView) {
            stage = "publishNote.reviewers";
            throw new PrivateDraftThreadError("沒有具備檢視權限的客服人員加入私人審閱討論串");
          }
          stage = "publishNote.assertCurrent";
          await assertCurrent();
          let end = Math.min(remaining.length, 1800);
          if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1]!)) end--;
          stage = "publishNote.send";
          await thread.send({ content: remaining.slice(0, end),
            allowedMentions: { parse: [], repliedUser: false }, flags: 4 });
          remaining = remaining.slice(end);
          stage = "publishNote.assertCurrent";
          await assertCurrent();
        }
      } catch (error) {
        reportFailure?.(stage, discordDraftErrorMessage(error));
        throw error;
      }
    },
    async publish(id, text, assertCurrent, reportPublishFailure) {
      const sent: Awaited<ReturnType<PrivateThread["send"]>>[] = [];
      const discard = async () => { await Promise.all(sent.map(message => message.delete())); };
      let remaining = `草稿 ${id}\n請在此討論串使用 \`!draft ${id} accept\`、\`!draft ${id} edit <replacement>\` 或 \`!draft ${id} reject\` 審閱草稿。\n\n${text.replaceAll("<@&", "<\\@&")}`;
      let stage = "publish";
      try {
        while (remaining) {
          stage = "publish.parent";
          const channel = await parent();
          stage = "publish.verify";
          const thread = verifyThread(await fetchChannel(threadId) as PrivateThread | null, threadId);
          const members = await thread.members.fetch({ cache: false });
          if (checkRoster) {
            checkRoster = false;
            const roster = await roleMembers?.list().catch(() => undefined);
            for (const [reviewerId, reviewer] of roster ?? []) {
              if (reviewer.roles.cache.has(TICKET_STAFF_ROLE_ID) && !members.has(reviewerId)) {
                reportPublishFailure?.("openThread.reviewers", "客服身分組成員未加入私人審閱討論串", reviewerId);
              }
            }
          }
          let staffCanView = false;
          for (const memberId of members.keys()) {
            if (memberId === scope.discordUserId) throw new PrivateDraftThreadError("客服單客戶已加入私人審閱討論串");
            if (memberId === botId) continue;
            const reviewer = await currentReviewer(channel, memberId);
            if (!reviewer) throw new PrivateDraftThreadError("討論串成員未通過客服審閱身分驗證");
            staffCanView ||= channel.permissionsFor(reviewer)?.has(PermissionFlagsBits.ViewChannel) === true;
          }
          if (!staffCanView) {
            stage = "publish.reviewers";
            throw new PrivateDraftThreadError("沒有具備檢視權限的客服人員加入私人審閱討論串");
          }
          stage = "publish.assertCurrent";
          await assertCurrent();
          let end = Math.min(remaining.length, 1800);
          if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1]!)) end--;
          stage = "publish.send";
          sent.push(await thread.send({ content: remaining.slice(0, end),
            allowedMentions: { parse: [], repliedUser: false }, flags: 4 }));
          remaining = remaining.slice(end);
          stage = "publish.assertCurrent";
          await assertCurrent();
        }
        return discard;
      } catch (error) {
        try { await discard(); }
        finally { reportPublishFailure?.(stage, discordDraftErrorMessage(error)); }
        throw error;
      }
    }
  };
}
