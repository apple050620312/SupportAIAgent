import { ButtonStyle, ComponentType, ContainerBuilder, SectionBuilder, TextDisplayBuilder } from "discord.js";
import { describe, expect, it } from "vitest";
import { AI_COMMAND, MESSAGE_TEXT_LIMIT, button, cards, messageText, plainTexts, row, settle, type ComponentJson } from "../lib/discord-ui.js";

function texts(container: ContainerBuilder): string[] {
  const json = container.toJSON() as unknown as ComponentJson;
  return (json.components ?? []).filter(item => item.type === ComponentType.TextDisplay).map(item => String(item.content));
}

describe("Components V2 卡片", () => {
  it("長內文分成多則，每則都在文字上限內，按鈕只在最後一則", () => {
    const result = cards({ header: "標題", body: "很長的一行\n".repeat(1_200), note: "註記", rows: [row(button("x", "按鈕", ButtonStyle.Primary))] });
    expect(result.length).toBeGreaterThan(1);
    for (const container of result) expect(texts(container).join("").length).toBeLessThanOrEqual(4_000);
    const rowsOf = (container: ContainerBuilder) => ((container.toJSON() as unknown as ComponentJson).components ?? []).filter(item => item.type === ComponentType.ActionRow);
    expect(result.slice(0, -1).every(container => rowsOf(container).length === 0)).toBe(true);
    expect(rowsOf(result.at(-1)!)).toHaveLength(1);
    expect(texts(result[0]!)[0]).toBe("標題");
    expect(texts(result.at(-1)!).at(-1)).toBe("-# 註記");
  });

  it("客戶回覆是純文字區塊並依上限切段", () => {
    const parts = plainTexts("字".repeat(MESSAGE_TEXT_LIMIT * 2 + 10));
    expect(parts).toHaveLength(3);
    expect(parts.every(part => part.length === 1 && part[0] instanceof TextDisplayBuilder)).toBe(true);
  });

  it("處理完的訊息：按鈕停用並加上註記", () => {
    const [container] = cards({ header: "❓ AI 需要協助", rows: [row(button("ag:ans:1", "回答", ButtonStyle.Primary))] });
    const settled = settle([container!], { note: "✅ 已回答" });
    const json = settled[0]!;
    const buttons = json.components!.filter(item => item.type === ComponentType.ActionRow).flatMap(item => item.components ?? []);
    expect(buttons.every(item => item.disabled)).toBe(true);
    expect(json.components!.at(-1)).toMatchObject({ type: ComponentType.TextDisplay, content: "-# ✅ 已回答" });
  });

  it("清單訊息只替換被按的那筆按鈕，其他條目不動", () => {
    const container = new ContainerBuilder()
      .addSectionComponents(new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent("A")).setButtonAccessory(button("ag:kn:revoke:a", "撤銷", ButtonStyle.Danger)))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent("B"))
      .addActionRowComponents(row(button("ag:kn:approve:b", "批准", ButtonStyle.Success), button("ag:kn:reject:b", "拒絕", ButtonStyle.Secondary)));
    let placed = false;
    const settled = settle([container], { replace: item => {
      if (!item.custom_id?.endsWith(":b")) return item;
      if (placed) return null;
      placed = true;
      return { ...item, custom_id: "ag:kn:revoke:b", label: "撤銷" };
    } });
    const parts = settled[0]!.components!;
    expect(parts[0]!.accessory).toMatchObject({ custom_id: "ag:kn:revoke:a", label: "撤銷" });
    expect(parts[2]!.components).toEqual([expect.objectContaining({ custom_id: "ag:kn:revoke:b" })]);
  });

  it("從 V2 訊息取回文字（重啟補登逐字稿用）", () => {
    const [container] = cards({ header: "第一行", body: "第二行" });
    expect(messageText({ content: "", components: [container!] })).toBe("第一行\n第二行");
    expect(messageText({ content: "一般訊息", components: [] })).toBe("一般訊息");
  });
});

describe("/ai 斜線指令", () => {
  it("定義有效，繁中名稱清楚（不只一個字）、說明為繁中", () => {
    const json = AI_COMMAND.toJSON();
    expect(json.name).toBe("ai");
    const subs = json.options ?? [];
    expect(subs.map(option => option.name)).toEqual(["stats", "pending", "knowledge", "revoke", "teach", "relay", "return", "status", "diagnose", "force", "orders", "sweep", "search", "ask"]);
    const names = subs.map(option => option.name_localizations?.["zh-TW"] ?? "");
    expect(names).toEqual(["客服指標", "待批准知識", "查看知識", "撤銷知識", "教ai新規則", "請ai轉達", "交還給ai",
      "系統狀態", "客服單診斷", "強制動作", "訂單審核", "立即巡查", "搜尋知識庫", "詢問ai"]);
    expect(names.every(name => [...name].length > 1)).toBe(true);
    expect(subs.every(option => /[一-鿿]/u.test(option.description))).toBe(true);
  });
});

describe("/ai 指令處理", () => {
  async function run(sub: string, options: { user?: string; channelId?: string; ticket?: boolean } = {}) {
    const { AgentStore } = await import("@support-ai-agent/store");
    const { DiscordAgentAdapter } = await import("../lib/discord-agent.js");
    const store = new AgentStore(":memory:");
    if (options.ticket) store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", mode: "test", serviceRef: null });
    const config = { guildId: "g1", categoryIds: new Set<string>(), staffRoleIds: new Set<string>(), managementChannelId: "m", adminRoleId: "r",
      ownerUserId: "owner", ticketBotId: "bot", mode: "test" as const, liveCategoryIds: new Set<string>(), whmcsServicePage: null };
    const client = { guilds: { cache: new Map() } };
    const adapter = new DiscordAgentAdapter(client as never, config, store, () => undefined);
    const returned: string[] = [];
    adapter.setAdminTools({ status: () => Promise.resolve("一切正常"), searchKnowledge: () => Promise.resolve(""), askAi: () => Promise.resolve(""),
      sweep: () => Promise.resolve("") });
    adapter.bind({ returnToAi: (channelId: string) => { returned.push(channelId); return Promise.resolve(true); } } as never);
    const replies: { components: ContainerBuilder[]; flags: number }[] = [];
    const interaction = {
      isChatInputCommand: () => true, commandName: "ai", guildId: "g1", channelId: options.channelId ?? "x", user: { id: options.user ?? "owner" },
      options: { getSubcommand: () => sub, getInteger: () => null, getString: () => null },
      reply: (payload: { components: ContainerBuilder[]; flags: number }) => { replies.push(payload); return Promise.resolve(); },
      deferReply: () => Promise.resolve(),
      // 延遲回覆後的編輯必須帶 Components V2 旗標，否則 Discord 只接受按鈕列（2026-12-16 正式環境錯誤）。
      editReply: (payload: { components: ContainerBuilder[]; flags: number }) => { replies.push(payload); return Promise.resolve(); }
    };
    await adapter.onInteraction(interaction as never);
    return { replies, returned, text: replies.flatMap(reply => reply.components.flatMap(texts)).join("\n") };
  }

  it("客服查指標，回覆只有自己看得到", async () => {
    const result = await run("stats");
    expect(result.text).toContain("最近 7 天");
    expect(result.replies[0]!.flags & 64).toBe(64);
  });

  it("在客服單頻道交還 AI", async () => {
    const result = await run("return", { channelId: "c1", ticket: true });
    expect(result.returned).toEqual(["c1"]);
    expect(result.text).toContain("已交還 AI");
  });

  it("延遲回覆的調試指令用 Components V2 編輯", async () => {
    const result = await run("status");
    expect(result.text).toContain("一切正常");
    expect(result.replies[0]!.flags & 32768).toBe(32768);
  });

  it("非客服不能使用", async () => {
    const result = await run("stats", { user: "stranger" });
    expect(result.text).toContain("只限客服人員");
  });
});

describe("建議追問按鈕", () => {
  async function setup(options: { clicker?: string; stale?: boolean } = {}) {
    const { ChannelType } = await import("discord.js");
    const { AgentStore } = await import("@support-ai-agent/store");
    const { DiscordAgentAdapter, suggestionRow } = await import("../lib/discord-agent.js");
    const store = new AgentStore(":memory:");
    store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", mode: "live", serviceRef: null });
    store.appendMessage({ id: "ai-1", channelId: "c1", role: "agent", authorId: null, content: "需要改用 Java 21。", delivered: true });
    if (options.stale) store.appendMessage({ id: "m-2", channelId: "c1", role: "customer", authorId: "cust", content: "我改好了", delivered: true });
    const posted: { content: string }[] = [];
    const channel = { type: ChannelType.GuildText, send: (payload: { content: string }) => { posted.push(payload); return Promise.resolve({ id: "q-1", createdTimestamp: 1 }); },
      messages: { edit: () => Promise.resolve() } };
    const client = { guilds: { cache: new Map() }, channels: { fetch: () => Promise.resolve(channel) } };
    const config = { guildId: "g1", categoryIds: new Set<string>(), staffRoleIds: new Set<string>(), managementChannelId: "m", adminRoleId: "r",
      ownerUserId: "owner", ticketBotId: "bot", mode: "live" as const, liveCategoryIds: new Set<string>(), whmcsServicePage: null };
    const adapter = new DiscordAgentAdapter(client as never, config, store, () => undefined);
    const received: { messageId: string; content: string; authorId: string }[] = [];
    adapter.bind({ customerMessage: (message: { messageId: string; content: string; authorId: string }) => { received.push(message); return true; } } as never);
    const updates: unknown[] = [];
    const ephemerals: string[] = [];
    const row = suggestionRow(["怎麼切換 Java 版本？", "改完要重開嗎？"]).toJSON();
    const interaction = {
      isChatInputCommand: () => false, isButton: () => true, isModalSubmit: () => false, inGuild: () => true,
      customId: "ag:sq:0", channelId: "c1", user: { id: options.clicker ?? "cust", bot: false },
      component: { label: "怎麼切換 Java 版本？" }, message: { id: "ai-1" }, replied: false, deferred: false,
      update: (payload: unknown) => { updates.push(payload); return Promise.resolve(); },
      reply: (payload: { components: ContainerBuilder[] }) => { ephemerals.push(payload.components.flatMap(texts).join("\n")); return Promise.resolve(); },
      followUp: (payload: { components: ContainerBuilder[] }) => { ephemerals.push(payload.components.flatMap(texts).join("\n")); return Promise.resolve(); }
    };
    await adapter.onInteraction(interaction as never);
    return { store, posted, received, updates, ephemerals, row };
  }

  it("按鈕文字就是問題，最多 3 個", async () => {
    const { suggestionRow } = await import("../lib/discord-agent.js");
    const json = suggestionRow(["一", "二", "三", "四"]).toJSON();
    expect(json.components.map(component => "label" in component ? component.label : "")).toEqual(["一", "二", "三"]);
  });

  it("客戶按下後：收掉按鈕、把問題貼到客服單並交給 AI", async () => {
    const result = await setup();
    expect(result.updates).toEqual([{ components: [] }]);
    expect(result.posted[0]!.content).toBe("💬 <@cust>：怎麼切換 Java 版本？");
    expect(result.received).toMatchObject([{ messageId: "q-1", content: "怎麼切換 Java 版本？", authorId: "cust" }]);
    expect(result.store.eventsFor("c1").some(event => event.type === "suggestion_used")).toBe(true);
  });

  it("不是這張單的客戶不能按", async () => {
    const result = await setup({ clicker: "someone" });
    expect(result.received).toEqual([]);
    expect(result.ephemerals.join()).toContain("只有開這張客服單的客戶");
  });

  it("之後已有新訊息時視為過期", async () => {
    const result = await setup({ stale: true });
    expect(result.received).toEqual([]);
    expect(result.updates).toEqual([{ components: [] }]);
    expect(result.ephemerals.join()).toContain("已經過期");
  });
});
