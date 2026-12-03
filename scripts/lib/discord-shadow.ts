import type { TicketScope } from "@support-ai-agent/contracts";
import type { ReportShadowDraftFailure, ShadowThread } from "@support-ai-agent/ticket-bridge";
import { DiscordAPIError, HTTPError, PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";

export const DRAFT_THREAD_NAME = "Support draft review";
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
        if (!lastId || lastId === after) throw new Error("Staff role member listing did not advance");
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
  constructor(readonly diagnostic: string) { super("Private draft thread unavailable"); }
}

function discordDraftErrorMessage(error: unknown): string | undefined {
  if (error instanceof PrivateDraftThreadError) return error.diagnostic;
  // Discord REST errors can include request bodies and URLs. Use only known codes or an HTTP status.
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
      throw new PrivateDraftThreadError("Ticket parent channel could not be verified");
    }
    const customer = await channel.guild.members.fetch({ user: scope.discordUserId, force: true });
    if ([...(roleMembers?.roleIds ?? [])].some(id => customer.roles.cache.has(id))) {
      throw new PrivateDraftThreadError("客服單建立者具有審閱人員身分組");
    }
    const permissions = channel.permissionsFor(customer);
    // Manage Threads and Administrator can see private threads without an invitation.
    if (!permissions) throw new PrivateDraftThreadError("Ticket customer permissions could not be verified");
    if (permissions.has(PermissionFlagsBits.ManageThreads) || permissions.has(PermissionFlagsBits.Administrator)) {
      throw new PrivateDraftThreadError("Ticket customer can access private threads");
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
      throw new PrivateDraftThreadError("Private review thread metadata did not match the ticket");
    }
    return thread;
  }
  let openStage = "openThread.checkParticipants";
  let threadId: string;
  let created: PrivateThread | undefined;
  try {
    if (!botId || botId === scope.discordUserId || staff.has(scope.discordUserId)) {
      throw new PrivateDraftThreadError("Bot or reviewer configuration is invalid for this ticket");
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
    try {
      // 沿用客服單機器人的方式，在編輯既有訊息時加入身分組提及。
      const tempMessage = await created.send("正在初始化討論串...");
      await tempMessage.edit(`<@&${TICKET_STAFF_ROLE_ID}>`);
    } catch (cause) {
      error = discordDraftErrorMessage(cause) ?? "無法透過編輯訊息提及客服身分組";
    }
    const line = JSON.stringify({ event: "shadow_draft", channelId: scope.channelId,
      outcome: error ? "failed" : "succeeded", stage: "openThread.roleMention", error });
    try {
      if (error) console.error(line);
      else console.log(line);
    } catch { /* 日誌寫入失敗時仍繼續檢查發佈條件。 */ }
  }
  return {
    id: threadId,
    async publish(id, text, assertCurrent, reportPublishFailure) {
      const sent: Awaited<ReturnType<PrivateThread["send"]>>[] = [];
      const discard = async () => { await Promise.all(sent.map(message => message.delete())); };
      let remaining = `Draft ${id}\nReview here with \`!draft ${id} accept\`, \`!draft ${id} edit <replacement>\`, or \`!draft ${id} reject\`.\n\n${text.replaceAll("<@&", "<\\@&")}`;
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
            if (memberId === scope.discordUserId) throw new PrivateDraftThreadError("Ticket customer is a private thread member");
            if (memberId === botId) continue;
            const reviewer = await currentReviewer(channel, memberId);
            if (!reviewer) throw new PrivateDraftThreadError("Thread member is not a verified staff reviewer");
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
