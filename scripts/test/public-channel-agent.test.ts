import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { ChannelType } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/markdown-knowledge-provider.js";
import { FileWorkflowJournal } from "../../apps/support-core/dist/src/adapters/teaching-files.js";
import { ManagementPolicy } from "../../apps/support-core/dist/src/domain/teaching-policy.js";
import { AdminRelayService, type RelayRecord } from "../../apps/support-core/dist/src/services/relay-service.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import {
  createPublicChannelAgent, isHostingQuestion, PUBLIC_CASUAL_COOLDOWN_MS, PUBLIC_CHANNEL_ADDENDUM,
  stripPublicMentions, truncatePublicReply, type PublicChannelMessage
} from "../lib/public-channel-agent.js";
import { escalationPayload } from "../lib/discord-management-payloads.js";
import { OBSERVER_BOT_ID, prepareTicketObserver } from "../lib/ticket-support-setup.js";
import { mockCall, mockText } from "../lib/vercel-agent-demo.js";

const guildId = "100000000000000001";
const categoryId = "100000000000000002";
const generalId = "100000000000000011";
const supportId = "100000000000000012";
const customerChatId = "100000000000000013";
const customerId = "100000000000000005";
const staffId = "100000000000000006";
const staffRoleId = "100000000000000007";
const guestId = "100000000000000008";
const managementGuildId = "100000000000000021";
const managementChannelId = "100000000000000022";
const ownerId = "100000000000000023";
const uuid = "00000000-0000-4000-8000-000000000001";
const question = "請問伺服器狀態要怎麼看？";
const documentation = "伺服器狀態可以在面板查看，面板會顯示伺服器目前的狀態，例如運作中或離線。";
const answer = `伺服器狀態可以在面板查看，面板會顯示目前的狀態。 [P1]`;

const environment = {
  TEST_TICKET_GUILD_ID: guildId, SHADOW_AUTO_ADMIT_CATEGORY_IDS: categoryId, TICKET_STAFF_ROLE_IDS: staffRoleId,
  TICKET_SUPPORT_ACK: "I_HAVE_AUTHORIZATION", GETCLIENTID_REVIEW_ACK: "I_HAVE_REVIEWED_IDENTITY_CONTRACT",
  PTERODACTYL_EXTERNAL_ID_ACK: "WHMCS_SERVICE_ID", TICKET_CONTEXT_KEY: "synthetic-offline-public-context-key",
  WHMCS_BASE_URL: "https://whmcs.example.invalid", WHMCS_API_IDENTIFIER: "synthetic-identifier", WHMCS_API_SECRET: "synthetic-secret",
  PTERODACTYL_BASE_URL: "https://panel.example.invalid", PTERODACTYL_APPLICATION_API_KEY: "synthetic-application",
  PTERODACTYL_CLIENT_API_KEY: "synthetic-client"
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

type PublicAgent = ReturnType<typeof createPublicChannelAgent>;
type PublicMessage = Parameters<PublicAgent["receive"]>[0];

function member(id: string, staff = false) {
  return { id, user: { bot: false }, roles: { cache: new Map(staff ? [[staffRoleId, true]] : []) } };
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(typeof input === "string" || input instanceof URL ? input : input.url);
}

function json(body: unknown) { return Promise.resolve(Response.json(body)); }

// 與客服單測試相同的 mock 覆核：引用標籤出現在草稿中即視為有佐證。
const mockVerifier = ({ draft, passages }: { draft: string; passages: { label: string }[] }) => Promise.resolve({
  claimsSupported: true, complete: true,
  references: passages.filter(({ label }) => draft.includes(label)).map(({ label }) => label)
});

async function fixture(options: {
  model?: MockLanguageModelV4; linked?: boolean; random?: () => number; now?: () => number; staffHelping?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "public-channel-agent-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "server-status.md"),
    `# 伺服器狀態\n\n${documentation}\n若伺服器顯示離線，請先嘗試重新啟動伺服器。\n`);
  const providerFetch = vi.fn<typeof fetch>((input, init) => {
    const url = requestUrl(input);
    if (url.origin === environment.WHMCS_BASE_URL) {
      expect(url.pathname).toBe("/includes/api.php");
      expect(init?.method).toBe("POST");
      const body = init?.body as URLSearchParams;
      switch (body.get("action")) {
        case "GetClientID":
          return json(options.linked === false ? { result: "error" } : { result: "success", clientid: 91 });
        case "GetClientsDetails":
          return json({ result: "success", client: { id: 91, status: "Active" } });
        case "GetClientsProducts": {
          const products = [{ id: 41, clientid: 91, status: "Active", servername: "Pterodactyl", name: "Test server" }];
          return json({ result: "success", clientid: 91, startnumber: 0,
            totalresults: products.length, numreturned: products.length, products: { product: products } });
        }
        case "GetInvoices":
          return json({ result: "success", startnumber: 0, totalresults: 1, numreturned: 1,
            invoices: { invoice: [{ id: 51, userid: 91, status: "Unpaid", currencycode: "TWD", date: "2026-11-30" }] } });
        case "GetInvoice":
          return json({ result: "success", invoiceid: 51, userid: 91, status: "Unpaid", total: "19.95" });
      }
    }
    expect(url.origin).toBe(environment.PTERODACTYL_BASE_URL);
    expect(init?.method).toBe("GET");
    if (url.pathname === "/api/application/servers/external/41") {
      return json({ object: "server", attributes: { id: 1, uuid, external_id: 41,
        name: "Test server", suspended: false, status: null, limits: { memory: 512, disk: 1024 } } });
    }
    if (url.pathname === `/api/client/servers/${uuid}/resources`) {
      return json({ object: "stats", attributes: { current_state: "running", is_suspended: false,
        resources: { memory_bytes: 1024, cpu_absolute: 1, disk_bytes: 2048 } } });
    }
    return Promise.reject(new Error("Unexpected mock provider read"));
  });
  const setup = prepareTicketObserver({
    ...environment, PUBLIC_CHANNEL_IDS: `${generalId},${supportId},${customerChatId}`
  }, providerFetch);
  const sent: { channelId: string; content: string; allowedMentions: { parse: [] } }[] = [];
  const makeChannel = (id: string) => ({
    id, guildId, type: ChannelType.GuildText,
    send: vi.fn((options: { content: string; allowedMentions: { parse: [] } }) => {
      sent.push({ channelId: id, content: options.content, allowedMentions: options.allowedMentions });
      return Promise.resolve(undefined);
    }),
    messages: {
      fetch: vi.fn((opts: { limit: number; before?: string; after?: string }) => {
        if (opts.after && options.staffHelping) {
          return Promise.resolve(new Map([["200000000000000001",
            { id: "200000000000000001", author: { id: staffId, bot: false }, content: "我來處理" }]]));
        }
        return Promise.resolve(new Map());
      })
    }
  });
  const channels = new Map([
    [generalId, makeChannel(generalId)], [supportId, makeChannel(supportId)], [customerChatId, makeChannel(customerChatId)]
  ]);
  const members = new Map([[staffId, member(staffId, true)], [customerId, member(customerId)], [guestId, member(guestId)]]);
  const directory = {
    list: vi.fn(() => Promise.resolve(new Map(members))),
    fetch: vi.fn(({ user }: { user: string }) => Promise.resolve(members.get(user) ?? member(user)))
  };
  const escalate = vi.fn().mockResolvedValue(undefined);
  const model = options.model ?? new MockLanguageModelV4({ doGenerate: [mockText("哈哈，對啊")] });
  const agent = createPublicChannelAgent({
    guildId, channelIds: new Set([generalId, supportId, customerChatId]),
    model, verifyDraft: mockVerifier,
    knowledge: new SupportKnowledgeService(new MarkdownKnowledgeProvider(root)),
    support: setup.support, guildMembers: directory, staffRoleIds: setup.staffRoleIds,
    sendMessage: async (channelId, text) => {
      const channel = channels.get(channelId);
      if (!channel) throw new Error(`公開頻道 ${channelId} 未啟用`);
      await channel.send({ content: stripPublicMentions(text), allowedMentions: { parse: [] } });
    },
    escalate: async (source, handoff) => { await escalate(source, handoff); },
    ...(options.random ? { random: options.random } : {}),
    ...(options.now ? { now: options.now } : {})
  });
  let nextMessageId = 300000000000000020n;
  const message = (user: { id: string; bot: boolean }, content: string, channelId: string = generalId): PublicMessage => ({
    id: (nextMessageId++).toString(), guildId, channelId,
    channel: channels.get(channelId) as unknown as PublicChannelMessage["channel"],
    author: user, content, webhookId: null
  });
  return { agent, setup, providerFetch, model, channels, sent, escalate, directory, message };
}

describe("公開頻道代理", () => {
  it("託管問題得到有佐證的回答，且不提及任何人", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "伺服器狀態要怎麼看" }),
      mockText(answer)
    ] });
    const f = await fixture({ model });
    const msg = f.message({ id: customerId, bot: false }, question);
    await expect(f.agent.receive(msg)).resolves.toBe("replied");
    expect(f.sent).toHaveLength(1);
    const [posted] = f.sent;
    expect(posted?.channelId).toBe(generalId);
    expect(posted?.content).toContain("面板");
    expect(posted?.content).toContain("server-status.md");
    expect(posted?.content).not.toMatch(/<@|@everyone|@here/);
    expect(posted?.allowedMentions).toEqual({ parse: [] });
  });

  it("閒聊訊息通常不回（機率閘未過）", async () => {
    const f = await fixture({ random: () => 0.9 });
    const msg = f.message({ id: guestId, bot: false }, "今天天氣真好");
    await expect(f.agent.receive(msg)).resolves.toBe("silent");
    expect(f.sent).toHaveLength(0);
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("閒聊訊息通過機率閘時自然回覆，且同一頻道 30 分鐘內不再回", async () => {
    let now = 1_000_000;
    const model = new MockLanguageModelV4({ doGenerate: [mockText("哈哈，對啊"), mockText("明天見")] });
    const f = await fixture({ model, random: () => 0.01, now: () => now });
    const first = f.message({ id: guestId, bot: false }, "今天天氣真好");
    await expect(f.agent.receive(first)).resolves.toBe("replied");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.content).toBe("哈哈，對啊");
    now += 10 * 60_000;
    const second = f.message({ id: guestId, bot: false }, "真的耶");
    await expect(f.agent.receive(second)).resolves.toBe("silent");
    expect(f.sent).toHaveLength(1);
    now += PUBLIC_CASUAL_COOLDOWN_MS;
    const third = f.message({ id: guestId, bot: false }, "明天見");
    await expect(f.agent.receive(third)).resolves.toBe("replied");
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]?.content).toBe("明天見");
  });

  it("無法回答的託管問題開 relay，公開頻道不貼「我不知道」", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "伺服器為什麼會突然重啟" }),
      mockText("需要向客戶確認：\n伺服器編號\nSTAFF_HANDOFF")
    ] });
    const f = await fixture({ model });
    const msg = f.message({ id: customerId, bot: false }, "請問伺服器為什麼會突然重啟？");
    await expect(f.agent.receive(msg)).resolves.toBe("relayed");
    expect(f.sent).toHaveLength(0);
    expect(f.escalate).toHaveBeenCalledTimes(1);
    const [source, handoff] = f.escalate.mock.calls[0] as [{ guildId: string; channelId: string; messageId: string }, { question: string }];
    expect(source).toEqual({ guildId, channelId: generalId, messageId: msg.id });
    expect(handoff.question).toContain(`https://discord.com/channels/${guildId}/${generalId}/${msg.id}`);
    expect(handoff.question).toContain("突然重啟");
  });

  it("引用守門未過（引用不存在的段落）時轉 relay，不公開回覆", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "伺服器狀態要怎麼看" }),
      mockText("答案在這裡。 [P9]")
    ] });
    const f = await fixture({ model });
    const msg = f.message({ id: customerId, bot: false }, question);
    await expect(f.agent.receive(msg)).resolves.toBe("relayed");
    expect(f.sent).toHaveLength(0);
    expect(f.escalate).toHaveBeenCalledTimes(1);
  });

  it("不回自己的訊息、其他機器人與客服人員的訊息", async () => {
    const f = await fixture({});
    const botMsg = f.message({ id: OBSERVER_BOT_ID, bot: true }, question);
    await expect(f.agent.receive(botMsg)).resolves.toBe("ignored");
    const staffMsg = f.message({ id: staffId, bot: false }, question);
    await expect(f.agent.receive(staffMsg)).resolves.toBe("ignored");
    expect(f.sent).toHaveLength(0);
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("客服已在頻道內回覆時不再重複回答", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "伺服器狀態要怎麼看" }),
      mockText(answer)
    ] });
    const f = await fixture({ model, staffHelping: true });
    const msg = f.message({ id: customerId, bot: false }, question);
    await expect(f.agent.receive(msg)).resolves.toBe("silent");
    expect(f.sent).toHaveLength(0);
  });

  it("複雜問題：已綁定者引導開售後服務單（TICKET_GUIDE）", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockText("這個問題需要客服人員處理你的帳戶，請開一張售後服務單，客服會協助你降級並確認餘額。\nTICKET_GUIDE")
    ] });
    const f = await fixture({ model });
    const msg = f.message({ id: customerId, bot: false }, "我的伺服器要降級並退餘額，該怎麼處理？");
    await expect(f.agent.receive(msg)).resolves.toBe("replied");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.content).toContain("售後服務");
    expect(f.sent[0]?.content).not.toContain("TICKET_GUIDE");
    expect(f.sent[0]?.content).not.toMatch(/<@|@everyone|@here/);
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("複雜問題：未綁定者的帳單問題引導開帳務支援單", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockText("帳單問題請開一張帳務支援單，客服會協助你確認。\nTICKET_GUIDE")
    ] });
    const f = await fixture({ model, linked: false });
    const msg = f.message({ id: guestId, bot: false }, "請問我的帳單為什麼多收了一筆？");
    await expect(f.agent.receive(msg)).resolves.toBe("replied");
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]?.content).toContain("帳務支援");
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("路由指引包含完整的客服單分流（已綁定／未綁定／帳務／一般）", () => {
    expect(PUBLIC_CHANNEL_ADDENDUM).toContain("售後服務");
    expect(PUBLIC_CHANNEL_ADDENDUM).toContain("帳務支援");
    expect(PUBLIC_CHANNEL_ADDENDUM).toContain("一般客服");
    expect(PUBLIC_CHANNEL_ADDENDUM).toContain("bind Discord");
    expect(PUBLIC_CHANNEL_ADDENDUM).toContain("TICKET_GUIDE");
  });
});

describe("公開頻道輔助函式", () => {
  it("isHostingQuestion：託管問題為真，閒聊為假", () => {
    expect(isHostingQuestion("請問伺服器狀態要怎麼看？")).toBe(true);
    expect(isHostingQuestion("我的帳單為什麼多收了一筆")).toBe(true);
    expect(isHostingQuestion("今天天氣真好")).toBe(false);
    expect(isHostingQuestion("哈哈")).toBe(false);
  });

  it("stripPublicMentions：拿掉提及，保留電子郵件", () => {
    expect(stripPublicMentions("嗨 <@123456789012345678> 你好")).toBe("嗨 你好");
    expect(stripPublicMentions("請問 @everyone 有誰在嗎")).toBe("請問 有誰在嗎");
    expect(stripPublicMentions("聯絡 support@coffeehost.net")).toBe("聯絡 support@coffeehost.net");
    expect(stripPublicMentions("謝謝 <@&123456789012345678>")).toBe("謝謝");
  });

  it("truncatePublicReply：過長時在句尾切斷", () => {
    const long = `${"這是一句很長的話。".repeat(300)}結尾`;
    const cut = truncatePublicReply(long);
    expect(cut.length).toBeLessThanOrEqual(2001);
    expect(cut).toContain("…");
  });
});

describe("公開頻道 relay（AdminRelayService）", () => {
  async function relayFixture() {
    const root = await mkdtemp(join(tmpdir(), "public-relay-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const policy = new ManagementPolicy({
      guildId: managementGuildId, channelId: managementChannelId, ownerUserId: ownerId,
      staffUserIds: new Set([staffId]), staffRoleIds: new Set([staffRoleId])
    });
    const relay = new AdminRelayService(policy, new FileWorkflowJournal<RelayRecord>(root, "relay"),
      () => Promise.resolve("潤飾後的回答"), undefined, guildId);
    return { relay };
  }

  it("同一則公開訊息只開一個 relay，不同訊息可各自開", async () => {
    const { relay } = await relayFixture();
    const messageA = "300000000000000001";
    const messageB = "300000000000000002";
    const first = await relay.open({ guildId, channelId: generalId }, "問題 A", "已查詢知識庫。", undefined, messageA);
    const duplicate = await relay.open({ guildId, channelId: generalId }, "問題 A（重送）", "已查詢知識庫。", undefined, messageA);
    expect(duplicate.id).toBe(first.id);
    const second = await relay.open({ guildId, channelId: generalId }, "問題 B", "已查詢知識庫。", undefined, messageB);
    expect(second.id).not.toBe(first.id);
    expect(second.sourceMessageId).toBe(messageB);
  });

  it("沒有來源訊息的客服單 relay 仍按頻道去重（原有行為不變）", async () => {
    const { relay } = await relayFixture();
    const first = await relay.open({ guildId, channelId: generalId }, "客服單問題", "已查詢知識庫。");
    const duplicate = await relay.open({ guildId, channelId: generalId }, "客服單問題（重送）", "已查詢知識庫。");
    expect(duplicate.id).toBe(first.id);
  });

  it("escalationPayload：公開 relay 連結到來源訊息，客服單 relay 連結到客服單", () => {
    const publicRecord: RelayRecord = {
      id: "00000000-0000-4000-8000-000000000002",
      ticket: { guildId, channelId: generalId },
      question: "公開頻道問題",
      openedAt: "2026-12-04T05:00:00.000Z",
      sourceMessageId: "300000000000000001",
      shadow: { checks: "已查詢知識庫。" }
    };
    const ticketRecord: RelayRecord = {
      id: "00000000-0000-4000-8000-000000000003",
      ticket: { guildId, channelId: generalId },
      question: "客服單問題",
      openedAt: "2026-12-04T05:00:00.000Z",
      shadow: { checks: "已查詢知識庫。" }
    };
    expect(JSON.stringify(escalationPayload(publicRecord, staffRoleId)))
      .toContain(`https://discord.com/channels/${guildId}/${generalId}/300000000000000001`);
    expect(JSON.stringify(escalationPayload(ticketRecord, staffRoleId)))
      .toContain(`https://discord.com/channels/${guildId}/${generalId}`);
    expect(JSON.stringify(escalationPayload(ticketRecord, staffRoleId)))
      .not.toContain("300000000000000001");
  });
});
