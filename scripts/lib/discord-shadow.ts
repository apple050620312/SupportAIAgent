import type { TicketScope } from "@support-ai-agent/contracts";
import type { ReportShadowDraftFailure, ShadowThread } from "@support-ai-agent/ticket-bridge";
import { DiscordAPIError, HTTPError, RESTJSONErrorCodes } from "discord.js";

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
  has(userId: string): Promise<boolean>;
  list(): Promise<ReadonlySet<string>>;
}

export function discordStaffRoleMembers(members: GuildMemberDirectory, roleIds: ReadonlySet<string>): StaffRoleMembers {
  const roles = [...roleIds];
  const matches = (member: GuildRoleMember) => !member.user.bot && roles.some(id => member.roles.cache.has(id));
  return {
    async has(userId) {
      try {
        const member = await members.fetch({ user: userId, force: true, cache: false });
        return member.id === userId && matches(member);
      } catch { return false; }
    },
    async list() {
      const limit = 1000;
      const reviewers = new Set<string>();
      let after: string | undefined;
      for (;;) {
        const page = await members.list({ limit, cache: false, ...(after ? { after } : {}) });
        let lastId: string | undefined;
        for (const member of page.values()) {
          lastId = member.id;
          if (matches(member)) reviewers.add(member.id);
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
  guild: { members: { fetch(options: { user: string; force: true }): Promise<unknown> } };
  permissionsFor(member: unknown): { has(permission: bigint): boolean } | null;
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
    add(id: string): Promise<unknown>;
    fetch(options: { cache: false }): Promise<{ keys(): IterableIterator<string> }>;
  };
  send(options: { content: string; allowedMentions: { parse: []; repliedUser: false }; flags: number }): Promise<{ delete(): Promise<unknown> }>;
  delete(): Promise<unknown>;
}

class PrivateDraftThreadError extends Error {
  constructor(readonly diagnostic: string) { super("Private draft thread unavailable"); }
}

function discordDraftErrorMessage(error: unknown): string | undefined {
  if (error instanceof PrivateDraftThreadError) return error.diagnostic;
  // Discord REST errors can include request bodies and URLs. Use only known codes or an HTTP status.
  if (error instanceof DiscordAPIError && typeof error.code === "number") {
    const name = RESTJSONErrorCodes[error.code];
    if (name) return `Discord API error ${error.code} (${name})`;
  }
  if (error instanceof HTTPError && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) {
    return `Discord HTTP error ${error.status}`;
  }
}

export async function openDiscordShadowThread(fetchChannel: FetchChannel, scope: TicketScope,
  staff: ReadonlySet<string>, botId: string, roleMembers?: StaffRoleMembers,
  reportFailure?: ReportShadowDraftFailure): Promise<ShadowThread> {
  async function parent(): Promise<ParentChannel> {
    const channel = await fetchChannel(scope.channelId) as ParentChannel | null;
    if (channel?.type !== 0 || channel.id !== scope.channelId || channel.guildId !== scope.guildId) {
      throw new PrivateDraftThreadError("Ticket parent channel could not be verified");
    }
    const customer = await channel.guild.members.fetch({ user: scope.discordUserId, force: true });
    const permissions = channel.permissionsFor(customer);
    // Manage Threads and Administrator can see private threads without an invitation.
    if (!permissions) throw new PrivateDraftThreadError("Ticket customer permissions could not be verified");
    if (permissions.has(1n << 34n) || permissions.has(1n << 3n)) {
      throw new PrivateDraftThreadError("Ticket customer can access private threads");
    }
    return channel;
  }
  async function verify(thread: PrivateThread | null, created: PrivateThread): Promise<PrivateThread> {
    if (thread?.type !== 12 || thread.id !== created.id || thread.parentId !== scope.channelId ||
        thread.guildId !== scope.guildId || thread.invitable !== false || thread.ownerId !== botId) {
      throw new PrivateDraftThreadError("Private review thread metadata did not match the ticket");
    }
    const members = await thread.members.fetch({ cache: false });
    for (const id of members.keys()) {
      if (id === scope.discordUserId) throw new PrivateDraftThreadError("Ticket customer is a private thread member");
      if (id !== botId && !staff.has(id) && !await roleMembers?.has(id)) {
        throw new PrivateDraftThreadError("Thread member is not a verified staff reviewer");
      }
    }
    return thread;
  }
  let openStage = "openThread.checkParticipants";
  let addingReviewerId: string | undefined;
  let setupFailure: { error: unknown } | undefined;
  let created: PrivateThread;
  try {
    if (!botId || botId === scope.discordUserId || staff.has(scope.discordUserId)) {
      throw new PrivateDraftThreadError("Bot or reviewer configuration is invalid for this ticket");
    }
    openStage = "openThread.parent";
    const channel = await parent();
    openStage = "openThread.reviewers";
    const reviewers = roleMembers ? new Set([...staff, ...await roleMembers.list()]) : staff;
    if (!reviewers.size) throw new PrivateDraftThreadError("No eligible staff reviewers found");
    if (reviewers.has(scope.discordUserId)) throw new PrivateDraftThreadError("Ticket customer is in the reviewer roster");
    openStage = "openThread.create";
    created = await channel.threads.create({ name: "Support draft review", type: 12, invitable: false });
    try {
      openStage = "openThread.verifyBeforeAdd";
      await verify(created, created);
      openStage = "openThread.addReviewers";
      for (const id of reviewers) {
        addingReviewerId = id;
        await created.members.add(id);
      }
      addingReviewerId = undefined;
      if (roleMembers) {
        openStage = "openThread.verifyAfterAdd";
        await verify(created, created);
      }
    } catch (error) {
      // Preserve the setup failure for the journal while keeping the caller's error generic.
      setupFailure = { error };
      await created.delete();
      throw new Error("Private draft thread unavailable");
    }
  } catch (error) {
    const message = discordDraftErrorMessage(setupFailure ? setupFailure.error : error);
    if (addingReviewerId) reportFailure?.(openStage, message, addingReviewerId);
    else reportFailure?.(openStage, message);
    throw error;
  }
  return {
    id: created.id,
    async publish(id, text, assertCurrent, reportPublishFailure) {
      const sent: Awaited<ReturnType<PrivateThread["send"]>>[] = [];
      const discard = async () => { await Promise.all(sent.map(message => message.delete())); };
      let remaining = `Draft ${id}\nReview here with \`!draft ${id} accept\`, \`!draft ${id} edit <replacement>\`, or \`!draft ${id} reject\`.\n\n${text}`;
      let stage = "publish";
      try {
        while (remaining) {
          stage = "publish.parent";
          await parent();
          stage = "publish.verify";
          const thread = await verify(await fetchChannel(created.id) as PrivateThread | null, created);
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
