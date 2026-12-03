import type { TicketScope } from "@support-ai-agent/contracts";
import type { ReportShadowDraftFailure, ShadowThread } from "@support-ai-agent/ticket-bridge";
import { DiscordAPIError, HTTPError, PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";

export const DRAFT_THREAD_NAME = "Support draft review";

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
  async function eligibleReviewers(channel: ParentChannel, reportSkipped?: ReportShadowDraftFailure) {
    const listed = await roleMembers?.list();
    const candidates = new Set([...staff, ...(listed?.keys() ?? [])]);
    if (candidates.has(scope.discordUserId)) throw new PrivateDraftThreadError("Ticket customer is in the reviewer roster");
    const eligible = new Map<string, { has(permission: bigint): boolean }>();
    for (const id of candidates) {
      if (id === botId) continue;
      let reviewer: GuildRoleMember | undefined;
      try {
        reviewer = listed?.get(id) ?? await currentReviewer(channel, id);
      } catch (error) {
        reportSkipped?.("openThread.reviewers", discordDraftErrorMessage(error) ?? "Could not verify staff reviewer", id);
        continue;
      }
      const permissions = reviewer && channel.permissionsFor(reviewer);
      // An invitation does not grant access to the parent channel.
      if (!permissions?.has(PermissionFlagsBits.ViewChannel)) {
        reportSkipped?.("openThread.reviewers", "Staff reviewer cannot view the ticket channel", id);
        continue;
      }
      eligible.set(id, permissions);
    }
    return eligible;
  }
  async function verify(thread: PrivateThread | null, created: PrivateThread, channel: ParentChannel) {
    if (thread?.type !== 12 || thread.id !== created.id || thread.parentId !== scope.channelId ||
        thread.guildId !== scope.guildId || thread.invitable !== false || thread.ownerId !== botId) {
      throw new PrivateDraftThreadError("Private review thread metadata did not match the ticket");
    }
    const members = await thread.members.fetch({ cache: false });
    let staffCanView = false;
    for (const id of members.keys()) {
      if (id === scope.discordUserId) throw new PrivateDraftThreadError("Ticket customer is a private thread member");
      if (id === botId) continue;
      const reviewer = await currentReviewer(channel, id);
      if (!reviewer) throw new PrivateDraftThreadError("Thread member is not a verified staff reviewer");
      staffCanView ||= channel.permissionsFor(reviewer)?.has(PermissionFlagsBits.ViewChannel) === true;
    }
    return { thread, staffCanView };
  }
  let openStage = "openThread.checkParticipants";
  let setupFailure: { error: unknown } | undefined;
  let created: PrivateThread;
  try {
    if (!botId || botId === scope.discordUserId || staff.has(scope.discordUserId)) {
      throw new PrivateDraftThreadError("Bot or reviewer configuration is invalid for this ticket");
    }
    openStage = "openThread.parent";
    const channel = await parent();
    openStage = "openThread.reviewers";
    const reviewers = await eligibleReviewers(channel, reportFailure);
    if (!reviewers.size) throw new PrivateDraftThreadError("No eligible staff reviewers found");
    openStage = "openThread.create";
    created = await channel.threads.create({ name: DRAFT_THREAD_NAME, type: 12, invitable: false });
    try {
      openStage = "openThread.verifyBeforeAdd";
      await verify(created, created, channel);
      openStage = "openThread.addReviewers";
      for (const id of reviewers.keys()) {
        try { await created.members.add(id); }
        catch (error) { reportFailure?.(openStage, discordDraftErrorMessage(error) ?? "Could not invite staff reviewer", id); }
      }
      if (roleMembers) {
        openStage = "openThread.verifyAfterAdd";
        await verify(created, created, channel);
      }
    } catch (error) {
      // Preserve the setup failure for the journal while keeping the caller's error generic.
      setupFailure = { error };
      await created.delete();
      throw new Error("Private draft thread unavailable");
    }
  } catch (error) {
    reportFailure?.(openStage, discordDraftErrorMessage(setupFailure ? setupFailure.error : error));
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
          const channel = await parent();
          stage = "publish.verify";
          const { thread, staffCanView } = await verify(await fetchChannel(created.id) as PrivateThread | null, created, channel);
          if (!staffCanView) {
            stage = "publish.reviewers";
            const reviewers = await eligibleReviewers(channel);
            // Staff with Manage Threads can view private threads without an invitation.
            if (![...reviewers.values()].some(permissions => permissions.has(PermissionFlagsBits.ManageThreads))) {
              throw new PrivateDraftThreadError("No verified staff reviewers can view the private thread");
            }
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
