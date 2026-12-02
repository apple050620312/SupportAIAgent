import { PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { discordStaffRoleMembers, openDiscordShadowThread } from "../lib/discord-shadow.js";
import { MOCK_SCOPE } from "../lib/mock-support.js";

const roleId = "18446744073709551611";
const reviewerId = "18446744073709551610";
const botId = "18446744073709551609";

function member(id: string, hasRole = false, bot = false) {
  return { id, user: { bot }, roles: { cache: new Map(hasRole ? [[roleId, true]] : []) } };
}

function shadowFixture() {
  const directory = {
    list: vi.fn().mockResolvedValue(new Map([[reviewerId, member(reviewerId, true)]])),
    fetch: vi.fn().mockResolvedValue(member(reviewerId, true))
  };
  const roles = discordStaffRoleMembers(directory, new Set([roleId]));
  const invited = new Set([botId]);
  const thread = {
    id: "18446744073709551608", guildId: MOCK_SCOPE.guildId, parentId: MOCK_SCOPE.channelId,
    type: 12, invitable: false, ownerId: botId,
    members: {
      add: vi.fn((id: string) => { invited.add(id); return Promise.resolve(); }),
      fetch: vi.fn(() => Promise.resolve(invited))
    },
    send: vi.fn().mockResolvedValue({ delete: vi.fn() }),
    delete: vi.fn().mockResolvedValue(undefined)
  };
  const parent = {
    id: MOCK_SCOPE.channelId, guildId: MOCK_SCOPE.guildId, type: 0,
    guild: { members: { fetch: vi.fn().mockResolvedValue(member(MOCK_SCOPE.discordUserId)) } },
    permissionsFor: ({ id }: { id: string }) => ({
      has: (permission: bigint) => id === reviewerId && permission === PermissionFlagsBits.ViewChannel
    }),
    threads: { create: vi.fn().mockResolvedValue(thread) }
  };
  const fetchChannel = (id: string) => Promise.resolve(id === parent.id ? parent : thread);
  const reportFailure = vi.fn();
  const open = () => openDiscordShadowThread(fetchChannel, MOCK_SCOPE, new Set(), botId, roles, reportFailure);
  return { directory, thread, parent, open, reportFailure };
}

describe("Discord shadow reviewer roles", () => {
  it("lists human role members across pages", async () => {
    const firstPage = new Map(Array.from({ length: 1000 }, (_, index) => {
      const id = (1_000_000_000_000_000_000n + BigInt(index)).toString();
      return [id, member(id, index === 0)];
    }));
    const list = vi.fn().mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(new Map([[reviewerId, member(reviewerId, true)], [botId, member(botId, true, true)]]));
    const roles = discordStaffRoleMembers({ list, fetch: vi.fn() }, new Set([roleId]));

    expect([...(await roles.list()).keys()]).toEqual(["1000000000000000000", reviewerId]);
    expect(list.mock.calls).toEqual([[{ limit: 1000, cache: false }],
      [{ limit: 1000, cache: false, after: "1000000000000000999" }]]);
  });

  it("rejects an empty reviewer roster before creating a thread", async () => {
    const { directory, parent, open, reportFailure } = shadowFixture();
    directory.list.mockResolvedValue(new Map([
      [reviewerId, member(reviewerId)], [botId, member(botId, true, true)]
    ]));

    await expect(open()).rejects.toThrow("Private draft thread unavailable");
    expect(directory.list).toHaveBeenCalledExactlyOnceWith({ limit: 1000, cache: false });
    expect(parent.threads.create).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("openThread.reviewers", "No eligible staff reviewers found");
  });

  it("deletes the thread if a listed reviewer fails verification after being added", async () => {
    const { directory, thread, parent, open, reportFailure } = shadowFixture();
    directory.fetch.mockResolvedValue(member(reviewerId));

    await expect(open()).rejects.toThrow("Private draft thread unavailable");
    expect(parent.threads.create).toHaveBeenCalledOnce();
    expect(thread.members.add).toHaveBeenCalledExactlyOnceWith(reviewerId);
    expect(thread.members.fetch).toHaveBeenCalledTimes(2);
    expect(directory.fetch).toHaveBeenCalledExactlyOnceWith({ user: reviewerId, force: true, cache: false });
    expect(thread.delete).toHaveBeenCalledOnce();
    expect(thread.send).not.toHaveBeenCalled();
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("openThread.verifyAfterAdd", "Thread member is not a verified staff reviewer");
  });

  it("invites the reviewer and suppresses further drafts when their role is revoked", async () => {
    const { directory, thread, open } = shadowFixture();
    const assertCurrent = () => Promise.resolve();
    const review = await open();
    expect(thread.members.add).toHaveBeenCalledExactlyOnceWith(reviewerId);
    await review.publish("draft-id", "Synthetic draft", assertCurrent);
    expect(thread.send).toHaveBeenCalledOnce();
    expect(directory.fetch).toHaveBeenCalledWith({ user: reviewerId, force: true, cache: false });

    directory.fetch.mockResolvedValue(member(reviewerId));
    await expect(review.publish("next-id", "Next draft", assertCurrent)).rejects.toThrow("Private draft thread unavailable");
    expect(thread.send).toHaveBeenCalledOnce();
  });
});
