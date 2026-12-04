import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { ChannelType, Collection, DiscordAPIError, Events, PermissionFlagsBits, PermissionsBitField, RESTJSONErrorCodes, type TextChannel } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/markdown-knowledge-provider.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { DRAFT_THREAD_NAME, TICKET_STAFF_ROLE_ID } from "../lib/discord-shadow.js";
import { readTicketBacklog } from "../lib/ticket-observer-runtime.js";
import { attachTicketObserverEvents, createTicketObserver, SHADOW_BURST_QUIET_MS, type TicketObserverEvents } from "../lib/ticket-observer.js";
import { OBSERVER_BOT_ID, TICKET_BOT_ID, prepareTicketObserver } from "../lib/ticket-support-setup.js";
import { mockCall, mockText } from "../lib/vercel-agent-demo.js";

const guildId = "100000000000000001";
const categoryId = "100000000000000002";
const channelId = "100000000000000003";
const threadId = "100000000000000004";
const customerId = "100000000000000005";
const staffId = "100000000000000006";
const roleId = "100000000000000007";
const guestId = "100000000000000008";
const secondStaffId = "100000000000000010";
const uuid = "00000000-0000-4000-8000-000000000001";
const question = "What is my server status?";
const documentation = "Check the server status in the panel and refresh the status display.";
const draft = `The server is running. ${documentation} [P1]`;
const environment = {
  TEST_TICKET_GUILD_ID: guildId, SHADOW_AUTO_ADMIT_CATEGORY_IDS: categoryId, TICKET_STAFF_ROLE_IDS: `${roleId},${TICKET_STAFF_ROLE_ID}`,
  TICKET_SUPPORT_ACK: "I_HAVE_AUTHORIZATION", GETCLIENTID_REVIEW_ACK: "I_HAVE_REVIEWED_IDENTITY_CONTRACT",
  PTERODACTYL_EXTERNAL_ID_ACK: "WHMCS_SERVICE_ID", TICKET_CONTEXT_KEY: "synthetic-offline-observer-context-key",
  WHMCS_BASE_URL: "https://whmcs.example.invalid", WHMCS_API_IDENTIFIER: "synthetic-identifier", WHMCS_API_SECRET: "synthetic-secret",
  PTERODACTYL_BASE_URL: "https://panel.example.invalid", PTERODACTYL_APPLICATION_API_KEY: "synthetic-application",
  PTERODACTYL_CLIENT_API_KEY: "synthetic-client"
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

type Observer = ReturnType<typeof createTicketObserver>;
type ObserverMessage = Parameters<Observer["receive"]>[0];

/** 讓非同步流程走到排入批次（設定靜默計時器）為止。 */
async function flushMicrotasks() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

/** 等待客戶訊息靜默期（測試用短靜默期，真實時間）過去，讓待處理的批次一次送出。 */
async function flushBurst(): Promise<void> {
  await new Promise<void>(resolve => setTimeout(resolve, 300));
}

/** 送出一則訊息並快轉靜默期，回傳原本的處理結果。 */
function receiveAndFlush(observer: Observer, message: ObserverMessage) {
  const pending = observer.receive(message);
  return flushBurst().then(() => pending);
}

/** 掃描既有客服單並快轉靜默期，回傳原本的掃描結果。 */
function scanAndFlush(observer: Observer, channel: Parameters<Observer["scanExisting"]>[0]) {
  const scanning = observer.scanExisting(channel);
  return flushBurst().then(() => scanning);
}

function captureLog(method: "log" | "error") {
  const log = vi.spyOn(console, method).mockImplementation(() => undefined);
  cleanup.push(() => log.mockRestore());
  return log;
}

function member(id: string, staff = false) {
  return { id, user: { bot: false }, roles: { cache: new Map(staff ? [[TICKET_STAFF_ROLE_ID, true]] : []) } };
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(typeof input === "string" || input instanceof URL ? input : input.url);
}

function json(body: unknown) { return Promise.resolve(Response.json(body)); }

async function fixture(options: {
  model?: MockLanguageModelV4; linked?: boolean; allowlist?: boolean; paused?: boolean; invoicePermissionDenied?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "ticket-observer-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "server-status.md"), `# Server status\n\n${documentation}\n`);
  const providerFetch = vi.fn<typeof fetch>((input, init) => {
    const url = requestUrl(input);
    if (url.origin === environment.WHMCS_BASE_URL) {
      expect(url.pathname).toBe("/includes/api.php");
      expect(init?.method).toBe("POST");
      const body = init?.body as URLSearchParams;
      switch (body.get("action")) {
        case "GetClientID":
          expect(body.get("discordid")).toBe(customerId);
          return json(options.linked === false ? { result: "error" } : { result: "success", clientid: 91 });
        case "GetClientsDetails":
          expect(body.get("clientid")).toBe("91");
          return json({ result: "success", client: { id: 91, status: "Active" } });
        case "GetClientsProducts": {
          expect(body.get("clientid")).toBe("91");
          const products = [
            { id: 41, clientid: 91, status: "Active", servername: "Pterodactyl", name: "Test server" },
            { id: 42, clientid: 91, status: "Active", servername: "Pterodactyl", name: "Other server" }
          ];
          return json({ result: "success", clientid: 91, startnumber: 0,
            totalresults: products.length, numreturned: products.length, products: { product: products } });
        }
        case "GetInvoices":
          expect(body.get("userid")).toBe("91");
          expect(body.get("status")).toBe("Unpaid");
          return json({ result: "success", startnumber: 0, totalresults: 1, numreturned: 1,
            invoices: { invoice: [{ id: 51, userid: 91, status: "Unpaid", currencycode: "TWD", date: "2026-11-30" }] } });
        case "GetInvoice":
          expect(body.get("invoiceid")).toBe("51");
          return json(options.invoicePermissionDenied ? { result: "error", message: "Invalid Permissions: API action is not allowed" }
            : { result: "success", invoiceid: 51, userid: 91, status: "Unpaid", total: "19.95" });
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
  const deleteMessage = vi.fn().mockResolvedValue(undefined);
  const tempMessage = { edit: vi.fn().mockResolvedValue(undefined), delete: vi.fn() };
  const sendDraft = vi.fn<(message: { content: string }) => Promise<{ delete: typeof deleteMessage }>>()
    .mockResolvedValue({ delete: deleteMessage });
  const thread = {
    id: threadId, guildId, type: ChannelType.PrivateThread, parentId: channelId, invitable: false, ownerId: OBSERVER_BOT_ID,
    members: { fetch: vi.fn<() => Promise<Set<string>>>().mockResolvedValue(new Set([OBSERVER_BOT_ID, staffId])) },
    send: vi.fn((message: string | { content: string }) =>
      typeof message === "string" ? Promise.resolve(tempMessage) : sendDraft(message)),
    delete: vi.fn()
  };
  const reviewers = new Map([[staffId, member(staffId, true)]]);
  const reviewerPermissions = new Map([[staffId, new Set<bigint>([PermissionFlagsBits.ViewChannel])]]);
  const directory = {
    list: vi.fn(() => Promise.resolve(new Map([...reviewers, [customerId, member(customerId)]]))),
    fetch: vi.fn(({ user }: { user: string }) => Promise.resolve(reviewers.get(user) ?? member(user)))
  };
  const parent = {
    id: channelId, name: "🎫｜8211．test_customer", guildId, type: ChannelType.GuildText, parentId: categoryId,
    guild: { members: directory },
    permissionsFor: ({ id }: { id: string }) => ({
      has: (permission: bigint) => reviewerPermissions.get(id)?.has(permission) ?? false
    }),
    permissionOverwrites: { cache: new Map([[customerId, { allow: {
      has: (permission: bigint) => [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages].includes(permission)
    } }]]) },
    threads: { create: vi.fn(() => Promise.resolve(thread)) },
    send: vi.fn()
  };
  const model = options.model ?? new MockLanguageModelV4({ doGenerate: [
    mockCall("get_my_server_status"),
    mockCall("search_support_knowledge", { query: "server status" }),
    mockText(draft)
  ] });
  const reportFailure = vi.fn();
  const setup = prepareTicketObserver({
    ...environment, SHADOW_AUTO_ADMIT: options.allowlist || options.paused ? "false" : undefined,
    SHADOW_TICKET_CHANNEL_IDS: options.allowlist ? channelId : undefined
  }, providerFetch);
  const readBacklog = vi.fn<Parameters<typeof createTicketObserver>[1]["readBacklog"]>()
    .mockResolvedValue({ channel: parent, messages: [], draftThreadId: undefined });
  const escalate = vi.fn<NonNullable<Parameters<typeof createTicketObserver>[1]["escalate"]>>().mockResolvedValue(undefined);
  const gateway = new EventEmitter<TicketObserverEvents>();
  function startObserver(model: MockLanguageModelV4) {
    const observer = createTicketObserver(setup, {
      root, model, burstQuietMs: 20,
      verifyDraft: ({ draft, passages, accountReads }) => {
        const status = accountReads.get_my_server_status;
        const claimsSupported = !draft.includes("The server is running.") ||
          (typeof status === "object" && status !== null && "status" in status && status.status === "running");
        return Promise.resolve({ claimsSupported, complete: claimsSupported, references: passages.map(passage => passage.label) });
      },
      knowledge: new SupportKnowledgeService(new MarkdownKnowledgeProvider(root)),
      fetchChannel: id => Promise.resolve(id === channelId ? parent : id === threadId ? thread : null),
      readBacklog,
      guildMembers: directory,
      escalate,
      coreFetch: async (input, init) => {
        const response = await observer.app.inject({
          url: requestUrl(input).pathname, method: init?.method === "POST" ? "POST" : "GET",
          headers: Object.fromEntries(new Headers(init?.headers)),
          ...(typeof init?.body === "string" ? { payload: init.body } : {})
        });
        return Response.json(response.json(), { status: response.statusCode });
      }
    });
    const detach = attachTicketObserverEvents(gateway, observer, reportFailure);
    return { observer, close() { detach(); return observer.app.close(); } };
  }
  let running = startObserver(model);
  cleanup.push(() => running.close());
  let nextMessageId = 100000000000000020n;
  const message = (user: { id: string; bot: boolean }, content: string, channel: typeof parent | typeof thread = parent) => ({
    id: (nextMessageId++).toString(), guildId: channel.guildId, channelId: channel.id, channel, author: user, content,
    embeds: [], mentions: { users: new Set<string>() }, webhookId: null
  });
  const opener = (serviceId = "41") => ({
    ...message({ id: TICKET_BOT_ID, bot: true }, `<@&${roleId}> <@${customerId}>`),
    embeds: [
      { title: "🔔．售後服務 - 伺服器問題", url: null },
      { title: `#${serviceId} - Test server`, url: `${environment.WHMCS_BASE_URL}/admin/clientsservices.php?id=${serviceId}` }
    ],
    mentions: { users: new Set([customerId]) }
  });
  const closure = () => ({
    ...message({ id: TICKET_BOT_ID, bot: true }, ""),
    embeds: [{ title: "🔒．客服單已關閉", url: null }]
  });
  const historyPath = join(root, "history", createHash("sha256").update(JSON.stringify([guildId, channelId, customerId])).digest("hex") + ".json");
  const startedPath = join(root, "started", channelId);
  return { observer: running.observer, setup, providerFetch, model, gateway, parent, thread, directory, readBacklog, message, opener, closure, reportFailure,
    deleteMessage, reviewerPermissions, sendDraft, tempMessage, escalate,
    async restart(model: MockLanguageModelV4) {
      await running.close();
      running = startObserver(model);
      return running.observer;
    },
    setReviewer: (staff: boolean, id = staffId) => { reviewers.set(id, member(id, staff)); },
    async history(): Promise<unknown> { return JSON.parse(await readFile(historyPath, "utf8")); },
    started: () => readFile(startedPath, "utf8"),
    async seedHistory() {
      await mkdir(join(root, "history"), { recursive: true });
      await writeFile(historyPath, JSON.stringify([{ role: "user", content: question }, { role: "assistant", content: draft }]));
    },
    async seedStarted() {
      await mkdir(join(root, "started"), { recursive: true });
      await writeFile(startedPath, "");
    },
    verdicts: () => readFile(join(root, "verdicts.jsonl"), "utf8"),
    panelCalls: () => providerFetch.mock.calls.filter(([url]) => requestUrl(url).origin === environment.PTERODACTYL_BASE_URL) };
}

describe("ticket shadow observer", () => {
  it("從客服單的可信任脈絡取得自有帳單，並拒絕請求指定帳單 ID", async () => {
    captureLog("log");
    const f = await fixture({ allowlist: true });
    await expect(f.observer.admitExisting(f.parent, [f.opener()])).resolves.toBe(true);
    const headers = { authorization: `Bearer ${f.setup.tokens.issue({ guildId, channelId, discordUserId: customerId })}` };
    const read = (payload: object) => f.observer.app.inject({ method: "POST", url: "/v1/me/invoice", headers, payload });

    expect((await read({ invoiceId: 51 })).statusCode).toBe(400);
    expect(f.providerFetch).not.toHaveBeenCalled();
    const response = await read({});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "unpaid", amountMinor: 1995, currency: "TWD" });
  });

  it("透過既有帳單路由回報 WHMCS 帳單權限遭拒", async () => {
    captureLog("log");
    const f = await fixture({ allowlist: true, invoicePermissionDenied: true });
    await expect(f.observer.admitExisting(f.parent, [f.opener()])).resolves.toBe(true);
    const headers = { authorization: `Bearer ${f.setup.tokens.issue({ guildId, channelId, discordUserId: customerId })}` };

    const response = await f.observer.app.inject({ method: "POST", url: "/v1/me/invoice", headers, payload: {} });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ code: "INVOICE_PERMISSION_DENIED", message: "帳單供應商拒絕查詢操作" });
  });

  it("leaves tickets unadmitted while auto-admission is off and the allowlist is empty", async () => {
    const f = await fixture({ paused: true });
    f.gateway.emit(Events.ChannelCreate, f.parent);
    await expect(f.observer.receive(f.opener())).resolves.toBe("ignored");
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("ignored");
    expect(f.providerFetch).not.toHaveBeenCalled();
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("reads the opening embed, resolves the customer's selected service through Core and logs one private verdict", async () => {
    const log = captureLog("log");
    const f = await fixture();
    f.gateway.emit(Events.ChannelCreate, f.parent);
    f.gateway.emit(Events.MessageCreate, f.opener());
    await expect(f.observer.receive(f.message({ id: guestId, bot: false }, question))).resolves.toBe("ignored");
    expect(f.providerFetch).not.toHaveBeenCalled();

    const receive = vi.spyOn(f.observer, "receive");
    f.gateway.emit(Events.MessageCreate, f.message({ id: customerId, bot: false }, question));
    await flushBurst();
    await expect(receive.mock.results[0]?.value).resolves.toBe("drafted");
    expect(f.readBacklog).not.toHaveBeenCalled();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.escalate).not.toHaveBeenCalled();
    expect(f.providerFetch.mock.calls.some(([, init]) => (init?.body as URLSearchParams | undefined)?.get("action") === "GetClientsProducts")).toBe(true);
    expect(f.providerFetch.mock.calls.map(([url]) => requestUrl(url).href)).toContain(`${environment.PTERODACTYL_BASE_URL}/api/application/servers/external/41`);
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(f.parent.threads.create).toHaveBeenCalledExactlyOnceWith({ name: "客服草稿審閱", type: ChannelType.PrivateThread, invitable: false });
    expect(f.tempMessage.edit).toHaveBeenCalledExactlyOnceWith(`<@${staffId}>`);
    const payload = f.sendDraft.mock.calls[0]![0];
    expect(payload).toMatchObject({ allowedMentions: { parse: [], repliedUser: false } });
    expect(payload.content).toContain(documentation);
    expect(payload.content).toContain("running");
    const id = /^草稿 ([0-9a-f-]+)/.exec(payload.content)![1]!;
    f.gateway.emit(Events.MessageCreate, f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread));
    await expect(receive.mock.results[1]?.value).resolves.toBe("reviewed");
    expect(await f.verdicts()).toContain('"verdict":"accepted-as-is"');
    expect(f.reportFailure).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      [JSON.stringify({ event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "admitted" })],
      [JSON.stringify({ event: "shadow_draft", channelId, outcome: "succeeded", stage: "openThread.individualMentions", mentioned: 1 })],
      [JSON.stringify({ event: "shadow_draft", channelId, outcome: "drafted", stage: "publish" })]
    ]);
  });

  it("轉人工時保留私人草稿並將原問題和唯讀查詢摘要交給管理流程", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [mockCall("search_support_knowledge", { query: "備份保留期限" }), mockText("STAFF_HANDOFF")] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    const prompt = "備份的保留期限是多久？";
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, prompt))).resolves.toBe("drafted");
    await flushMicrotasks();
    expect(f.escalate).toHaveBeenCalledExactlyOnceWith({ guildId, channelId }, {
      question: prompt, checks: "已嘗試唯讀工具 search_support_knowledge"
    });
    expect(f.sendDraft.mock.calls[0]?.[0].content).toContain("我不知道，現有資料不足以確認答案，需要人工客服協助。");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("將人工答覆送到原有私人討論串並供審閱（重新啟動 %s）", async restart => {
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [mockText("STAFF_HANDOFF")] }) });
    const opening = f.opener();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(opening);
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "備份的保留期限是多久？"))).resolves.toBe("drafted");
    await flushMicrotasks();
    expect(f.escalate).toHaveBeenCalledOnce();
    const firstDraft = f.sendDraft.mock.calls[0]![0].content;

    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening], draftThreadId: threadId });
    const idleModel = new MockLanguageModelV4({ doGenerate: [] });
    const observer = restart ? await f.restart(idleModel) : f.observer;
    const relayId = randomUUID();
    const reply = "備份會保留七天。";
    await observer.publishRelayDraft({ guildId, channelId }, relayId, reply);
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
    expect(firstDraft).not.toContain(relayId);
    expect(f.sendDraft.mock.calls[1]![0].content).toContain(`草稿 ${relayId}`);
    expect(f.sendDraft.mock.calls[1]![0].content).toContain(reply);
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(idleModel.doGenerateCalls).toHaveLength(0);
    await expect(observer.receive(f.message({ id: staffId, bot: false }, `!draft ${relayId} accept`, f.thread))).resolves.toBe("reviewed");

    await observer.receive(f.closure());
    await expect(observer.publishRelayDraft({ guildId, channelId }, randomUUID(), reply)).rejects.toThrow("未獲授權");
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
  });

  it("缺少可驗證的客戶訊息時，含小數點的使用者名稱也無法納入客服單", async () => {
    const error = captureLog("error");
    const f = await fixture();
    f.parent.name = "🎫｜8212．test.customer";
    const customer = { ...f.message({ id: customerId, bot: false }, question), webhookId: guestId };
    const guest = f.message({ id: guestId, bot: false }, "請協助處理。");
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [guest, customer], draftThreadId: undefined });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: null, source: "message", outcome: "skipped", reason: "找不到可驗證的客戶訊息作者，請由人工處理"
    }));
    expect(f.directory.fetch).not.toHaveBeenCalled();
    expect(f.providerFetch).not.toHaveBeenCalled();
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.sendDraft).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each(["gateway delivery", "startup scan", "pinned admission"])("excludes a staff opener during %s", async source => {
    const error = captureLog("error");
    const log = captureLog("log");
    const f = await fixture({ allowlist: source === "pinned admission" });
    const staffOpener = member(customerId);
    staffOpener.roles.cache.set(TICKET_STAFF_ROLE_ID, true);
    f.directory.fetch.mockResolvedValueOnce(staffOpener);
    const opening = f.opener();
    const message = f.message({ id: customerId, bot: false }, question);

    if (source === "gateway delivery") {
      f.observer.channelCreated(f.parent);
      await expect(f.observer.receive(opening)).resolves.toBe("ignored");
    } else if (source === "pinned admission") {
      await expect(f.observer.admitExisting(f.parent, [opening])).resolves.toBe(false);
    } else {
      f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, message], draftThreadId: undefined });
      await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    }
    await expect(f.observer.receive(message)).resolves.toBe("ignored");
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "skipped", reason: "開單者具有客服身分組"
    }));
    expect(log).not.toHaveBeenCalled();
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.escalate).not.toHaveBeenCalled();
    expect(f.parent.threads.create).not.toHaveBeenCalled();
  });

  it("drafts a later customer message in the same private review thread after staff replies", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn, ...turn] }) });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    const message = f.message({ id: customerId, bot: false }, question);
    await expect(receiveAndFlush(f.observer, message)).resolves.toBe("drafted");
    await expect(f.started()).resolves.toBe(`${message.id}\n`);

    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, "I am looking into this."))).resolves.toBe("ignored");
    const followUp = "Can you check my server status again?";
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, followUp))).resolves.toBe("drafted");

    expect(f.parent.threads.create).toHaveBeenCalledExactlyOnceWith({
      name: "客服草稿審閱", type: ChannelType.PrivateThread, invitable: false
    });
    expect(f.tempMessage.edit).toHaveBeenCalledExactlyOnceWith(`<@${staffId}>`);
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
    expect(f.deleteMessage).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(await f.history()).toMatchObject([
      { role: "user", content: question }, { role: "assistant" },
      { role: "user", content: followUp }, { role: "assistant" }
    ]);
  });

  it("leaves the draft review active after a staff reply without running another turn", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^草稿 ([0-9a-f-]+)/.exec(f.sendDraft.mock.calls[0]![0].content)![1]!;

    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, "I am looking into this."))).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toHaveLength(3);
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.deleteMessage).not.toHaveBeenCalled();
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("reviewed");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("掃描時將未回答的訊息合併成一批補回，後續掃描略過已處理的訊息（較早已有客服回覆 %s）", async withStaffReply => {
    const log = captureLog("log");
    const f = await fixture();
    const opening = f.opener();
    const older = f.message({ id: customerId, bot: false }, "I need help with my server.");
    const reply = f.message({ id: staffId, bot: false }, "I am looking into this.");
    const latest = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, older, ...(withStaffReply ? [reply] : []), latest], draftThreadId: undefined });

    await expect(scanAndFlush(f.observer, f.parent)).resolves.toBe(true);
    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    await expect(f.observer.receive(latest)).resolves.toBe("ignored");
    expect(f.readBacklog).toHaveBeenCalledTimes(2);
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    const combined = withStaffReply ? question : "I need help with my server.\nWhat is my server status?";
    expect(await f.history()).toMatchObject([{ role: "user", content: combined }, { role: "assistant" }]);
    await expect(f.started()).resolves.toBe(withStaffReply ? `${latest.id}\n` : `${older.id}\n${latest.id}\n`);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "shadow_draft", channelId, outcome: "drafted", stage: "publish", source: "backfill" }));
  });

  it.each([false, true])("掃描已處理過的客服單時，補回 Gateway 遺漏的最新訊息（重新啟動 %s）", async restart => {
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [mockText("STAFF_HANDOFF"), mockText("STAFF_HANDOFF")] }) });
    const opening = f.opener();
    const answered = f.message({ id: customerId, bot: false }, "備份可以保留多久？");
    const staffReply = f.message({ id: staffId, bot: false }, "我會協助確認。");
    const missed = f.message({ id: customerId, bot: false }, "可以補一份備份嗎？");
    f.observer.channelCreated(f.parent);
    await f.observer.receive(opening);
    await expect(receiveAndFlush(f.observer, answered)).resolves.toBe("drafted");
    await expect(f.observer.receive(staffReply)).resolves.toBe("ignored");
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, answered, staffReply, missed], draftThreadId: threadId });

    const observer = restart ? await f.restart(new MockLanguageModelV4({ doGenerate: [mockText("STAFF_HANDOFF")] })) : f.observer;
    await expect(scanAndFlush(observer, f.parent)).resolves.toBe(true);
    await expect(observer.scanExisting(f.parent)).resolves.toBe(false);
    await expect(observer.receive(answered)).resolves.toBe("ignored");
    await expect(observer.receive(missed)).resolves.toBe("ignored");
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(await f.history()).toMatchObject([
      { role: "user", content: answered.content }, { role: "assistant" },
      { role: "user", content: missed.content }, { role: "assistant" }
    ]);
  });

  it("補稿時沿用已存在且尚未發佈過草稿的私人討論串", async () => {
    const f = await fixture();
    const messages = [f.opener(), f.message({ id: customerId, bot: false }, question)];
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages, draftThreadId: threadId });

    await expect(scanAndFlush(f.observer, f.parent)).resolves.toBe(true);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("掃描缺少開單嵌入訊息的客服單時，以首則客戶訊息的作者納入並處理該客戶的最新訊息", async () => {
    const log = captureLog("log");
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [mockText("STAFF_HANDOFF")] }) });
    f.parent.name = "任意名稱";
    const grant = f.parent.permissionOverwrites.cache.get(customerId)!;
    f.parent.permissionOverwrites.cache.set(staffId, grant).set(guestId, grant);
    const staff = f.message({ id: staffId, bot: false }, "請問需要什麼協助？");
    const first = f.message({ id: customerId, bot: false }, "我有備份問題。");
    const latest = f.message({ id: customerId, bot: false }, "備份會保留多久？");
    const guest = f.message({ id: guestId, bot: false }, "我也需要協助。");
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [guest, latest, first, staff], draftThreadId: undefined });

    await expect(scanAndFlush(f.observer, f.parent)).resolves.toBe(true);
    expect(log).toHaveBeenCalledWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: customerId, source: "message", outcome: "admitted"
    }));
    expect(await f.history()).toMatchObject([{ role: "user", content: "我有備份問題。\n備份會保留多久？" }, { role: "assistant" }]);
    await flushMicrotasks();
    expect(f.escalate).toHaveBeenCalledExactlyOnceWith({ guildId, channelId },
      expect.objectContaining({ question: "我有備份問題。\n備份會保留多久？" }));
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each(["published draft", "closure embed", "revoked permissions", "no customer message"])(
    "skips startup replay with %s", async reason => {
      const f = await fixture();
      const opening = f.opener();
      const customer = f.message({ id: customerId, bot: false }, question);
      const messages: Array<Parameters<typeof f.observer.receive>[0]> = reason === "no customer message" ? [opening] : [opening, customer];
      if (reason === "closure embed") messages.push(f.closure());
      if (reason === "revoked permissions") f.parent.permissionOverwrites.cache.delete(customerId);
      const previousDraft = f.message({ id: OBSERVER_BOT_ID, bot: true }, "已發佈草稿", f.thread);
      f.readBacklog.mockResolvedValue({ channel: f.parent, messages, draftThreadId: reason === "published draft" ? threadId : undefined,
        lastDraftId: reason === "published draft" ? previousDraft.id : undefined });

      await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
      if (["published draft", "closure embed"].includes(reason)) {
        await expect(f.observer.receive(customer)).resolves.toBe("ignored");
      }
      expect(f.model.doGenerateCalls).toEqual([]);
      expect(f.parent.threads.create).not.toHaveBeenCalled();
    }
  );

  it.each(["歷史紀錄", "開始標記"])("已有%s但沒有審閱討論串時，等下一則客戶訊息才建立討論串", async reason => {
    const f = await fixture();
    if (reason === "歷史紀錄") await f.seedHistory();
    else await f.seedStarted();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], draftThreadId: undefined });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    await expect(f.observer.receive(customer)).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "可以再幫我確認伺服器狀態嗎？")))
      .resolves.toBe("drafted");
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    expect(f.sendDraft).toHaveBeenCalledOnce();
  });

  it.each([
    ["沿用同一個使用中的審閱討論串", "active"],
    ["沿用同一個已封存的審閱討論串", "archived"],
    ["關閉的客服單仍停止觀察", "closed"],
    ["失去發訊權限的客服單仍停止觀察", "lostSend"]
  ] as const)("模擬重啟後%s", async (_description, state) => {
    const f = await fixture();
    const opening = f.opener();
    const earlier = f.message({ id: customerId, bot: false }, "伺服器連不上。");
    const answered = f.message({ id: customerId, bot: false }, question);
    f.observer.channelCreated(f.parent);
    await f.observer.receive(opening);
    await expect(receiveAndFlush(f.observer, answered)).resolves.toBe("drafted");
    await expect(f.started()).resolves.toBe(`${answered.id}\n`);
    await expect(f.history()).resolves.toMatchObject([{ role: "user", content: question }, { role: "assistant" }]);
    expect(f.parent.threads.create).toHaveBeenCalledOnce();

    const reply = f.message({ id: staffId, bot: false }, "我已確認伺服器狀態。");
    await expect(f.observer.receive(reply)).resolves.toBe("ignored");
    const backlog = [opening, earlier, answered, reply, ...(state === "closed" ? [f.closure()] : [])];
    const archived = state === "archived";
    const postedDraft = f.message({ id: OBSERVER_BOT_ID, bot: true }, f.sendDraft.mock.calls[0]![0].content, f.thread);
    const existingThreads = new Collection([[f.thread.id, { ...f.thread, name: archived ? "Support draft review" : DRAFT_THREAD_NAME,
      messages: { fetch: vi.fn().mockResolvedValue(new Collection([[postedDraft.id, postedDraft]])) } }]]);
    const discordParent = {
      ...f.parent,
      guild: { members: { ...f.directory, me: member(OBSERVER_BOT_ID) } },
      permissionsFor: () => new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory]),
      threads: {
        fetchActive: vi.fn().mockResolvedValue({ threads: archived ? new Collection() : existingThreads }),
        fetchArchived: vi.fn().mockResolvedValue({ threads: archived ? existingThreads : new Collection(), hasMore: false })
      },
      messages: { fetch: vi.fn().mockResolvedValue(new Collection(backlog.map(message => [message.id, message]))) }
    };
    f.readBacklog.mockImplementation(() => readTicketBacklog(discordParent as unknown as TextChannel));
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)
    ] });
    const restarted = await f.restart(model);
    f.parent.threads.create.mockClear();
    f.sendDraft.mockClear();
    const log = captureLog("log");

    const overwrites = f.parent.permissionOverwrites.cache;
    const customerGrant = overwrites.get(customerId)!;
    if (state === "lostSend") overwrites.delete(customerId);
    await expect(restarted.scanExisting(f.parent)).resolves.toBe(false);
    if (state === "lostSend") overwrites.set(customerId, customerGrant);
    await expect(restarted.receive(earlier)).resolves.toBe("ignored");
    await expect(restarted.receive(answered)).resolves.toBe("ignored");
    expect(model.doGenerateCalls).toEqual([]);
    expect(f.sendDraft).not.toHaveBeenCalled();

    const retired = state === "closed" || state === "lostSend";
    const followUp = "請再幫我確認一次伺服器狀態。";
    const followUpMessage = f.message({ id: customerId, bot: false }, followUp);
    await expect(retired ? restarted.receive(followUpMessage) : receiveAndFlush(restarted, followUpMessage))
      .resolves.toBe(retired ? "ignored" : "drafted");
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.tempMessage.edit).toHaveBeenCalledOnce();
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    if (retired) {
      expect(log).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toEqual([]);
      expect(f.sendDraft).not.toHaveBeenCalled();
    } else {
      expect(log).toHaveBeenCalledWith(JSON.stringify({
        event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "admitted"
      }));
      expect(f.sendDraft).toHaveBeenCalledOnce();
      expect(model.doGenerateCalls.length).toBeGreaterThan(0);
      const id = /^草稿 ([0-9a-f-]+)/.exec(f.sendDraft.mock.calls[0]![0].content)![1]!;
      await expect(restarted.receive(f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread)))
        .resolves.toBe("reviewed");
      await expect(f.history()).resolves.toMatchObject([
        { role: "user", content: question }, { role: "assistant" },
        { role: "user", content: followUp }, { role: "assistant" }
      ]);
    }
  });

  it("啟動掃描與後續客戶訊息同時抵達時，沿用既有討論串且只發佈一次", async () => {
    const f = await fixture();
    await f.seedStarted();
    const opening = f.opener();
    const followUp = f.message({ id: customerId, bot: false }, question);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.readBacklog>>>();
    f.readBacklog.mockReturnValueOnce(pending.promise);
    const scan = f.observer.scanExisting(f.parent);
    const receive = f.observer.receive(followUp);
    pending.resolve({ channel: f.parent, messages: [opening, followUp], draftThreadId: threadId });

    const pendingResults = Promise.all([scan, receive]);
    await flushBurst();
    const [backfilled, received] = await pendingResults;
    expect([backfilled, received === "drafted"].filter(Boolean)).toHaveLength(1);
    await expect(f.observer.receive(followUp)).resolves.toBe("ignored");
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.sendDraft).toHaveBeenCalledOnce();
  });

  it("admits a staff-answered ticket at startup and waits for a new customer message", async () => {
    const log = captureLog("log");
    const f = await fixture();
    const opening = f.opener();
    const answered = f.message({ id: customerId, bot: false }, "I need help with my server.");
    const reply = f.message({ id: staffId, bot: false }, "I have checked this for you.");
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, answered, reply], draftThreadId: undefined });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "admitted"
    }));
    await expect(f.observer.receive(answered)).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    await expect(f.started()).rejects.toMatchObject({ code: "ENOENT" });

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("shares a single admission and agent turn between startup and gateway delivery", async () => {
    const f = await fixture();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], draftThreadId: undefined });

    const pending = Promise.all([
      f.observer.scanExisting(f.parent), f.observer.receive(customer), f.observer.scanExisting(f.parent)
    ]);
    await flushBurst();
    await expect(pending).resolves.toEqual([true, "ignored", false]);
    expect(f.model.doGenerateCalls).toHaveLength(3);
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.sendDraft).toHaveBeenCalledOnce();
  });

  it("suppresses startup replay when staff replies during the history read and drafts the next customer message", async () => {
    const f = await fixture();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.readBacklog>>>();
    f.readBacklog.mockReturnValueOnce(pending.promise);
    const scan = f.observer.scanExisting(f.parent);
    const reply = f.observer.receive(f.message({ id: staffId, bot: false }, "I am handling this."));
    pending.resolve({ channel: f.parent, messages: [opening, customer], draftThreadId: undefined });

    await expect(Promise.all([scan, reply])).resolves.toEqual([false, "ignored"]);
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.sendDraft).toHaveBeenCalledOnce();
  });

  it("keeps a ticket retired when its closure arrives during opener verification", async () => {
    const f = await fixture();
    const opening = f.opener();
    const verifyingOpener = Promise.withResolvers<void>();
    const result = Promise.withResolvers<Awaited<ReturnType<typeof f.directory.fetch>>>();
    f.directory.fetch.mockImplementationOnce(() => {
      verifyingOpener.resolve();
      return result.promise;
    });
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], draftThreadId: undefined });
    const receive = f.observer.receive(customer);
    await verifyingOpener.promise;
    await f.observer.receive(f.closure());
    result.resolve(member(customerId));

    await expect(receive).resolves.toBe("ignored");
    await expect(f.observer.receive(customer)).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toEqual([]);
  });

  it.each(["closure embed", "channel deletion", "category move", "lost send permission"])("retires a drafted ticket after %s", async cause => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^草稿 ([0-9a-f-]+)/.exec(f.sendDraft.mock.calls[0]![0].content)![1]!;

    if (cause === "closure embed") await f.observer.receive(f.closure());
    if (cause === "channel deletion") await f.observer.channelDeleted(channelId);
    if (cause === "category move") await f.observer.channelUpdated({ ...f.parent, parentId: guestId });
    if (cause === "lost send permission") {
      f.parent.permissionOverwrites.cache.set(customerId, { allow: { has: permission => permission === PermissionFlagsBits.ViewChannel } });
      await f.observer.channelUpdated(f.parent);
    }

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, "Any update?"))).resolves.toBe("ignored");
    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    expect(f.readBacklog).not.toHaveBeenCalled();
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("ignored");
    expect(f.deleteMessage).toHaveBeenCalledOnce();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("rechecks the staff role and stores only verdict metadata for concurrent reviews", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^草稿 ([0-9a-f-]+)/.exec(f.sendDraft.mock.calls[0]![0].content)![1]!;
    const review = f.message({ id: staffId, bot: false }, `!draft ${id} edit Staff replacement`, f.thread);
    f.setReviewer(false);
    await expect(f.observer.receive(review)).resolves.toBe("ignored");
    f.setReviewer(true);
    await expect(Promise.all([f.observer.receive(review), f.observer.receive(review)])).resolves.toEqual(["reviewed", "ignored"]);
    const rows = (await f.verdicts()).trim().split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!) as unknown).toMatchObject({ channelId, verdict: "accepted-with-edits", staffId });
    expect(rows[0]).not.toContain("Staff replacement");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("rejects openings after 30 seconds and ignores other bots, webhooks and messages outside the configured category", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture();
    f.parent.name = "ordinary-channel";
    const guestMessage = f.message({ id: guestId, bot: false }, question);
    f.observer.channelCreated({ ...f.parent, parentId: guestId });
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(guestMessage)).resolves.toBe("ignored");
    f.observer.channelCreated(f.parent);
    await f.observer.receive({ ...f.opener(), author: { id: guestId, bot: true } });
    await f.observer.receive({ ...f.opener(), webhookId: guestId });
    await f.observer.receive({ ...f.opener(), mentions: { users: new Set([customerId, guestId]) } });
    await expect(f.observer.receive(guestMessage)).resolves.toBe("ignored");
    await vi.advanceTimersByTimeAsync(30_001);
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(guestMessage)).resolves.toBe("ignored");
    expect(f.providerFetch).not.toHaveBeenCalled();
  });

  it("rejects an embed's unowned service, and denies customer delivery and mutations through Core", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener("99"));
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const headers = { authorization: "Bearer " + f.setup.tokens.issue({ guildId, channelId, discordUserId: customerId }) };
    const app = f.observer.app;
    expect((await app.inject({ headers, url: "/v1/me/servers/whmcs-service:99/status" })).statusCode).toBe(404);
    expect((await app.inject({ headers, method: "POST", url: "/v1/me/servers/whmcs-service:41/restart", payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ headers, method: "POST", url: "/v1/me/handoff", payload: {
      summary: "Synthetic handoff", reason: "Test", attemptedSteps: []
    } })).statusCode).toBe(403);
    expect(f.panelCalls()).toEqual([]);
    expect(f.sendDraft.mock.calls[0]![0].content).not.toContain("running");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("can draft from shared KB when WHMCS cannot link the customer", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "server status" }), mockText(documentation + " [P1]")
    ] });
    const f = await fixture({ model, linked: false });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "How do I check server status in the panel?"))).resolves.toBe("drafted");
    expect(f.sendDraft.mock.calls[0]![0].content).toContain(documentation);
    expect(f.panelCalls()).toEqual([]);
    expect(f.providerFetch).toHaveBeenCalledOnce();
  });

  it.each(["closure", "gateway loss"])("admits a listed existing channel and discards pending drafts on %s", async cause => {
    const f = await fixture({ allowlist: true });
    await expect(f.observer.admitExisting(f.parent, [f.opener()])).resolves.toBe(true);
    const message = f.message({ id: customerId, bot: false }, question);
    await expect(receiveAndFlush(f.observer, message)).resolves.toBe("drafted");
    const id = /^草稿 ([0-9a-f-]+)/.exec(f.sendDraft.mock.calls[0]![0].content)![1]!;
    if (cause === "closure") {
      f.parent.permissionOverwrites.cache.clear();
      await f.observer.channelUpdated(f.parent);
    } else {
      await f.observer.revokeAdmissions();
    }
    expect(f.deleteMessage).toHaveBeenCalledOnce();
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, `!draft ${id} reject`, f.thread))).resolves.toBe("ignored");
    await expect(f.observer.receive(message)).resolves.toBe("ignored");
    await expect(f.verdicts()).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("兩次轉人工回覆儲存後，查詢討論串成員逾時時會記錄待發佈狀態", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const log = captureLog("log");
    const error = captureLog("error");
    const search = mockCall("search_support_knowledge", { query: "VPS network outage" });
    const handoff = mockText("STAFF_HANDOFF");
    const model = new MockLanguageModelV4({ doGenerate: [search, handoff, search, handoff] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    log.mockClear();

    const prompt = "VPS 外部網路不通，網卡和預設路由正常。";
    const message = f.message({ id: customerId, bot: false }, prompt);
    const history = [];
    f.directory.list.mockResolvedValue(new Map());
    for (let turn = 0; turn < 2; turn++) {
      const listingStarted = Promise.withResolvers<void>();
      const reviewers = Promise.withResolvers<Set<string>>();
      f.thread.members.fetch.mockImplementationOnce(() => {
        listingStarted.resolve();
        return reviewers.promise;
      });
      const receive = f.observer.receive({ ...message, id: (BigInt(message.id) + BigInt(turn)).toString() });
      const failed = expect(receive).rejects.toThrow("無法使用私人草稿審閱討論串");
      try {
        // 快轉靜默期，讓批次送出（同步觸發計時器，不等待成員查詢逾時）。
        await flushMicrotasks();
        vi.advanceTimersByTime(SHADOW_BURST_QUIET_MS);
        // 讓檔案寫入與客服迴圈推進到討論串成員查詢。
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(1);
          await flushMicrotasks();
        }
        await listingStarted.promise;
        history.push({ role: "user", content: prompt },
          { role: "assistant", content: "我不知道，現有資料不足以確認答案，需要人工客服協助。\n\n已嘗試唯讀工具 search_support_knowledge" });
        expect(await f.history()).toEqual(history);
        expect(f.parent.threads.create).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(log).toHaveBeenCalledTimes(turn + 2);
        expect(log).toHaveBeenLastCalledWith(JSON.stringify({
          event: "shadow_draft", channelId, outcome: "pending", stage: "publish"
        }));
        expect(error).toHaveBeenCalledTimes(turn);
      } finally {
        reviewers.resolve(new Set());
        await failed;
      }
    }
    expect(error).toHaveBeenCalledTimes(2);
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("客服身分組名單與討論串皆無客服人員時，記錄頻道 ID 並保留討論串", async () => {
    const log = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.setReviewer(false);
    f.thread.members.fetch.mockResolvedValue(new Set());

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).rejects.toThrow("無法使用私人草稿審閱討論串");
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.tempMessage.delete).not.toHaveBeenCalled();
    expect(f.sendDraft).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.reviewers",
      error: "沒有具備檢視權限的客服人員加入私人審閱討論串"
    }));
  });

  it("逐一提及編輯失敗時記錄安全的錯誤資訊，依實際成員決定是否發佈", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    const code = RESTJSONErrorCodes.MissingPermissions;
    const failure = new DiscordAPIError({ code, message: `測試錯誤含有 ${customerId} 和 ${question}` }, code, 403,
      "PATCH", `https://discord.example.invalid/channels/${threadId}/messages/1`,
      { body: { content: `<@${staffId}>` }, files: undefined });
    f.tempMessage.edit.mockRejectedValueOnce(failure);

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.tempMessage.edit).toHaveBeenCalledOnce();
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.tempMessage.delete).not.toHaveBeenCalled();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.individualMentions",
      mentioned: 0,
      error: "Discord API 錯誤 50013 (MissingPermissions)"
    }));
  });

  it("記錄無上層頻道權限而未加入的客服人員，並發佈給已加入的客服人員", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.reviewerPermissions.delete(staffId);
    f.setReviewer(true, secondStaffId);
    f.reviewerPermissions.set(secondStaffId, new Set([PermissionFlagsBits.ViewChannel]));
    f.thread.members.fetch.mockResolvedValue(new Set([OBSERVER_BOT_ID, secondStaffId]));

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.tempMessage.delete).not.toHaveBeenCalled();
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.reviewers",
      error: "客服身分組成員未加入私人審閱討論串", reviewerId: staffId
    }));
    const payload = f.sendDraft.mock.calls[0]![0];
    expect(payload.content).toContain(documentation);
    const id = /^草稿 ([0-9a-f-]+)/.exec(payload.content)![1]!;
    await expect(f.observer.receive(f.message({ id: secondStaffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("reviewed");
  });

  it("身分組名單無法取得時，仍可發佈給討論串內通過驗證的客服人員", async () => {
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.directory.list.mockRejectedValueOnce(new Error("無法取得身分組名單"));

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    // 開啟討論串時掃描名單失敗一次，發佈時再取一次名單。
    expect(f.directory.list).toHaveBeenCalledTimes(2);
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("未加入討論串的客服人員即使有 Manage Threads 權限，也無法讓草稿通過發佈檢查", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.reviewerPermissions.get(staffId)!.add(PermissionFlagsBits.ManageThreads);
    f.thread.members.fetch.mockResolvedValue(new Set([OBSERVER_BOT_ID]));

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).rejects.toThrow("無法使用私人草稿審閱討論串");
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.sendDraft).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenLastCalledWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.reviewers",
      error: "沒有具備檢視權限的客服人員加入私人審閱討論串"
    }));
  });

  it("logs a safe message for Discord publish errors that contain private response and request data", async () => {
    const log = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    const code = RESTJSONErrorCodes.MissingPermissions;
    const failure = new DiscordAPIError({ code, message: `Synthetic error containing ${customerId} and ${question}` }, code, 403,
      "POST", "https://discord.example.invalid/synthetic-token", { body: { content: draft }, files: undefined });
    f.sendDraft.mockRejectedValueOnce(failure);

    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).rejects.toBe(failure);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.send", error: "Discord API 錯誤 50013 (MissingPermissions)"
    }));
  });

  it("withholds publication if the 60-second context expires during thread setup", async () => {
    const log = captureLog("error");
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    f.parent.threads.create.mockImplementationOnce(() => {
      // 模擬執行緒建立期間經過 60 秒，簽章憑證過期（全程偽造 Date 會凍結客服迴圈，僅在此處跳轉時間）。
      const now = Date.now();
      const spy = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
      cleanup.push(() => spy.mockRestore());
      return Promise.resolve(f.thread);
    });
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).rejects.toThrow("客服單簽章憑證無效或已過期");
    expect(f.sendDraft).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.assertCurrent", error: "客服單簽章憑證無效或已過期"
    }));
  });

  it("連續收到的客戶訊息靜默 60 秒後合併成一則草稿", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    const first = f.message({ id: customerId, bot: false }, "伺服器連不上。");
    const second = f.message({ id: customerId, bot: false }, "錯誤訊息是 connection refused。");
    const firstResult = f.observer.receive(first);
    const secondResult = f.observer.receive(second);
    await flushBurst();
    await expect(firstResult).resolves.toBe("drafted");
    await expect(secondResult).resolves.toBe("drafted");
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(await f.history()).toMatchObject([
      { role: "user", content: "伺服器連不上。\n錯誤訊息是 connection refused。" }, { role: "assistant" }
    ]);
    await expect(f.started()).resolves.toBe(`${first.id}\n${second.id}\n`);
  });

  it("間隔超過 60 秒的客戶訊息各自產生草稿", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn, ...turn] }) });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "還有什麼進度嗎？"))).resolves.toBe("drafted");
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
  });

  it("8214 回歸：一般客服開單後 36 秒才來的客戶訊息仍要產生草稿", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    const generalOpener = {
      ...f.opener(),
      embeds: [
        { title: "🎫．一般客服 - 購買教學", url: null },
        { title: "#41 - Test server", url: `${environment.WHMCS_BASE_URL}/admin/clientsservices.php?id=41` }
      ]
    };
    await f.observer.receive(generalOpener);
    await flushMicrotasks();
    const prompt = "我卡在身份验证。明明就已经缩小到 2MB 了，它还是不给我上传。说档案太大，不能超过 10\u202fMB。";
    const customerMessage = f.message({ id: customerId, bot: false }, prompt);
    await expect(receiveAndFlush(f.observer, customerMessage)).resolves.toBe("drafted");
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.threads.create).toHaveBeenCalledExactlyOnceWith({
      name: "客服草稿審閱", type: ChannelType.PrivateThread, invitable: false
    });
    await expect(f.started()).resolves.toBe(`${customerMessage.id}\n`);
  });

  it("草稿發佈失敗時取消已處理標記，下次掃描重新補稿而不是永遠遺失", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn, ...turn] }) });
    f.observer.channelCreated(f.parent);
    const opening = f.opener();
    await f.observer.receive(opening);
    const customerMessage = f.message({ id: customerId, bot: false }, question);
    f.sendDraft.mockRejectedValueOnce(new Error("synthetic publish failure"));
    const pending = f.observer.receive(customerMessage);
    const outcome = pending.then(() => "drafted" as const, () => "failed" as const);
    await flushBurst();
    await expect(outcome).resolves.toBe("failed");
    expect(f.sendDraft).toHaveBeenCalledOnce();
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    await expect(f.started()).rejects.toThrow();
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customerMessage], draftThreadId: threadId });
    await expect(scanAndFlush(f.observer, f.parent)).resolves.toBe(true);
    expect(f.sendDraft).toHaveBeenCalledTimes(2);
    expect(f.parent.threads.create).toHaveBeenCalledOnce();
    await expect(f.started()).resolves.toBe(`${customerMessage.id}\n`);
  });

  it("無法自行回答時，草稿列出具體追問而不是只回我不知道", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "降級" }),
      mockText("需要向客戶確認：\n- 請問要降級的伺服器編號是多少？\n- 希望從哪一天開始降級？\nSTAFF_HANDOFF")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "我想把伺服器降級，餘額會怎麼算？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("需要向客戶確認：");
    expect(content).toContain("- 請問要降級的伺服器編號是多少？");
    expect(content).toContain("- 希望從哪一天開始降級？");
    expect(content).not.toContain("我不知道");
    await flushMicrotasks();
    expect(f.escalate).toHaveBeenCalledOnce();
    expect(f.escalate.mock.calls[0]![1]).toMatchObject({
      questions: "- 請問要降級的伺服器編號是多少？\n- 希望從哪一天開始降級？"
    });
  });

  it("真的問不出追問時，草稿仍說明已查過什麼而不是只回我不知道", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "降級" }), mockText("STAFF_HANDOFF")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "我想把伺服器降級，餘額會怎麼算？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("我不知道，現有資料不足以確認答案，需要人工客服協助。");
    expect(content).toContain("已嘗試唯讀工具 search_support_knowledge");
  });

  it("客人只說謝謝時，草稿回覆不客氣而不是我不知道，也不轉人工", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "謝謝" }),
      mockText("不客氣，很高興能幫上忙，有問題隨時再找我們。\nSOCIAL_REPLY")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "好的謝謝")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("不客氣");
    expect(content).not.toContain("我不知道");
    expect(content).not.toContain("需要向客戶確認");
    expect(content).not.toContain("SOCIAL_REPLY");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("謝謝後面還有問題時，把整則當成問題回答而不是只回不客氣", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn] }) });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "謝謝，請問 server status 如何？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("The server is running.");
    expect(content).not.toContain("SOCIAL_REPLY");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("客人開玩笑時，草稿自然回應而不是拒絕或轉人工", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }),
      mockText("哈哈，沒有在睡覺，我剛查了你的伺服器目前是運行中 [P1]，一切正常。")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "哈哈，伺服器是不是在睡覺？請問 server status 如何？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("運行中");
    expect(content).not.toContain("我不知道");
    expect(content).not.toContain("需要向客戶確認");
    expect(content).not.toContain("SOCIAL_REPLY");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("客人很生氣時，草稿先安撫再幫忙，而不是只回我不知道或一串籠統追問", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }),
      mockText("抱歉讓你遇到這個問題，我剛查了你的伺服器目前是運行中。請先在面板確認狀態並重新整理顯示 [P1]，再告訴我是從什麼時候開始連不上的？是出現錯誤訊息，還是直接斷線？")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "伺服器又掛了，到底怎麼回事？請問 server status 如何？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("抱歉");
    expect(content).toContain("運行中");
    expect(content).not.toContain("我不知道");
    expect(content).not.toContain("需要向客戶確認");
    expect(content).not.toContain("SOCIAL_REPLY");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("客人一次問兩個問題時，草稿兩個部分都回答", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("get_my_server_status"), mockCall("get_invoice"),
      mockCall("search_support_knowledge", { query: "server status" }),
      mockText("你的伺服器目前是運行中 [P1]。另外，你有一張未付帳單，金額 NT$19.95。")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "server status 如何？另外下個月的帳單是多少？")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("運行中");
    expect(content).toContain("19.95");
    expect(content).not.toContain("我不知道");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("客人要求做不到的事時，草稿說清楚做不到、給替代做法並問具體細節", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "server status" }),
      mockText("我這邊沒有辦法直接幫你升級規格，這需要由真人客服處理。升級前請先在面板確認伺服器狀態 [P1]。如果你告訴我想要升級到哪個方案，客服可以直接幫你處理。\n需要向客戶確認：\n- 請問想升級到哪個方案？\nSTAFF_HANDOFF")
    ] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "server status 正常嗎？幫我升級到最高規格，現在馬上弄")))
      .resolves.toBe("drafted");
    const content = f.sendDraft.mock.calls[0]![0].content;
    expect(content).toContain("沒有辦法直接");
    expect(content).toContain("需要向客戶確認：");
    expect(content).toContain("- 請問想升級到哪個方案？");
    expect(content).not.toContain("我不知道");
    await flushMicrotasks();
    expect(f.escalate).not.toHaveBeenCalled();
  });

  it("草稿時把客服單類別與客服最新回覆交給客服迴圈參考", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn, ...turn] }) });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "伺服器連不上。"))).resolves.toBe("drafted");
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, "我看一下 log，稍等"))).resolves.toBe("ignored");
    await expect(receiveAndFlush(f.observer, f.message({ id: customerId, bot: false }, "還沒好嗎？"))).resolves.toBe("drafted");
    const calls = JSON.stringify(f.model.doGenerateCalls);
    expect(calls).toContain("售後服務 - 伺服器問題");
    expect(calls).toContain("我看一下 log，稍等");
  });
});
