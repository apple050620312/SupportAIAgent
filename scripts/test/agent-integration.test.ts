import { describe, expect, it } from "vitest";
import { ToolFailure } from "@support-ai-agent/agent";
import type { GameServer, HostingService, MutationOperation } from "@support-ai-agent/contracts";
import { AgentStore } from "@support-ai-agent/store";
import { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import { MutationNotAllowedError, UpstreamUnavailableError, upstreamDiagnostic } from "../../apps/support-core/dist/src/domain/errors.js";
import { coreActionExecutor, validateActionParams, customerToolsFor, failureCause, mutationFor, publicFailure, stripDocImages } from "../lib/agent-services.js";
import { chunkText, isClosedNotice, parseOpening } from "../lib/discord-agent.js";
import { PUBLIC_CASUAL_PROBABILITY, isHostingQuestion, publicMention } from "../lib/public-agent.js";

const CUSTOMER = "123456789012345678";
const OTHER = "223456789012345678";
function service(id: number, owner: string, extra: Partial<HostingService> = {}): HostingService {
  return { serviceRef: `whmcs-service:${id}`, customerRef: owner, displayName: `服務 ${id}`, status: "active", runtimeProvider: "pterodactyl", ...extra };
}

function fakeSupport(services: HostingService[]) {
  const executed: string[] = [];
  const support = new HostingSupportService({
    identityResolver: { resolveActor: ({ actor }) => Promise.resolve(actor.discordUserId === CUSTOMER ? { customerRef: "client:1" }
      : actor.discordUserId === OTHER ? { customerRef: "client:2" } : null) },
    hostingServices: {
      listForCustomer: customer => Promise.resolve(services.filter(item => item.customerRef === customer.customerRef)),
      findByReference: ref => Promise.resolve(services.find(item => item.serviceRef === ref) ?? null)
    },
    gameServers: { findForOwnedService: owned => Promise.resolve<GameServer>({ serverRef: `srv-${owned.serviceRef}`, serviceRef: owned.serviceRef,
      displayName: owned.displayName, status: "running", resources: { memoryBytes: 512 * 1_048_576, cpuPercent: 12.4, diskBytes: 1_048_576 } }) },
    logs: { read: () => Promise.resolve({ trust: "untrusted_data" as const, lines: ["[Server] Done (3.2s)!"] }) },
    gameServerMutations: {
      restart: server => { executed.push(`restart:${server.serviceRef}`); return Promise.resolve(); },
      execute: (operation: MutationOperation) => { executed.push(operation.operation); return Promise.resolve(); }
    }
  });
  return { support, executed };
}

function ticketIn(store: AgentStore, customerId = CUSTOMER, serviceRef: string | null = null) {
  return store.openTicket({ channelId: "c1", guildId: "g1", customerId, mode: "live", serviceRef });
}

describe("客戶帳戶工具", () => {
  it("只有一個遊戲伺服器時自動選定並寫回客服單", async () => {
    const store = new AgentStore(":memory:");
    const { support } = fakeSupport([service(1, "client:1"), service(9, "client:2")]);
    const tools = customerToolsFor(ticketIn(store), support, store);
    expect(await tools.getServerStatus()).toMatchObject({ serviceRef: "whmcs-service:1", status: "running" });
    expect(store.getTicket("c1")?.serviceRef).toBe("whmcs-service:1");
    // 查看日誌前要先取得客戶授權。
    await expect(tools.getServerLogs()).rejects.toThrow(/request_server_access/u);
    store.updateTicket("c1", { permissionMode: "declined" });
    await expect(tools.getServerLogs()).rejects.toThrow(/不同意/u);
    store.updateTicket("c1", { permissionMode: "read_only" });
    expect(await tools.getServerLogs()).toContain("Done");
  });

  it("多個伺服器時要求先選定，選定後可以查詢", async () => {
    const store = new AgentStore(":memory:");
    const { support } = fakeSupport([service(1, "client:1"), service(2, "client:1")]);
    const tools = customerToolsFor(ticketIn(store), support, store);
    await expect(tools.getServerStatus()).rejects.toThrow(/多個伺服器/u);
    await tools.selectService("whmcs-service:2");
    expect(await tools.getServerResources()).toMatchObject({ memoryMB: 512, cpuPercent: 12 });
  });

  it("模型指定別人的服務時被 Core 拒絕", async () => {
    const store = new AgentStore(":memory:");
    const { support } = fakeSupport([service(1, "client:1"), service(9, "client:2")]);
    const tools = customerToolsFor(ticketIn(store), support, store);
    await expect(tools.selectService("whmcs-service:9")).rejects.toThrow(/不屬於這位客戶/u);
    await expect(tools.getServerLogs("whmcs-service:9")).rejects.toBeInstanceOf(ToolFailure);
    expect(store.getTicket("c1")?.serviceRef).toBeNull();
  });

  it("未綁定的 Discord 帳號回傳可以告訴客戶的說明", async () => {
    const store = new AgentStore(":memory:");
    const { support } = fakeSupport([]);
    const tools = customerToolsFor(ticketIn(store, "999999999999999999"), support, store);
    await expect(tools.listServices()).rejects.toThrow(/尚未綁定/u);
    expect(publicFailure(new Error("secret")).publicMessage).not.toContain("secret");
  });

  it("排查紀錄只挑安全的失敗原因欄位", () => {
    const upstream = Object.assign(new Error("secret body"), { name: "WhmcsIdentityResolutionError", reason: "response",
      diagnostic: { result: "error", errorCode: "secret value with spaces" } });
    const failure = new UpstreamUnavailableError("客戶身分介接器", upstreamDiagnostic(upstream));
    expect(failure).not.toHaveProperty("cause");
    expect(failureCause(failure)).toEqual({ name: "WhmcsIdentityResolutionError", reason: "response", result: "error" });
    expect(failureCause(new Error("x"))).toBeUndefined();
  });

  it("檔案路徑不存在、檔案太大、伺服器已在啟動中都給具體說明，不說成系統故障（客服單 8266）", () => {
    const missing = new UpstreamUnavailableError("遊戲伺服器檔案介接器", { name: "ProviderReadError", reason: "http", httpStatus: 500 });
    expect(publicFailure(missing).publicMessage).toContain("路徑或名稱打錯");
    const big = new UpstreamUnavailableError("遊戲伺服器檔案介接器", { name: "ProviderReadError", reason: "response" });
    expect(publicFailure(big).publicMessage).toContain("檔案超過 256 KB");
    // 其他介接器的 500 仍是系統故障。
    const whmcs = new UpstreamUnavailableError("客戶身分介接器", { name: "ProviderReadError", reason: "http", httpStatus: 500 });
    expect(publicFailure(whmcs).publicMessage).toContain("暫時無法連線");
    expect(publicFailure(new MutationNotAllowedError("starting")).publicMessage).toContain("不需要再開機");
    expect(publicFailure(new MutationNotAllowedError("offline")).publicMessage).toContain("不能重啟");
    expect(publicFailure(new MutationNotAllowedError()).publicMessage).toContain("目前的狀態不允許");
  });
});

describe("操作執行", () => {
  it("把代理的操作轉成型別化的 Core 操作，缺參數時拒絕", () => {
    const base = { id: "a", channelId: "c1", serviceRef: "whmcs-service:1", risk: "high" as const, reason: "", status: "approved" as const,
      ticketRevision: 0, decidedBy: null, result: null, createdAt: 0, updatedAt: 0 };
    expect(mutationFor({ ...base, kind: "restart", params: {} })).toEqual({ special: "restart" });
    expect(mutationFor({ ...base, kind: "accept_order", params: { orderId: "12" } })).toEqual({ special: "accept_order", orderId: "12" });
    expect(mutationFor({ ...base, kind: "delete_files", params: { root: "/plugins", files: '["a.jar","b.jar"]' } }))
      .toEqual({ operation: "delete_files", serviceRef: "whmcs-service:1", root: "/plugins", files: ["a.jar", "b.jar"] });
    expect(mutationFor({ ...base, kind: "restore_backup", params: { backup: "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b", truncate: "false" } }))
      .toMatchObject({ operation: "restore_backup", truncate: false });
    expect(() => mutationFor({ ...base, kind: "delete_files", params: { root: "/", files: "../etc/passwd" } })).toThrow();
    expect(validateActionParams("send_command", { command: "whitelist add Steve" })).toBeNull();
    // 參數不能偷換操作種類或服務；目錄外的操作（例如停權）一律拒絕。
    expect(() => mutationFor({ ...base, kind: "send_command", params: { command: "x", operation: "suspend" } })).toThrow(/operation/u);
    expect(() => mutationFor({ ...base, kind: "send_command", params: { command: "x", serviceRef: "whmcs-service:9" } })).toThrow(/serviceRef/u);
    expect(() => mutationFor({ ...base, kind: "suspend", params: {} })).toThrow();
    expect(validateActionParams("pull_file", { url: "http://x.example/a.jar", directory: "/plugins" })).toMatch(/url/u);
    expect(validateActionParams("accept_order", { orderId: "abc" })).toMatch(/orderId/u);
    expect(mutationFor({ ...base, kind: "stop", params: {} })).toEqual({ operation: "power", serviceRef: "whmcs-service:1", action: "stop" });
    expect(mutationFor({ ...base, kind: "update_docker_image", params: { image: "ghcr.io/java:21" } }))
      .toEqual({ operation: "update_docker_image", serviceRef: "whmcs-service:1", image: "ghcr.io/java:21" });
    expect(() => mutationFor({ ...base, kind: "write_file", params: { path: "/a" } })).toThrow(/content/u);
  });

  it("執行前核對歸屬，不能操作別人的伺服器", async () => {
    const store = new AgentStore(":memory:");
    const { support, executed } = fakeSupport([service(1, "client:1"), service(9, "client:2")]);
    const executor = coreActionExecutor(support);
    const ticket = ticketIn(store);
    const action = (serviceRef: string, kind: string) => store.createAction({ channelId: "c1", kind, serviceRef, params: {}, risk: "high",
      reason: "", status: "approved", ticketRevision: 0 });
    expect(await executor.execute(ticket, action("whmcs-service:1", "reinstall"))).toContain("running");
    await expect(executor.execute(ticket, action("whmcs-service:9", "reinstall"))).rejects.toThrow();
    expect(executed).toEqual(["reinstall"]);
  });

  it("操作成功後讀狀態失敗（例如重新安裝中），仍回報操作完成", async () => {
    const store = new AgentStore(":memory:");
    const { support, executed } = fakeSupport([service(1, "client:1")]);
    // 重新安裝送出之後，面板在安裝期間拒絕查詢伺服器。
    const flaky = Object.create(support) as typeof support;
    flaky.getMyServer = (...args: Parameters<typeof support.getMyServer>) =>
      executed.length ? Promise.reject(new Error("409 server is installing")) : support.getMyServer(...args);
    const action = store.createAction({ channelId: "c1", kind: "reinstall", serviceRef: "whmcs-service:1", params: {}, risk: "high",
      reason: "", status: "approved", ticketRevision: 0 });
    const result = await coreActionExecutor(flaky).execute(ticketIn(store), action);
    expect(executed).toEqual(["reinstall"]);
    expect(result).toContain("完成");
    expect(result).toContain("重新安裝進行中");
  });
});

describe("Discord 介接", () => {
  const bot = "1484835764184547368";
  const opener = (overrides: object = {}) => ({
    author: { id: bot, bot: true }, webhookId: null,
    embeds: [{ title: "🔔．售後服務 - 伺服器問題", url: null }, { title: "#42 - Minecraft 4GB", url: "https://billing.example.com/admin/clientsservices.php?id=42" }],
    mentions: { users: new Map([[CUSTOMER, {}]]) }, ...overrides
  });

  it("解析開單訊息的客戶、分類與服務", () => {
    expect(parseOpening(opener(), bot, new URL("https://billing.example.com/admin/clientsservices.php")))
      .toEqual({ customerId: CUSTOMER, categoryLabel: "售後服務 - 伺服器問題", serviceRef: "whmcs-service:42", serviceLabel: "Minecraft 4GB" });
  });

  it("開單訊息不發提及通知時，從內文取得客戶", () => {
    const silent = opener({ mentions: { users: new Map() }, content: `<@${CUSTOMER}>` });
    expect(parseOpening(silent, bot, null)?.customerId).toBe(CUSTOMER);
    expect(parseOpening(opener({ mentions: { users: new Map() }, content: `<@${CUSTOMER}> <@${OTHER}>` }), bot, null)).toBeNull();
  });

  it("拒絕偽造或不明確的開單訊息", () => {
    expect(parseOpening(opener({ author: { id: OTHER, bot: true } }), bot, null)).toBeNull();
    expect(parseOpening(opener({ mentions: { users: new Map([[CUSTOMER, {}], [OTHER, {}]]) } }), bot, null)).toBeNull();
    const elsewhere = opener({ embeds: [{ title: "🔔．售後服務 - 伺服器問題", url: null }, { title: "#42 - x", url: "https://evil.example.com/admin/clientsservices.php?id=42" }] });
    expect(parseOpening(elsewhere, bot, new URL("https://billing.example.com/admin/clientsservices.php"))?.serviceRef).toBeNull();
  });

  it("辨識關單通知", () => {
    expect(isClosedNotice({ ...opener(), embeds: [{ title: "🔒．客服單已關閉", url: null }] }, bot)).toBe(true);
  });

  it("長訊息依換行切段且不超過上限", () => {
    const text = Array.from({ length: 300 }, (_, index) => `第 ${index} 行內容`).join("\n");
    const chunks = chunkText(text, 500);
    expect(chunks.every(chunk => chunk.length <= 500)).toBe(true);
    expect(chunks.join("\n")).toBe(text);
  });
});

describe("公開頻道", () => {
  it("託管問題一定處理，閒聊只以低機率回應", () => {
    expect(isHostingQuestion("伺服器連不上怎麼辦")).toBe(true);
    expect(isHostingQuestion("今天天氣真好")).toBe(false);
    expect(PUBLIC_CASUAL_PROBABILITY).toBeLessThan(0.2);
  });
});

describe("文件知識", () => {
  it("移除圖片語法，只留文字", () => {
    expect(stripDocImages("步驟一\n![面板截圖](https://x/a.png)\n\n\n步驟二<img src=\"b.png\"/>")).toBe("步驟一\n\n步驟二");
  });
});

describe("公開頻道提及（2026-12-17）", () => {
  it("最多通知一個對話裡出現過的人，身分組與沒出現過的人都不通知", () => {
    const people = new Set(["111111111111111111", "222222222222222222"]);
    expect(publicMention("<@999999999999999999> 跟 <@222222222222222222> 還有 <@111111111111111111>", people)).toEqual(["222222222222222222"]);
    expect(publicMention("<@&333333333333333333> 請看", people)).toEqual([]);
    expect(publicMention("沒有提及", people)).toEqual([]);
  });
});
