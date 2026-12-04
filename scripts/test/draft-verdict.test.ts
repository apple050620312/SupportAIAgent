import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ButtonInteraction, ModalSubmitInteraction } from "discord.js";
import {
  attachDraftVerdictHandler, DRAFT_EDIT_INPUT_ID, draftAcceptCustomId, draftEditCustomId, draftEditModal,
  draftEditModalCustomId, draftRejectCustomId, draftVerdictButtons, handleDraftVerdictInteraction,
  resolveDraftBody, stripHandoffMarker, type DraftVerdictDependencies
} from "../lib/draft-verdict.js";

const guildId = "18446744073709551601";
const threadId = "18446744073709551602";
const ticketChannelId = "18446744073709551603";
const botId = "18446744073709551604";
const staffId = "18446744073709551605";
const staffRoleId = "1211252450066169948";
const draftId = "aaa20efb-3bbe-427c-b499-eb0cbf903756";
const otherDraftId = "bbb20efb-3bbe-427c-b499-eb0cbf903756";

const draftHeader = (id: string, instruction: string) => `草稿 ${id}\n${instruction}\n\n`;
const newInstruction = "請使用下方的按鈕審閱草稿：接受、修改、拒絕。";
const oldInstruction = `請在此討論串使用 \`!draft ${draftId} accept\`、\`!draft ${draftId} edit <replacement>\` 或 \`!draft ${draftId} reject\` 審閱草稿。`;
const draftBody = "需要向客戶確認：\n• 請提供上傳頁面的完整報錯截圖。\n\n需要人工客服協助。";
const customerText = "需要向客戶確認：\n• 請提供上傳頁面的完整報錯截圖。";

interface FixtureMessage {
  id: string;
  authorId: string;
  content: string;
}

function fixture(root: string, messages: FixtureMessage[]) {
  const map = new Map(messages.map(message => [message.id, { id: message.id, author: { id: message.authorId }, content: message.content }]));
  let nextId = 3000000000000000000n;
  const thread = {
    id: threadId, type: 12, guildId, parentId: ticketChannelId,
    messages: {
      fetch: vi.fn(({ limit, before }: { limit: number; before?: string }) => {
        const all = [...map.values()].sort((a, b) => BigInt(b.id) < BigInt(a.id) ? 1 : -1);
        const filtered = before ? all.filter(message => BigInt(message.id) < BigInt(before)) : all;
        return Promise.resolve(new Map(filtered.slice(0, limit).map(message => [message.id, message])));
      })
    },
    send: vi.fn((content: string) => {
      const id = (nextId++).toString();
      map.set(id, { id, author: { id: botId }, content });
      return Promise.resolve({});
    })
  };
  const parent = {
    id: ticketChannelId, type: 0, guildId,
    send: vi.fn(() => Promise.resolve({}))
  };
  const fetchChannel = (id: string) => Promise.resolve(id === threadId ? thread : id === ticketChannelId ? parent : null);
  const deps: DraftVerdictDependencies = {
    guildId, staffRoleIds: new Set([staffRoleId]), root, fetchChannel, botId
  };
  return { thread, parent, fetchChannel, deps, map };
}

function buttonInteraction(userId: string, customId: string, roles: string[] = [staffRoleId]) {
  const state = { deferred: false, replied: false };
  const interaction = {
    customId, guildId, channelId: threadId,
    user: { id: userId, bot: false },
    member: { roles },
    inGuild: () => true,
    isButton: () => true,
    isModalSubmit: () => false,
    get deferred() { return state.deferred; },
    get replied() { return state.replied; },
    deferUpdate: vi.fn(() => { state.deferred = true; }),
    reply: vi.fn(() => { state.replied = true; }),
    followUp: vi.fn(() => undefined),
    editReply: vi.fn(() => undefined),
    showModal: vi.fn(() => undefined),
    message: { edit: vi.fn(() => undefined) }
  };
  return interaction;
}

function modalInteraction(userId: string, customId: string, replacement: string, roles: string[] = [staffRoleId]) {
  const base = buttonInteraction(userId, customId, roles);
  return {
    ...base,
    isButton: () => false,
    isModalSubmit: () => true,
    fields: { getTextInputValue: (id: string) => { expect(id).toBe(DRAFT_EDIT_INPUT_ID); return replacement; } }
  };
}

async function verdicts(root: string): Promise<Record<string, unknown>[]> {
  try {
    return (await readFile(join(root, "verdicts.jsonl"), "utf8")).split("\n").filter(Boolean)
      .map((line): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("草稿審閱按鈕", () => {
  it("接受：只把草稿內文（去掉內部轉介標記）發給顧客，並記錄裁決、停用按鈕", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const interaction = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      await handleDraftVerdictInteraction(interaction as unknown as ButtonInteraction, f.deps);

      expect(f.parent.send).toHaveBeenCalledExactlyOnceWith({ content: customerText, allowedMentions: { parse: [] } });
      expect(await verdicts(root)).toEqual([expect.objectContaining({
        channelId: ticketChannelId, verdict: "accepted-as-is", staffId, draftId
      })]);
      expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ components: draftVerdictButtons(draftId, true) });
      expect(f.thread.send).toHaveBeenCalledExactlyOnceWith("✅ 已發送給顧客。");
      expect(interaction.followUp).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("接受：多段草稿會合併內文，舊版標頭的草稿也能解析", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, oldInstruction) + "需要向客戶確認：\n• 請提供" },
        { id: "2000000000000000011", authorId: botId, content: "截圖。\n\n需要人工客服協助。" }
      ]);
      const interaction = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      await handleDraftVerdictInteraction(interaction as unknown as ButtonInteraction, f.deps);

      expect(f.parent.send).toHaveBeenCalledExactlyOnceWith({ content: "需要向客戶確認：\n• 請提供截圖。", allowedMentions: { parse: [] } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("修改：點修改開 modal，送出後把替換文字發給顧客", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const editButton = buttonInteraction(staffId, draftEditCustomId(draftId));
      await handleDraftVerdictInteraction(editButton as unknown as ButtonInteraction, f.deps);
      expect(editButton.showModal).toHaveBeenCalledExactlyOnceWith(draftEditModal(draftId));
      expect(f.parent.send).not.toHaveBeenCalled();

      const replacement = "修改後的回覆內容。";
      const submit = modalInteraction(staffId, draftEditModalCustomId(draftId), replacement);
      await handleDraftVerdictInteraction(submit as unknown as ModalSubmitInteraction, f.deps);
      expect(f.parent.send).toHaveBeenCalledExactlyOnceWith({ content: replacement, allowedMentions: { parse: [] } });
      expect(await verdicts(root)).toEqual([expect.objectContaining({
        channelId: ticketChannelId, verdict: "accepted-with-edits", staffId, draftId
      })]);
      expect(submit.editReply).toHaveBeenCalledExactlyOnceWith({ components: draftVerdictButtons(draftId, true) });
      expect(f.thread.send).toHaveBeenCalledExactlyOnceWith("✅ 已發送修改後的回覆給顧客。");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("拒絕：不發送給顧客，只記錄並停用按鈕", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const interaction = buttonInteraction(staffId, draftRejectCustomId(draftId));
      await handleDraftVerdictInteraction(interaction as unknown as ButtonInteraction, f.deps);

      expect(f.parent.send).not.toHaveBeenCalled();
      expect(await verdicts(root)).toEqual([expect.objectContaining({
        channelId: ticketChannelId, verdict: "rejected", staffId, draftId
      })]);
      expect(f.thread.send).toHaveBeenCalledExactlyOnceWith("✅ 已拒絕此草稿。");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("非客服人員的按鈕不處理，只回覆提示", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const interaction = buttonInteraction("18446744073709551606", draftAcceptCustomId(draftId), []);
      await handleDraftVerdictInteraction(interaction as unknown as ButtonInteraction, f.deps);

      expect(f.parent.send).not.toHaveBeenCalled();
      expect(await verdicts(root)).toEqual([]);
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "此動作僅供客服人員使用。" }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("找不到草稿時只回覆提示，不發送、不記錄", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(otherDraftId, newInstruction) + draftBody }
      ]);
      const interaction = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      await handleDraftVerdictInteraction(interaction as unknown as ButtonInteraction, f.deps);

      expect(f.parent.send).not.toHaveBeenCalled();
      expect(await verdicts(root)).toEqual([]);
      expect(interaction.followUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "找不到這份草稿。" }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("重複接受只發送一次，第二次收到已審閱提示", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const first = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      const second = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      await Promise.all([
        handleDraftVerdictInteraction(first as unknown as ButtonInteraction, f.deps),
        handleDraftVerdictInteraction(second as unknown as ButtonInteraction, f.deps)
      ]);

      expect(f.parent.send).toHaveBeenCalledOnce();
      expect(await verdicts(root)).toHaveLength(1);
      expect(second.followUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "這份草稿已經審閱過了。" }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("補稿建立的草稿只靠討論串歷史就能解析，不依賴記憶體", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const resolved = await resolveDraftBody(f.thread, draftId, botId);
      expect(resolved).toEqual({ messageId: "2000000000000000010", body: draftBody });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("掛接後收到 interactionCreate 會處理，取消掛接後不再處理", async () => {
    const root = await mkdtemp(join(tmpdir(), "draft-verdict-"));
    try {
      const f = fixture(root, [
        { id: "2000000000000000010", authorId: botId, content: draftHeader(draftId, newInstruction) + draftBody }
      ]);
      const emitter = new EventEmitter();
      const detach = attachDraftVerdictHandler(emitter, f.deps);
      const interaction = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      emitter.emit("interactionCreate", interaction);
      await vi.waitFor(() => expect(f.parent.send).toHaveBeenCalledOnce());
      detach();
      const again = buttonInteraction(staffId, draftAcceptCustomId(draftId));
      emitter.emit("interactionCreate", again);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(f.parent.send).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("stripHandoffMarker", () => {
  it("去掉結尾的內部轉介標記，保留內文", () => {
    expect(stripHandoffMarker("回覆內容。\n\n需要人工客服協助。")).toBe("回覆內容。");
    expect(stripHandoffMarker("回覆內容。\nSTAFF_HANDOFF")).toBe("回覆內容。");
    expect(stripHandoffMarker("需要人工客服協助。不是結尾")).toBe("需要人工客服協助。不是結尾");
    expect(stripHandoffMarker("沒有標記的回覆。")).toBe("沒有標記的回覆。");
  });
});
