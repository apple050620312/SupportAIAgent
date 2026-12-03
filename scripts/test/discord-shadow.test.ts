import { PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { discordStaffRoleMembers, openDiscordShadowThread, TICKET_STAFF_ROLE_ID } from "../lib/discord-shadow.js";
import { MOCK_SCOPE } from "../lib/mock-support.js";

const roleId = TICKET_STAFF_ROLE_ID;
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
  const tempMessage = { edit: vi.fn().mockResolvedValue(undefined), delete: vi.fn() };
  const thread = {
    id: "18446744073709551608", guildId: MOCK_SCOPE.guildId, parentId: MOCK_SCOPE.channelId,
    type: 12, invitable: false, ownerId: botId,
    members: { fetch: vi.fn().mockResolvedValue(new Set([botId, reviewerId])) },
    send: vi.fn<(payload: string | { content: string }) => Promise<unknown>>()
      .mockResolvedValueOnce(tempMessage).mockResolvedValue({ delete: vi.fn() }),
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
  return { directory, thread, parent, open, reportFailure, tempMessage };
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

  it("先送出無提及的暫時訊息，再編輯同一則訊息提及客服身分組並保留它", async () => {
    const { tempMessage, thread, parent, open } = shadowFixture();
    const members = new Set([botId]);
    thread.members.fetch.mockResolvedValue(members);
    tempMessage.edit.mockImplementation(() => {
      members.add(reviewerId);
      return Promise.resolve();
    });

    expect(members.has(reviewerId)).toBe(false);
    const review = await open();
    expect(parent.threads.create).toHaveBeenCalledBefore(thread.send);
    expect(thread.send).toHaveBeenCalledExactlyOnceWith("正在初始化討論串...");
    expect(thread.send.mock.calls[0]![0]).not.toContain("<@&");
    expect(thread.send).toHaveBeenCalledBefore(tempMessage.edit);
    expect(tempMessage.edit).toHaveBeenCalledExactlyOnceWith(`<@&${roleId}>`);
    expect(members.has(reviewerId)).toBe(true);

    const discard = await review.publish("draft-id", `測試草稿 <@&${roleId}>`, () => Promise.resolve());
    expect(tempMessage.edit).toHaveBeenCalledBefore(thread.members.fetch);
    expect(thread.members.fetch).toHaveBeenCalledExactlyOnceWith({ cache: false });
    const [payload] = thread.send.mock.calls[1]!;
    expect(payload).toMatchObject({ allowedMentions: { parse: [], repliedUser: false }, flags: 4 });
    expect(typeof payload === "string" ? payload : payload.content).not.toContain("<@&");
    await discard();
    expect(tempMessage.delete).not.toHaveBeenCalled();
  });

  it("討論串內有身分未通過驗證的成員時，保留討論串並停止發佈", async () => {
    const { directory, thread, parent, open, reportFailure } = shadowFixture();
    directory.fetch.mockResolvedValue(member(reviewerId));

    const review = await open();
    await expect(review.publish("draft-id", "測試草稿", () => Promise.resolve(), reportFailure))
      .rejects.toThrow("無法使用私人草稿審閱討論串");
    expect(parent.threads.create).toHaveBeenCalledOnce();
    expect(directory.fetch).toHaveBeenCalledExactlyOnceWith({ user: reviewerId, force: true, cache: false });
    expect(thread.delete).not.toHaveBeenCalled();
    expect(thread.send).toHaveBeenCalledExactlyOnceWith("正在初始化討論串...");
    expect(reportFailure).toHaveBeenCalledExactlyOnceWith("publish.verify", "討論串成員未通過客服審閱身分驗證");
  });

  it("客服人員失去身分組後，停止發佈後續草稿", async () => {
    const { directory, thread, open } = shadowFixture();
    const assertCurrent = () => Promise.resolve();
    const review = await open();
    await review.publish("draft-id", "測試草稿", assertCurrent);
    expect(thread.send).toHaveBeenCalledTimes(2);
    expect(directory.fetch).toHaveBeenCalledWith({ user: reviewerId, force: true, cache: false });

    directory.fetch.mockResolvedValue(member(reviewerId));
    await expect(review.publish("next-id", "後續草稿", assertCurrent)).rejects.toThrow("無法使用私人草稿審閱討論串");
    expect(thread.send).toHaveBeenCalledTimes(2);
  });
});
