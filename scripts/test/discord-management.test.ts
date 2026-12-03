import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ButtonStyle, ChannelType, Client, ComponentType, Events, GatewayIntentBits, IntentsBitField, MessageFlags, MessageType, Partials, TextInputStyle,
  type APIContainerComponent, type ClientEvents, type Interaction, type Message, type TextChannel
} from "discord.js";
import { afterEach, expect, it, vi } from "vitest";
import { FileTeachingCorpus } from "../../apps/support-core/dist/src/adapters/file-teaching-corpus.js";
import { FileWorkflowJournal } from "../../apps/support-core/dist/src/adapters/teaching-files.js";
import { ManagementPolicy } from "../../apps/support-core/dist/src/domain/teaching-policy.js";
import { AdminRelayService, type RelayRecord } from "../../apps/support-core/dist/src/services/relay-service.js";
import { TeachingService, type ProposalRecord } from "../../apps/support-core/dist/src/services/teaching-service.js";
import { DiscordManagementAdapter, type ProposeTeachingEdit } from "../lib/discord-management.js";
import { loadManagementDiscordConfig } from "../lib/discord-management-setup.js";
import * as managementSetup from "../lib/discord-management-setup.js";
import {
  ADMIN_ANSWER_INPUT_ID, adminAnswerModal, escalationPayload, proposalPayload, relayDraftPayload, type ManagementPayload
} from "../lib/discord-management-payloads.js";
import { startDiscordManagement } from "../run-discord-management.js";
import * as observerRuntime from "../lib/ticket-observer-runtime.js";
import { TicketSupportSetupError } from "../lib/ticket-support-setup.js";

let sequence = 0n;
const snowflake = () => String((BigInt(Date.now()) << 22n) | ++sequence);
const at = "2026-11-25T00:00:00.000Z";

function deployment() {
  return {
    TEACHING_DISCORD_GUILD_ID: snowflake(), TEACHING_DISCORD_CHANNEL_ID: snowflake(), TEACHING_OWNER_USER_ID: snowflake(),
    TEACHING_DISCORD_ADMIN_ROLE_ID: snowflake(), TEACHING_DISCORD_STAFF_USER_IDS: snowflake(), TEACHING_DISCORD_BOT_TOKEN: randomUUID()
  };
}

function launcherDeployment() {
  return { ...deployment(), AGENT_LIVE_MODEL: "1", MODEL_PROVIDER: "openai", EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: randomUUID() };
}

afterEach(() => { vi.restoreAllMocks(); });

it("rejects missing and invalid management configuration before gateway login", async () => {
  const login = vi.spyOn(Client.prototype, "login").mockRejectedValue(new Error("Unexpected gateway login"));
  const env = launcherDeployment();
  await expect(startDiscordManagement({})).rejects.toThrow("TEACHING_DISCORD_GUILD_ID");
  await expect(startDiscordManagement({ ...env, TEACHING_DISCORD_STAFF_ROLE_IDS: "invalid" })).rejects.toThrow("TEACHING_DISCORD_STAFF_ROLE_IDS");
  await expect(startDiscordManagement({ ...env, TEACHING_DISCORD_BOT_TOKEN: " " })).rejects.toThrow("TEACHING_DISCORD_BOT_TOKEN");
  await expect(startDiscordManagement({ ...env, OPENAI_API_KEY: " " })).rejects.toThrow("OPENAI_API_KEY");
  await expect(startDiscordManagement({ ...env, EMBEDDING_PROVIDER: "sub2api" })).rejects.toThrow("Discord 管理 bot 的模型、嵌入向量或知識庫設定無效");
  await expect(startDiscordManagement({ ...env, AGENT_LIVE_MODEL: undefined })).rejects.toThrow("Discord 管理 bot 的模型、嵌入向量或知識庫設定無效");
  expect(login).not.toHaveBeenCalled();
});

it("attaches management handlers before login and logs only fixed failure messages", async () => {
  let eventsAtLogin: (string | symbol)[] = [];
  const login = vi.spyOn(Client.prototype, "login").mockImplementation(function (this: Client) {
    eventsAtLogin = this.eventNames();
    return Promise.resolve("mock login");
  });
  const logger = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const error = new Error("Internal error details");
  vi.spyOn(DiscordManagementAdapter.prototype, "handleMessage").mockRejectedValue(error);
  const env = launcherDeployment();
  const close = await startDiscordManagement(env);
  const client = login.mock.contexts[0] as Client;
  try {
    expect(login).toHaveBeenCalledWith(env.TEACHING_DISCORD_BOT_TOKEN);
    expect(new IntentsBitField(client.options.intents).bitfield).toBe(
      GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent
    );
    expect(eventsAtLogin).toEqual(expect.arrayContaining([Events.MessageCreate, Events.InteractionCreate, Events.Error, Events.ShardError]));
    client.emit(Events.Error, error);
    client.emit(Events.ShardError, error, 0);
    client.emit(Events.MessageCreate, {} as ClientEvents[Events.MessageCreate][0]);
    await vi.waitFor(() => expect(logger.mock.calls).toEqual([
      ["Discord 管理 bot 的 Gateway 發生錯誤"], ["Discord 管理 bot 的 Gateway 發生錯誤"], ["Discord 管理 bot 無法處理事件"]
    ]));
  } finally {
    await close();
  }
  expect(client.listenerCount(Events.MessageCreate)).toBe(0);
  expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
});

it("detaches and destroys the client after a rejected login", async () => {
  const login = vi.spyOn(Client.prototype, "login").mockRejectedValue(new Error("Internal Discord error details"));
  const destroy = vi.spyOn(Client.prototype, "destroy");
  await expect(startDiscordManagement(launcherDeployment())).rejects.toThrow(/^Discord 管理 bot 的 Gateway 啟動失敗$/u);
  expect(destroy).toHaveBeenCalledOnce();
  const client = login.mock.contexts[0] as Client;
  expect(client.listenerCount(Events.MessageCreate)).toBe(0);
  expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
});

function observerDeployment() {
  return {
    ...launcherDeployment(), TICKET_OBSERVER_ENABLED: "true", TEST_TICKET_GUILD_ID: snowflake(),
    SHADOW_AUTO_ADMIT: "false", SHADOW_AUTO_ADMIT_CATEGORY_IDS: [snowflake(), snowflake(), snowflake()].join(","),
    TICKET_STAFF_ROLE_IDS: snowflake(), TICKET_CONTEXT_KEY: randomUUID(),
    TICKET_SUPPORT_ACK: "I_HAVE_AUTHORIZATION", GETCLIENTID_REVIEW_ACK: "I_HAVE_REVIEWED_IDENTITY_CONTRACT",
    PTERODACTYL_EXTERNAL_ID_ACK: "WHMCS_SERVICE_ID",
    WHMCS_BASE_URL: "https://whmcs.example.invalid", WHMCS_API_IDENTIFIER: "mock-whmcs-id", WHMCS_API_SECRET: "mock-whmcs-secret",
    PTERODACTYL_BASE_URL: "https://panel.example.invalid", PTERODACTYL_APPLICATION_API_KEY: "mock-panel-app", PTERODACTYL_CLIENT_API_KEY: "mock-panel-client"
  };
}

function mockGatewayReady(env: ReturnType<typeof observerDeployment>) {
  const channel = { id: env.TEACHING_DISCORD_CHANNEL_ID, guildId: env.TEACHING_DISCORD_GUILD_ID, type: ChannelType.GuildText } as TextChannel;
  const fetchChannel = vi.fn().mockResolvedValue(channel);
  vi.spyOn(Client.prototype, "isReady").mockReturnValue(true);
  const login = vi.spyOn(Client.prototype, "login").mockImplementation(function (this: Client<true>) {
    this.channels.fetch = fetchChannel;
    this.emit(Events.ClientReady, this);
    return Promise.resolve("mock login");
  });
  return { login, fetchChannel };
}

it("attaches both adapters to one login with the combined intents", async () => {
  const env = observerDeployment();
  const { login, fetchChannel } = mockGatewayReady(env);
  const logger = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const closeObserver = vi.fn().mockResolvedValue(undefined);
  const publishRelayDraft = vi.fn().mockResolvedValue(undefined);
  const attachObserver = vi.spyOn(observerRuntime, "attachTicketObserver").mockResolvedValue({ close: closeObserver, publishRelayDraft });
  const prepare = vi.spyOn(managementSetup, "prepareDiscordManagement");
  const escalation = vi.spyOn(DiscordManagementAdapter.prototype, "postEscalation").mockImplementation(() => Promise.reject(new Error("測試轉介")));

  const close = await startDiscordManagement(env);
  const client = login.mock.contexts[0] as Client;
  try {
    expect(login).toHaveBeenCalledExactlyOnceWith(env.TEACHING_DISCORD_BOT_TOKEN);
    expect(new IntentsBitField(client.options.intents).bitfield).toBe(
      GatewayIntentBits.Guilds | GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent | GatewayIntentBits.GuildMembers
    );
    expect(client.options.partials).toContain(Partials.Message);
    expect(client.listenerCount(Events.InteractionCreate)).toBe(1);
    expect(fetchChannel).toHaveBeenCalledExactlyOnceWith(env.TEACHING_DISCORD_CHANNEL_ID, { force: true });
    expect(attachObserver).toHaveBeenCalledExactlyOnceWith(client, expect.objectContaining({
      guildId: env.TEST_TICKET_GUILD_ID, categoryIds: new Set(env.SHADOW_AUTO_ADMIT_CATEGORY_IDS.split(",")),
      autoAdmit: false, channelIds: new Set()
    }), env, expect.any(Function));
    const ticket = { guildId: env.TEST_TICKET_GUILD_ID, channelId: snowflake() };
    await expect(attachObserver.mock.calls[0]![3](ticket, { question: "問題", checks: "唯讀查詢" })).rejects.toThrow("測試轉介");
    expect(escalation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: env.TEACHING_DISCORD_CHANNEL_ID, guildId: env.TEACHING_DISCORD_GUILD_ID
    }), ticket, "問題", "唯讀查詢", undefined);
    const relayId = randomUUID();
    await prepare.mock.calls[0]![2]!(ticket, relayId, "客服草稿");
    expect(publishRelayDraft).toHaveBeenCalledExactlyOnceWith(ticket, relayId, "客服草稿");
    expect(logger).toHaveBeenCalledWith(expect.stringContaining(`管理頻道 ${env.TEACHING_DISCORD_CHANNEL_ID} 可存取`));
  } finally {
    await close();
  }
  expect(closeObserver).toHaveBeenCalledOnce();
  expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
});

it("closes the common gateway if the observer fails to attach", async () => {
  const env = observerDeployment();
  const { login } = mockGatewayReady(env);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const destroy = vi.spyOn(Client.prototype, "destroy");
  const failure = new TicketSupportSetupError("A configured ticket category is unavailable to 超大 GPT");
  vi.spyOn(observerRuntime, "attachTicketObserver").mockRejectedValue(failure);

  await expect(startDiscordManagement(env)).rejects.toBe(failure);
  expect(login).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
  const client = login.mock.contexts[0] as Client;
  expect(client.listenerCount(Events.MessageCreate)).toBe(0);
  expect(client.listenerCount(Events.InteractionCreate)).toBe(0);
});

function sampleProposal() {
  const config = loadManagementDiscordConfig(deployment());
  return {
    status: "pending",
    proposal: {
      id: randomUUID(), version: "a".repeat(64), article: "guide.md", section: "Policy",
      before: "Keep this context.\nWait one minute.\nKeep this too.", after: "Keep this context.\nWait two minutes.\nKeep this too.",
      baseVersion: "b".repeat(64), proposedArticleVersion: "c".repeat(64),
      ownerUserId: config.ownerUserId,
      source: { kind: "standing_policy", messageId: snowflake(), at, text: "教學：Wait two minutes.",
        actor: { guildId: config.guildId, channelId: config.channelId, userId: config.ownerUserId, roleIds: [] } }
    }
  } satisfies ProposalRecord;
}

function v2Container(payload: ManagementPayload): APIContainerComponent {
  expect(payload.flags).toBe(32768);
  for (const key of ["content", "embeds", "poll", "stickers"]) expect(payload).not.toHaveProperty(key);
  const box = payload.components[0];
  if (box?.type !== ComponentType.Container) throw new Error("Expected a Discord Container");
  return box;
}

it("renders the proposal and terminal edit with V2 text, styles, exact IDs and outcome", () => {
  const sample = sampleProposal();
  const links = { article: "https://github.com/example/project/blob/main/guide.md" };
  const pending = proposalPayload(sample, links);
  const box = v2Container(pending);
  expect(box.components.map(row => row.type)).toEqual([
    ComponentType.TextDisplay, ComponentType.TextDisplay, ComponentType.Separator, ComponentType.TextDisplay,
    ComponentType.Separator, ComponentType.TextDisplay, ComponentType.ActionRow
  ]);
  const texts = box.components.flatMap(component => component.type === ComponentType.TextDisplay ? [component.content] : []);
  expect(texts[0]).toMatch(/^## KB 修改提案/u);
  expect(texts[0]).toContain(links.article);
  expect(texts[1]).toContain(sample.proposal.source.text);
  expect(texts[2]).toContain("\x60\x60\x60diff\n@@ -2,1 +2,1 @@\n-Wait one minute.\n+Wait two minutes.\n\x60\x60\x60");
  expect(texts[3]).toMatch(/^-# .*只有擁有者可以批准/u);
  const row = box.components.find(component => component.type === ComponentType.ActionRow)!;
  expect(row.components).toMatchObject([
    { style: ButtonStyle.Success, label: "批准", custom_id: `kb:ap:${sample.proposal.id}`, disabled: false },
    { style: ButtonStyle.Danger, label: "拒絕", custom_id: `kb:de:${sample.proposal.id}`, disabled: false },
    { style: ButtonStyle.Link, url: links.article }
  ]);
  for (const button of row.components.slice(0, 2)) {
    expect(button).toHaveProperty("custom_id", expect.stringMatching(/^.{1,100}$/u));
  }
  const decision = { ownerUserId: sample.proposal.ownerUserId, at };
  const applied = v2Container(proposalPayload({ ...sample, status: "applied", decision }, links));
  const declined = v2Container(proposalPayload({ ...sample, status: "declined", decision }, links));
  expect(new Set([applied.accent_color, declined.accent_color, box.accent_color]).size).toBe(3);
  expect(applied.components.at(-2)).toHaveProperty("content", expect.stringContaining("已批准"));
  expect(declined.components.at(-2)).toHaveProperty("content", expect.stringContaining("已拒絕"));
  for (const terminal of [applied, declined]) {
    expect(terminal.components.at(-1)).toMatchObject({ components: [{ disabled: true }, { disabled: true }, { style: ButtonStyle.Link }] });
  }
});

it("truncates to the changed hunk within 4000 characters and links to the full diff", () => {
  const seed = sampleProposal();
  const record = { ...seed, proposal: { ...seed.proposal,
    before: `same opening\nold ${"舊值".repeat(2200)}\nsame ending`,
    after: `same opening\nnew ${"新值".repeat(2200)}\nsame ending`,
    source: { ...seed.proposal.source, text: `教學：${"條件".repeat(1000)}` }
  } };
  const diff = "https://github.com/example/project/pull/1/files";
  const payload = proposalPayload(record, { diff });
  const box = v2Container(payload);
  const text = box.components.flatMap(component => component.type === ComponentType.TextDisplay ? [component.content] : []).join("");
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text).toContain("完整差異");
  expect(text).toContain(diff);
  expect(text).toContain("-old");
  expect(text).toContain("+new");
  expect(text).not.toContain("same opening");
  expect(text).not.toContain("same ending");
  expect(payload.components[1]?.type).toBe(ComponentType.File);
  expect(payload.files?.[0]?.attachment.toString()).toContain(record.proposal.source.text);
  expect(payload.files?.[0]?.attachment.toString()).toContain(record.proposal.after.split("\n")[1]);
});

it("builds the escalation Section, role mention, Label modal and staff draft within V2 limits", () => {
  const record = { id: randomUUID(), ticket: { guildId: snowflake(), channelId: snowflake() }, openedAt: at, question: "Which plan supports this?" };
  const adminRoleId = snowflake();
  const payload = escalationPayload(record, adminRoleId);
  const box = v2Container(payload);
  const section = box.components[0];
  if (section?.type !== ComponentType.Section) throw new Error("Expected a Discord Section");
  expect(section.components[0]?.content).toContain(`<@&${adminRoleId}>`);
  expect(section.components[0]?.content).toContain(`https://discord.com/channels/${record.ticket.guildId}/${record.ticket.channelId}`);
  expect(section.accessory).toMatchObject({ style: ButtonStyle.Primary, label: "回答" });
  expect(payload.allowedMentions).toEqual({ parse: [], roles: [adminRoleId] });
  const modal = adminAnswerModal(record.id);
  expect(modal.custom_id.length).toBeLessThanOrEqual(100);
  expect(modal.components).toMatchObject([{ type: ComponentType.Label, component: {
    type: ComponentType.TextInput, custom_id: ADMIN_ANSWER_INPUT_ID, style: TextInputStyle.Paragraph, max_length: 4000
  } }]);
  const draft = v2Container(relayDraftPayload({ ...record, draft: { text: "The standard plan supports it.", at } }));
  expect(draft.components[0]).toHaveProperty("content", expect.stringContaining("The standard plan supports it."));
  expect(draft.components[1]).toHaveProperty("content", expect.stringContaining("供工作人員審閱"));
});

it("只在設定的客服伺服器接受轉介，並在並行請求與重啟後沿用同張客服單的待處理轉介", async () => {
  const root = await mkdtemp(join(tmpdir(), "shadow-relay-"));
  try {
    const config = loadManagementDiscordConfig(deployment());
    const policy = new ManagementPolicy(config);
    const guildId = snowflake();
    const ticket = { guildId, channelId: snowflake() };
    const journal = () => new FileWorkflowJournal<RelayRecord>(root, "relay");
    const teaching = new TeachingService(policy, new FileWorkflowJournal<ProposalRecord>(root, "teaching"), new FileTeachingCorpus(root, join(root, "index")));
    const adapter = () => new DiscordManagementAdapter(policy, config.adminRoleId, teaching,
      new AdminRelayService(policy, journal(), vi.fn(), undefined, guildId), vi.fn());
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const messageId = snowflake();
    const send = vi.fn<(payload: ManagementPayload) => Promise<{ id: string }>>().mockResolvedValue({ id: messageId });
    const channel = { id: config.channelId, guildId: config.guildId, send } as unknown as TextChannel;
    const running = adapter();
    await expect(running.postEscalation(channel, { ...ticket, guildId: snowflake() }, "備份會保留多久？", "已查詢知識庫"))
      .rejects.toMatchObject({ code: "forbidden" });
    const [opened, duplicate] = await Promise.all([
      running.postEscalation(channel, ticket, "備份會保留多久？", "已查詢知識庫"),
      running.postEscalation(channel, ticket, "備份會保留多久？", "已查詢知識庫")
    ]);
    expect(opened).toEqual(duplicate);
    await expect(adapter().postEscalation(channel, ticket, "另一個問題", "已查詢知識庫")).resolves.toEqual(opened);
    expect(opened).toMatchObject({ ticket, messageId, shadow: { checks: "已查詢知識庫" } });
    expect(send).toHaveBeenCalledOnce();
    const sent = v2Container(send.mock.calls[0]![0]).components[0];
    if (sent?.type !== ComponentType.Section) throw new Error("預期收到 Discord Section");
    expect(sent.components[0]?.content).toContain("已查詢知識庫");
    expect(sent.components[1]?.content).toBe("備份會保留多久？");
    expect(sent.components[2]?.content).toContain(opened.id);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ event: "shadow_relay", channelId: ticket.channelId, outcome: "opened", relayId: opened.id }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { label: "通用答覆經擁有者批准才發布", decision: "ap" },
  { label: "擁有者拒絕通用答覆時不發布", decision: "de" },
  { label: "個案答覆只用於客服草稿", decision: null }
])("$label", async ({ decision }) => {
  const root = await mkdtemp(join(tmpdir(), "shadow-relay-teaching-"));
  try {
    const seed = "# 備份\n\n> Review: approved\n\n## 保留期限\n\n請向客服確認。\n";
    await writeFile(join(root, "backup.md"), seed);
    const env = deployment();
    const config = loadManagementDiscordConfig(env);
    const { guildId, channelId, ownerUserId } = config;
    const actorId = env.TEACHING_DISCORD_STAFF_USER_IDS;
    const policy = new ManagementPolicy(config);
    const teachingLog = new FileWorkflowJournal<ProposalRecord>(root, "teaching");
    const relayLog = new FileWorkflowJournal<RelayRecord>(root, "relay");
    const embed = vi.fn((texts: readonly string[]) => Promise.resolve(texts.map(() => [1, 1])));
    const corpus = new FileTeachingCorpus(root, join(root, "index"), { model: "測試模型", embed });
    const teaching = new TeachingService(policy, teachingLog, corpus);
    const ticket = { guildId: snowflake(), channelId: snowflake() };
    const question = "我的備份會保留多久？";
    const answer = decision ? "所有方案的備份都保留七天。" : "這筆備份已延長到下週二。";
    const draft = decision ? "您的方案提供七天的備份保留期。" : "您的這筆備份將保留到下週二。";
    const reusablePolicy = "各方案的備份保留期限為七天。";
    const judgeReusability = vi.fn().mockResolvedValue(decision ? reusablePolicy : null);
    const publishDraft = vi.fn().mockResolvedValue(undefined);
    const polish = vi.fn().mockResolvedValue(draft);
    const suggest = vi.fn<ProposeTeachingEdit>((_text, [section]) => Promise.resolve(section ? { ...section, replacement: reusablePolicy } : null));
    const adapter = new DiscordManagementAdapter(policy, config.adminRoleId, teaching,
      new AdminRelayService(policy, relayLog, polish, undefined, ticket.guildId), suggest, undefined, { judgeReusability, publishDraft });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const botId = snowflake();
    const sent = [{ id: snowflake(), author: { id: botId }, attachments: new Map() },
      { id: snowflake(), author: { id: botId }, attachments: new Map() }];
    const send = vi.fn<(payload: ManagementPayload) => Promise<(typeof sent)[number]>>()
      .mockResolvedValueOnce(sent[0]!).mockResolvedValueOnce(sent[1]!);
    const channel = { id: channelId, guildId, type: ChannelType.GuildText, send };
    const interact = (userId: string, customId: string, from: (typeof sent)[number], modal = false) => ({
      guildId, channelId, customId, user: { id: userId }, member: { roles: [] }, client: { user: { id: botId } },
      message: { ...from, channel }, inGuild: () => true, isButton: () => !modal, isModalSubmit: () => modal, isFromMessage: () => true,
      deferUpdate: vi.fn(), reply: vi.fn(), editReply: vi.fn(), followUp: vi.fn(), showModal: vi.fn(),
      fields: { getTextInputValue: () => answer }
    });
    const relay = await adapter.postEscalation(channel as unknown as TextChannel, ticket, question, "已查詢知識庫");
    const submit = () => interact(actorId, `kb:an:${relay.id}`, sent[0]!, true);
    const first = submit();
    await Promise.all([first, submit()].map(input => adapter.handleInteraction(input as unknown as Interaction)));
    expect(first.followUp).toHaveBeenCalledOnce();
    expect(polish).toHaveBeenCalledExactlyOnceWith({ question, answer });
    expect(judgeReusability).toHaveBeenCalledExactlyOnceWith({ question, answer });
    expect(publishDraft).toHaveBeenCalledExactlyOnceWith(ticket, relay.id, draft);
    expect((await relayLog.read()).at(-1)?.shadow).toMatchObject({
      draftPublished: true, standingPolicy: decision ? reusablePolicy : null, outcome: { staffUserId: actorId }
    });
    for (const outcome of ["opened", "answered", "drafted"]) {
      expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "shadow_relay", channelId: ticket.channelId, outcome, relayId: relay.id }));
    }
    expect(embed).not.toHaveBeenCalled();
    expect((await corpus.articles(undefined))[0]?.content).toBe(seed);

    const pending = (await teachingLog.read()).at(-1);
    if (!decision) {
      expect(pending).toBeUndefined();
      expect(suggest).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      return;
    }
    expect(suggest).toHaveBeenCalledOnce();
    expect(suggest.mock.calls[0]![0]).toBe(`教學：${reusablePolicy}`);
    expect(send).toHaveBeenCalledTimes(2);
    expect(pending?.status).toBe("pending");
    expect(pending?.proposal.source.relay).toEqual({ id: relay.id, ticketChannelId: ticket.channelId });
    expect(pending?.binding?.messageId).toBe(sent[1]!.id);
    const proposalId = pending!.proposal.id;
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "shadow_relay", channelId: ticket.channelId,
      outcome: "proposed", relayId: relay.id, proposalId }));

    const staffClick = interact(actorId, `kb:ap:${proposalId}`, sent[1]!);
    await adapter.handleInteraction(staffClick as unknown as Interaction);
    expect(staffClick.reply).toHaveBeenCalledOnce();
    expect((await teachingLog.read()).at(-1)?.status).toBe("pending");
    expect(embed).not.toHaveBeenCalled();

    const ownerClick = interact(ownerUserId, `kb:${decision}:${proposalId}`, sent[1]!);
    await adapter.handleInteraction(ownerClick as unknown as Interaction);
    const decided = (await teachingLog.read()).at(-1);
    const learned = JSON.stringify({ event: "shadow_relay", channelId: ticket.channelId, outcome: "learned", relayId: relay.id, proposalId });
    if (decision === "ap") {
      expect(decided?.status).toBe("applied");
      expect(decided?.publication).toBeDefined();
      expect(embed).toHaveBeenCalled();
      expect((await corpus.articles(decided?.publication))[0]?.content).toContain(reusablePolicy);
      expect(log).toHaveBeenCalledWith(learned);
    } else {
      expect(decided?.status).toBe("declined");
      expect(decided?.publication).toBeUndefined();
      expect(embed).not.toHaveBeenCalled();
      expect((await corpus.articles(undefined))[0]?.content).toBe(seed);
      expect(log).not.toHaveBeenCalledWith(learned);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("handles trusted messages, the owner's bound decision and an admin modal without Discord", async () => {
  const root = await mkdtemp(join(tmpdir(), "discord-management-"));
  try {
    await writeFile(join(root, "guide.md"), "# Guide\n\n> Review: approved\n\n## Policy\n\nWait one minute.\n");
    const env = deployment();
    const config = loadManagementDiscordConfig(env);
    const staff = env.TEACHING_DISCORD_STAFF_USER_IDS;
    const { guildId, channelId, ownerUserId } = config;
    const policy = new ManagementPolicy(config);
    const teachingLog = new FileWorkflowJournal<ProposalRecord>(root, "teaching");
    const relayLog = () => new FileWorkflowJournal<RelayRecord>(root, "relay");
    const teaching = new TeachingService(policy, teachingLog, new FileTeachingCorpus(root, join(root, "index"),
      { model: "mock", embed: texts => Promise.resolve(texts.map(() => [1, 1])) }));
    const polish = vi.fn(() => Promise.resolve("Please wait two minutes."));
    const relay = new AdminRelayService(policy, relayLog(), polish);
    const suggest = vi.fn<ProposeTeachingEdit>((_text, sections) =>
      Promise.resolve({ ...sections.find(section => section.section === "Policy")!, replacement: "Wait two minutes." }));
    const adapter = new DiscordManagementAdapter(policy, config.adminRoleId, teaching, relay, suggest);
    const botId = snowflake();
    const sent: { id: string; attachments: { size: number }; author: { id: string }; edit: ReturnType<typeof vi.fn> }[] = [];
    const send = vi.fn((payload: ManagementPayload) => {
      v2Container(payload);
      const message = { id: snowflake(), attachments: { size: 0 }, author: { id: botId }, edit: vi.fn() };
      sent.push(message);
      return Promise.resolve(message);
    });
    const channel = { id: channelId, guildId, type: ChannelType.GuildText, send };
    const message = (content: string, overrides = {}) => ({
      id: snowflake(), guildId, channelId, channel, author: { id: staff, bot: false }, inGuild: () => true,
      type: MessageType.Default, createdAt: new Date(at), reference: null, attachments: new Map(), messageSnapshots: new Map(),
      content, ...overrides
    }) as unknown as Message;
    await adapter.handleMessage(message("教學：Wait two minutes.", { reference: { messageId: snowflake() } }));
    await adapter.handleMessage(message("教學：Wait two minutes.", { channelId: snowflake() }));
    expect(suggest).not.toHaveBeenCalled();
    await adapter.handleMessage(message("教學：Wait two minutes."));
    const first = (await teachingLog.read())[0]!;
    const posted = sent[0]!;
    expect(posted.edit).toHaveBeenCalledOnce();
    expect((await teachingLog.read()).at(-1)?.binding?.messageId).toBe(posted.id);

    const interact = (userId: string, customId: string, from: unknown, modal = false) => ({
      guildId, channelId, customId, user: { id: userId }, member: { roles: [] }, client: { user: { id: botId } },
      message: from, inGuild: () => true, isButton: () => !modal, isModalSubmit: () => modal, isFromMessage: () => true,
      deferUpdate: vi.fn(), reply: vi.fn(), editReply: vi.fn(), followUp: vi.fn(), showModal: vi.fn(),
      fields: { getTextInputValue: vi.fn(() => "Wait two minutes.") }
    });
    const clickId = `kb:ap:${first.proposal.id}`;
    const wrongUser = interact(staff, clickId, posted);
    await adapter.handleInteraction(wrongUser as unknown as Interaction);
    expect(wrongUser.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] }));
    expect((await teachingLog.read()).at(-1)?.status).toBe("pending");
    const owner = interact(ownerUserId, clickId, posted);
    await adapter.handleInteraction(owner as unknown as Interaction);
    expect(owner.deferUpdate).toHaveBeenCalledOnce();
    expect(owner.editReply).toHaveBeenCalledWith(expect.objectContaining({ flags: 32768 }));
    expect(owner.followUp).toHaveBeenCalledOnce();
    expect((await teachingLog.read()).at(-1)?.status).toBe("applied");

    const ticket = { guildId, channelId: snowflake() };
    const question = "How long should the customer wait?";
    const escalation = await adapter.postEscalation(channel as unknown as TextChannel, ticket, question);
    const questionMessage = sent[1]!;
    const openModal = interact(staff, `kb:answer:${escalation.id}`, questionMessage);
    await adapter.handleInteraction(openModal as unknown as Interaction);
    expect(openModal.showModal).toHaveBeenCalledWith(adminAnswerModal(escalation.id));
    const submit = interact(staff, `kb:an:${escalation.id}`, questionMessage, true);
    await adapter.handleInteraction(submit as unknown as Interaction);
    expect(submit.followUp).toHaveBeenCalledWith(expect.objectContaining({ flags: 32768 }));
    expect(polish).toHaveBeenCalledWith({ question, answer: "Wait two minutes." });
    const restarted = new AdminRelayService(policy, relayLog(), polish);
    const staffActor = { guildId, channelId, userId: staff, roleIds: [] };
    const result = await restarted.recordOutcome(staffActor, escalation.id, "Resolved after waiting.");
    expect(result).toMatchObject({
      ticket, question, messageId: questionMessage.id, answer: { text: "Wait two minutes.", staffUserId: staff },
      draft: { text: "Please wait two minutes." }, outcome: { text: "Resolved after waiting.", staffUserId: staff }
    });
    expect((await relayLog().read()).at(-1)).toEqual(result);
    expect(sent).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
