import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { ChannelType, DiscordAPIError, Events, PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/markdown-knowledge-provider.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { attachTicketObserverEvents, createTicketObserver, type TicketObserverEvents } from "../lib/ticket-observer.js";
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
const ticketStaffRoleId = "1211252450066169948";
const uuid = "00000000-0000-4000-8000-000000000001";
const question = "What is my server status?";
const documentation = "Check the server status in the panel and refresh the status display.";
const draft = `The server is running. ${documentation} [P1]`;
const environment = {
  TEST_TICKET_GUILD_ID: guildId, SHADOW_AUTO_ADMIT_CATEGORY_IDS: categoryId, TICKET_STAFF_ROLE_IDS: roleId,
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

function captureLog(method: "log" | "error") {
  const log = vi.spyOn(console, method).mockImplementation(() => undefined);
  cleanup.push(() => log.mockRestore());
  return log;
}

function member(id: string, staff = false) {
  return { id, user: { bot: false }, roles: { cache: new Map(staff ? [[roleId, true]] : []) } };
}

function requestUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(typeof input === "string" || input instanceof URL ? input : input.url);
}

function json(body: unknown) { return Promise.resolve(Response.json(body)); }

async function fixture(options: { model?: MockLanguageModelV4; linked?: boolean; allowlist?: boolean; paused?: boolean } = {}) {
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
  const invited = new Set([OBSERVER_BOT_ID]);
  const deleteMessage = vi.fn().mockResolvedValue(undefined);
  const thread = {
    id: threadId, guildId, type: ChannelType.PrivateThread, parentId: channelId, invitable: false, ownerId: OBSERVER_BOT_ID,
    members: {
      add: vi.fn((id: string) => { invited.add(id); return Promise.resolve(); }),
      fetch: vi.fn(() => Promise.resolve(invited))
    },
    send: vi.fn<(message: { content: string }) => Promise<{ delete: typeof deleteMessage }>>().mockResolvedValue({ delete: deleteMessage }),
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
    .mockResolvedValue({ channel: parent, messages: [], hasDraftThread: false });
  const observer = createTicketObserver(setup, {
    root, model,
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
    coreFetch: async (input, init) => {
      const response = await observer.app.inject({
        url: requestUrl(input).pathname, method: init?.method === "POST" ? "POST" : "GET",
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(typeof init?.body === "string" ? { payload: init.body } : {})
      });
      return Response.json(response.json(), { status: response.statusCode });
    }
  });
  const gateway = new EventEmitter<TicketObserverEvents>();
  const detach = attachTicketObserverEvents(gateway, observer, reportFailure);
  cleanup.push(() => observer.app.close(), detach);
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
  return { observer, setup, providerFetch, model, gateway, parent, thread, directory, readBacklog, message, opener, closure, reportFailure,
    deleteMessage, reviewerPermissions,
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
    await expect(receive.mock.results[0]?.value).resolves.toBe("drafted");
    expect(f.readBacklog).not.toHaveBeenCalled();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.providerFetch.mock.calls.some(([, init]) => (init?.body as URLSearchParams | undefined)?.get("action") === "GetClientsProducts")).toBe(true);
    expect(f.providerFetch.mock.calls.map(([url]) => requestUrl(url).href)).toContain(`${environment.PTERODACTYL_BASE_URL}/api/application/servers/external/41`);
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(f.parent.threads.create).toHaveBeenCalledExactlyOnceWith({ name: "Support draft review", type: ChannelType.PrivateThread, invitable: false });
    expect(f.thread.members.add).toHaveBeenCalledExactlyOnceWith(staffId);
    const payload = f.thread.send.mock.calls[0]![0];
    expect(payload).toMatchObject({ allowedMentions: { parse: [], repliedUser: false } });
    expect(payload.content).toContain(documentation);
    expect(payload.content).toContain("running");
    const id = /^Draft ([0-9a-f-]+)/.exec(payload.content)![1]!;
    f.gateway.emit(Events.MessageCreate, f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread));
    await expect(receive.mock.results[1]?.value).resolves.toBe("reviewed");
    expect(await f.verdicts()).toContain('"verdict":"accepted-as-is"');
    expect(f.reportFailure).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      [JSON.stringify({ event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "admitted" })],
      [JSON.stringify({ event: "shadow_draft", channelId, outcome: "drafted", stage: "publish" })]
    ]);
  });

  it.each([
    ["test_customer", "🎫｜8211．test_customer"],
    ["lethe.fk", "🎫｜8212．lethefk"]
  ])("logs and skips an embed-less ticket when %s writes in %s", async (username, name) => {
    const error = captureLog("error");
    const f = await fixture();
    f.parent.name = name;
    f.observer.channelCreated(f.parent);
    const message = f.message({ id: customerId, bot: false }, question);
    const customer = { ...message, author: { ...message.author, username } };

    await expect(f.observer.receive(customer)).resolves.toBe("ignored");
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: null, source: "embed", outcome: "skipped", reason: "no opening embed"
    }));
    expect(f.directory.fetch).not.toHaveBeenCalled();
    expect(f.providerFetch).not.toHaveBeenCalled();
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(f.thread.send).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each(["gateway delivery", "startup scan", "pinned admission"])("excludes a staff opener during %s", async source => {
    const error = captureLog("error");
    const log = captureLog("log");
    const f = await fixture({ allowlist: source === "pinned admission" });
    const staffOpener = member(customerId);
    staffOpener.roles.cache.set(ticketStaffRoleId, true);
    f.directory.fetch.mockResolvedValueOnce(staffOpener);
    const opening = f.opener();
    const message = f.message({ id: customerId, bot: false }, question);

    if (source === "gateway delivery") {
      f.observer.channelCreated(f.parent);
      await expect(f.observer.receive(opening)).resolves.toBe("ignored");
    } else if (source === "pinned admission") {
      await expect(f.observer.admitExisting(f.parent, [opening])).resolves.toBe(false);
    } else {
      f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, message], hasDraftThread: false });
      await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    }
    await expect(f.observer.receive(message)).resolves.toBe("ignored");
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "skipped", reason: "staff opener"
    }));
    expect(log).not.toHaveBeenCalled();
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
  });

  it("drafts a later customer message in the same private review thread after staff replies", async () => {
    const turn = [mockCall("get_my_server_status"), mockCall("search_support_knowledge", { query: "server status" }), mockText(draft)];
    const f = await fixture({ model: new MockLanguageModelV4({ doGenerate: [...turn, ...turn] }) });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    await expect(f.started()).resolves.toBe("");

    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, "I am looking into this."))).resolves.toBe("ignored");
    const followUp = "Can you check my server status again?";
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, followUp))).resolves.toBe("drafted");

    expect(f.parent.threads.create).toHaveBeenCalledExactlyOnceWith({
      name: "Support draft review", type: ChannelType.PrivateThread, invitable: false
    });
    expect(f.thread.members.add).toHaveBeenCalledExactlyOnceWith(staffId);
    expect(f.thread.send).toHaveBeenCalledTimes(2);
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
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^Draft ([0-9a-f-]+)/.exec(f.thread.send.mock.calls[0]![0].content)![1]!;

    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, "I am looking into this."))).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toHaveLength(3);
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.deleteMessage).not.toHaveBeenCalled();
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("reviewed");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("backfills the latest unanswered customer message at startup (earlier staff reply: %s)", async withStaffReply => {
    const f = await fixture();
    const opening = f.opener();
    const older = f.message({ id: customerId, bot: false }, "I need help with my server.");
    const reply = f.message({ id: staffId, bot: false }, "I am looking into this.");
    const latest = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, older, ...(withStaffReply ? [reply] : []), latest], hasDraftThread: false });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(true);
    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    await expect(f.observer.receive(latest)).resolves.toBe("ignored");
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(await f.history()).toMatchObject([{ role: "user", content: question }, { role: "assistant" }]);
    await expect(f.started()).resolves.toBe("");
  });

  it("logs and skips an embed-less ticket during startup", async () => {
    const error = captureLog("error");
    const f = await fixture();
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [customer], hasDraftThread: false });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: null, source: "embed", outcome: "skipped", reason: "no opening embed"
    }));
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
  });

  it.each(["review thread", "closure embed", "revoked permissions", "no customer message"])(
    "skips startup replay with %s", async reason => {
      const f = await fixture();
      const opening = f.opener();
      const customer = f.message({ id: customerId, bot: false }, question);
      const messages: Array<Parameters<typeof f.observer.receive>[0]> = reason === "no customer message" ? [opening] : [opening, customer];
      if (reason === "closure embed") messages.push(f.closure());
      if (reason === "revoked permissions") f.parent.permissionOverwrites.cache.delete(customerId);
      f.readBacklog.mockResolvedValue({ channel: f.parent, messages, hasDraftThread: reason === "review thread" });

      await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
      if (["review thread", "closure embed"].includes(reason)) {
        await expect(f.observer.receive(customer)).resolves.toBe("ignored");
      }
      expect(f.model.doGenerateCalls).toEqual([]);
      expect(f.parent.threads.create).not.toHaveBeenCalled();
    }
  );

  it.each(["saved history", "prior attempt"])("skips startup replay after %s even without a review thread", async reason => {
    const f = await fixture();
    if (reason === "saved history") await f.seedHistory();
    else await f.seedStarted();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], hasDraftThread: false });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    await expect(f.observer.receive(customer)).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
  });

  it("admits a staff-answered ticket at startup and waits for a new customer message", async () => {
    const log = captureLog("log");
    const f = await fixture();
    const opening = f.opener();
    const answered = f.message({ id: customerId, bot: false }, "I need help with my server.");
    const reply = f.message({ id: staffId, bot: false }, "I have checked this for you.");
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, answered, reply], hasDraftThread: false });

    await expect(f.observer.scanExisting(f.parent)).resolves.toBe(false);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_admission", channelId, openerId: customerId, source: "embed", outcome: "admitted"
    }));
    await expect(f.observer.receive(answered)).resolves.toBe("ignored");
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    await expect(f.started()).rejects.toMatchObject({ code: "ENOENT" });

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("shares a single admission and agent turn between startup and gateway delivery", async () => {
    const f = await fixture();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], hasDraftThread: false });

    await expect(Promise.all([
      f.observer.scanExisting(f.parent), f.observer.receive(customer), f.observer.scanExisting(f.parent)
    ])).resolves.toEqual([true, "ignored", false]);
    expect(f.model.doGenerateCalls).toHaveLength(3);
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.thread.send).toHaveBeenCalledOnce();
  });

  it("suppresses startup replay when staff replies during the history read and drafts the next customer message", async () => {
    const f = await fixture();
    const opening = f.opener();
    const customer = f.message({ id: customerId, bot: false }, question);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof f.readBacklog>>>();
    f.readBacklog.mockReturnValueOnce(pending.promise);
    const scan = f.observer.scanExisting(f.parent);
    const reply = f.observer.receive(f.message({ id: staffId, bot: false }, "I am handling this."));
    pending.resolve({ channel: f.parent, messages: [opening, customer], hasDraftThread: false });

    await expect(Promise.all([scan, reply])).resolves.toEqual([false, "ignored"]);
    expect(f.model.doGenerateCalls).toEqual([]);
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.readBacklog).toHaveBeenCalledOnce();
    expect(f.thread.send).toHaveBeenCalledOnce();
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
    f.readBacklog.mockResolvedValue({ channel: f.parent, messages: [opening, customer], hasDraftThread: false });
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
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^Draft ([0-9a-f-]+)/.exec(f.thread.send.mock.calls[0]![0].content)![1]!;

    if (cause === "closure embed") await f.observer.receive(f.closure());
    if (cause === "channel deletion") await f.observer.channelDeleted(channelId);
    if (cause === "category move") await f.observer.channelUpdated({ ...f.parent, parentId: guestId });
    if (cause === "lost send permission") {
      f.parent.permissionOverwrites.cache.set(customerId, { allow: { has: permission => permission === PermissionFlagsBits.ViewChannel } });
      await f.observer.channelUpdated(f.parent);
    }

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, "Any update?"))).resolves.toBe("ignored");
    await expect(f.observer.receive(f.message({ id: staffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("ignored");
    expect(f.deleteMessage).toHaveBeenCalledOnce();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("rechecks the staff role and stores only verdict metadata for concurrent reviews", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const id = /^Draft ([0-9a-f-]+)/.exec(f.thread.send.mock.calls[0]![0].content)![1]!;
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
    const f = await fixture();
    vi.useFakeTimers();
    f.parent.name = "ordinary-channel";
    const ownerMessage = f.message({ id: customerId, bot: false }, question);
    f.observer.channelCreated({ ...f.parent, parentId: guestId });
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(ownerMessage)).resolves.toBe("ignored");
    f.observer.channelCreated(f.parent);
    await f.observer.receive({ ...f.opener(), author: { id: guestId, bot: true } });
    await f.observer.receive({ ...f.opener(), webhookId: guestId });
    await f.observer.receive({ ...f.opener(), mentions: { users: new Set([customerId, guestId]) } });
    await expect(f.observer.receive(ownerMessage)).resolves.toBe("ignored");
    await vi.advanceTimersByTimeAsync(30_001);
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(ownerMessage)).resolves.toBe("ignored");
    expect(f.providerFetch).not.toHaveBeenCalled();
  });

  it("rejects an embed's unowned service, and denies customer delivery and mutations through Core", async () => {
    const f = await fixture();
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener("99"));
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    const headers = { authorization: "Bearer " + f.setup.tokens.issue({ guildId, channelId, discordUserId: customerId }) };
    const app = f.observer.app;
    expect((await app.inject({ headers, url: "/v1/me/servers/whmcs-service:99/status" })).statusCode).toBe(404);
    expect((await app.inject({ headers, method: "POST", url: "/v1/me/servers/whmcs-service:41/restart", payload: {} })).statusCode).toBe(403);
    expect((await app.inject({ headers, method: "POST", url: "/v1/me/handoff", payload: {
      summary: "Synthetic handoff", reason: "Test", attemptedSteps: []
    } })).statusCode).toBe(403);
    expect(f.panelCalls()).toEqual([]);
    expect(f.thread.send.mock.calls[0]![0].content).not.toContain("running");
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("can draft from shared KB when WHMCS cannot link the customer", async () => {
    const model = new MockLanguageModelV4({ doGenerate: [
      mockCall("search_support_knowledge", { query: "server status" }), mockText(documentation + " [P1]")
    ] });
    const f = await fixture({ model, linked: false });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, "How do I check server status in the panel?"))).resolves.toBe("drafted");
    expect(f.thread.send.mock.calls[0]![0].content).toContain(documentation);
    expect(f.panelCalls()).toEqual([]);
    expect(f.providerFetch).toHaveBeenCalledOnce();
  });

  it.each(["closure", "gateway loss"])("admits a listed existing channel and discards pending drafts on %s", async cause => {
    const f = await fixture({ allowlist: true });
    await expect(f.observer.admitExisting(f.parent, [f.opener()])).resolves.toBe(true);
    const message = f.message({ id: customerId, bot: false }, question);
    await expect(f.observer.receive(message)).resolves.toBe("drafted");
    const id = /^Draft ([0-9a-f-]+)/.exec(f.thread.send.mock.calls[0]![0].content)![1]!;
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

  it("logs pending delivery for two saved handoff replies like 8206 while reviewer lookup waits", async () => {
    const log = captureLog("log");
    const error = captureLog("error");
    const search = mockCall("search_support_knowledge", { query: "VPS network outage" });
    const handoff = mockText("STAFF_HANDOFF");
    const model = new MockLanguageModelV4({ doGenerate: [search, handoff, search, handoff] });
    const f = await fixture({ model });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    log.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const prompt = "VPS 外部網路不通，網卡和預設路由正常。";
    const message = f.message({ id: customerId, bot: false }, prompt);
    const history = [];
    for (let turn = 0; turn < 2; turn++) {
      const listingStarted = Promise.withResolvers<void>();
      const reviewers = Promise.withResolvers<Awaited<ReturnType<typeof f.directory.list>>>();
      f.directory.list.mockImplementationOnce(() => {
        listingStarted.resolve();
        return reviewers.promise;
      });
      const receive = f.observer.receive({ ...message, id: (BigInt(message.id) + BigInt(turn)).toString() });
      const failed = expect(receive).rejects.toThrow("Private draft thread unavailable");
      try {
        await listingStarted.promise;
        history.push({ role: "user", content: prompt },
          { role: "assistant", content: "我不知道，現有資料不足以確認答案，需要人工客服協助。" });
        expect(await f.history()).toEqual(history);
        expect(f.parent.threads.create).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(log).toHaveBeenCalledTimes(turn + 1);
        expect(log).toHaveBeenLastCalledWith(JSON.stringify({
          event: "shadow_draft", channelId, outcome: "pending", stage: "openThread"
        }));
        expect(error).toHaveBeenCalledTimes(turn);
      } finally {
        reviewers.resolve(new Map());
        await failed;
      }
    }
    expect(error).toHaveBeenCalledTimes(2);
    expect(f.parent.send).not.toHaveBeenCalled();
  });

  it("logs when the thread cannot be opened because there are no eligible reviewers", async () => {
    const log = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.setReviewer(false);

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).rejects.toThrow("Private draft thread unavailable");
    expect(f.parent.threads.create).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.reviewers", error: "No eligible staff reviewers found"
    }));
  });

  it("logs a 50001 reviewer invite and delivers the draft to the remaining reviewer", async () => {
    const error = captureLog("error");
    const log = captureLog("log");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    log.mockClear();
    f.setReviewer(true, secondStaffId);
    f.reviewerPermissions.set(secondStaffId, new Set([PermissionFlagsBits.ViewChannel]));
    const code = RESTJSONErrorCodes.MissingAccess;
    const failure = new DiscordAPIError({ code, message: `Synthetic error containing ${customerId} and ${question}` }, code, 403,
      "PUT", `https://discord.example.invalid/channels/${threadId}/thread-members/${staffId}`,
      { body: undefined, files: undefined });
    f.thread.members.add.mockRejectedValueOnce(failure);

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.thread.members.add.mock.calls).toEqual([[staffId], [secondStaffId]]);
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.addReviewers",
      error: "Discord API error 50001 (MissingAccess)", reviewerId: staffId
    }));
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "drafted", stage: "publish"
    }));
    const payload = f.thread.send.mock.calls[0]![0];
    expect(payload.content).toContain(documentation);
    const id = /^Draft ([0-9a-f-]+)/.exec(payload.content)![1]!;
    await expect(f.observer.receive(f.message({ id: secondStaffId, bot: false }, `!draft ${id} accept`, f.thread))).resolves.toBe("reviewed");
  });

  it("skips a staff member without parent channel access and invites the eligible reviewer", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.reviewerPermissions.delete(staffId);
    f.setReviewer(true, secondStaffId);
    f.reviewerPermissions.set(secondStaffId, new Set([PermissionFlagsBits.ViewChannel]));

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.thread.members.add).toHaveBeenCalledExactlyOnceWith(secondStaffId);
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.reviewers",
      error: "Staff reviewer cannot view the ticket channel", reviewerId: staffId
    }));
  });

  it("keeps the thread empty when no staff member can see it after the invites", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.thread.members.add.mockRejectedValueOnce(new Error("Synthetic network failure"));

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).rejects.toThrow("Private draft thread unavailable");
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.thread.send).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenLastCalledWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.reviewers",
      error: "No verified staff reviewers can view the private thread"
    }));
  });

  it("publishes after an invite failure when a verified staff moderator can view the private thread", async () => {
    const error = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    f.reviewerPermissions.get(staffId)!.add(PermissionFlagsBits.ManageThreads);
    f.thread.members.add.mockRejectedValueOnce(new Error("Synthetic network failure"));

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).resolves.toBe("drafted");
    expect(f.thread.delete).not.toHaveBeenCalled();
    expect(f.thread.send).toHaveBeenCalledOnce();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "openThread.addReviewers",
      error: "Could not invite staff reviewer", reviewerId: staffId
    }));
  });

  it("logs a safe message for Discord publish errors that contain private response and request data", async () => {
    const log = captureLog("error");
    const f = await fixture({ allowlist: true });
    await f.observer.admitExisting(f.parent, [f.opener()]);
    const code = RESTJSONErrorCodes.MissingPermissions;
    const failure = new DiscordAPIError({ code, message: `Synthetic error containing ${customerId} and ${question}` }, code, 403,
      "POST", "https://discord.example.invalid/synthetic-token", { body: { content: draft }, files: undefined });
    f.thread.send.mockRejectedValueOnce(failure);

    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).rejects.toBe(failure);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.send", error: "Discord API error 50013 (MissingPermissions)"
    }));
  });

  it("withholds publication if the 60-second context expires during thread setup", async () => {
    const log = captureLog("error");
    const f = await fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    f.observer.channelCreated(f.parent);
    await f.observer.receive(f.opener());
    f.parent.threads.create.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 60_000);
      return Promise.resolve(f.thread);
    });
    await expect(f.observer.receive(f.message({ id: customerId, bot: false }, question))).rejects.toThrow(/expired trusted ticket context/);
    expect(f.thread.send).not.toHaveBeenCalled();
    expect(f.parent.send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      event: "shadow_draft", channelId, outcome: "failed", stage: "publish.assertCurrent", error: "Invalid or expired trusted ticket context"
    }));
  });
});
