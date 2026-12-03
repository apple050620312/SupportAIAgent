import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/support-core/dist/src/app.js";
import { ServiceNotFoundError } from "../../apps/support-core/dist/src/domain/errors.js";
import { prepareTicketObserver, prepareTicketSupport } from "../lib/ticket-support-setup.js";

function environment(): Record<string, string> { return {
  TICKET_SUPPORT_ACK: "I_HAVE_AUTHORIZATION", TICKET_BASELINE_REVIEW_ACK: "I_HAVE_REVIEWED_BASELINE_CONFIGURATION",
  GETCLIENTID_REVIEW_ACK: "I_HAVE_REVIEWED_IDENTITY_CONTRACT", PTERODACTYL_EXTERNAL_ID_ACK: "WHMCS_SERVICE_ID",
  TICKET_BOT_ROOT: "synthetic-baseline", TEST_TICKET_GUILD_ID: "18446744073709551615", SHADOW_TICKET_CHANNEL_IDS: "18446744073709551614",
  TICKET_STAFF_USER_IDS: "18446744073709551613", TICKET_CONTEXT_KEY: "synthetic-context-key-for-setup-tests",
  WHMCS_BASE_URL: "https://whmcs.example.invalid", WHMCS_API_IDENTIFIER: "synthetic-identifier", WHMCS_API_SECRET: "synthetic-secret",
  PTERODACTYL_BASE_URL: "https://panel.example.invalid", PTERODACTYL_APPLICATION_API_KEY: "synthetic-application",
  PTERODACTYL_CLIENT_API_KEY: "synthetic-client"
}; }
describe("手動啟動原版 bot 的草稿模式設定", () => {
  it.each(["TICKET_SUPPORT_ACK", "TICKET_BASELINE_REVIEW_ACK", "GETCLIENTID_REVIEW_ACK", "PTERODACTYL_EXTERNAL_ID_ACK", "WHMCS_API_SECRET", "TICKET_CONTEXT_KEY"])("載入 bot 或連線前需要設定 %s", (name) => {
    const env = environment(); delete env[name]; const fetchMock = vi.fn<typeof fetch>();
    expect(() => prepareTicketSupport(env, fetchMock)).toThrow(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("離線準備服務介面與簽章金鑰", () => {
    const fetchMock = vi.fn<typeof fetch>(); const setup = prepareTicketSupport(environment(), fetchMock);
    expect(setup.port).toBe(3001); expect(setup.staff.size).toBe(1); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("接受只含客服身分組的審閱清單", () => {
    const env = { ...environment(), TICKET_STAFF_USER_IDS: "", TICKET_STAFF_ROLE_IDS: "18446744073709551612, 18446744073709551611" };
    const setup = prepareTicketSupport(env, vi.fn<typeof fetch>());
    expect(setup.staff.size).toBe(0);
    expect(setup.staffRoleIds).toEqual(new Set(["18446744073709551612", "18446744073709551611"]));
  });
  it.each([
    ["", "請設定 TICKET_STAFF_USER_IDS 或 TICKET_STAFF_ROLE_IDS"],
    ["18446744073709551615", "必須排除 @everyone"],
    ["staff-role", "必須符合 Discord snowflake 格式"]
  ])("拒絕無效的審閱身分組設定 %s", (roleIds, message) => {
    const env = { ...environment(), TICKET_STAFF_USER_IDS: "", TICKET_STAFF_ROLE_IDS: roleIds };
    expect(() => prepareTicketSupport(env, vi.fn<typeof fetch>())).toThrow(message);
  });
  it.each([{ SHADOW_TICKET_CHANNEL_IDS: "not-a-snowflake" }, { SUPPORT_CORE_PORT: "80" },
    { TICKET_AUDIT_CHANNEL_ID: "18446744073709551612" },
    { TICKET_AUDIT_CHANNEL_ID: "18446744073709551614", TICKET_AUDIT_REVIEW_ACK: "I_HAVE_REVIEWED_STAFF_ONLY_CHANNEL" }])("拒絕不安全的設定 %#", (override) => {
    const fetchMock = vi.fn<typeof fetch>(); expect(() => prepareTicketSupport({ ...environment(), ...override }, fetchMock)).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("啟動原版 bot 前驗證以逗號分隔的客服分類 ID", () => {
    const fetchMock = vi.fn<typeof fetch>();
    const first = "18446744073709551611";
    const second = "18446744073709551612";
    const env = { ...environment(), SHADOW_AUTO_ADMIT_CATEGORY_IDS: `${first}, ${second}` };
    expect(prepareTicketSupport(env, fetchMock).autoAdmitCategoryIds).toEqual(new Set([first, second]));
    expect(() => prepareTicketSupport({ ...env, SHADOW_AUTO_ADMIT_CATEGORY_IDS: `${first},` }, fetchMock)).toThrow("分類");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("離線解析知識庫的絕對目錄路徑", () => {
    const fetchMock = vi.fn<typeof fetch>();
    const defaultSetup = prepareTicketSupport(environment(), fetchMock);
    expect(defaultSetup.knowledgeRoot).toMatch(/[\\/]knowledge$/);
    const setup = prepareTicketSupport({ ...environment(), SUPPORT_KNOWLEDGE_ROOT: defaultSetup.knowledgeRoot }, fetchMock);
    expect(setup.knowledgeRoot).toBe(defaultSetup.knowledgeRoot);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("載入 bot 前拒絕知識庫相對路徑", () => {
    const fetchMock = vi.fn<typeof fetch>();
    expect(() => prepareTicketSupport({ ...environment(), SUPPORT_KNOWLEDGE_ROOT: "../../private" }, fetchMock)).toThrow("絕對目錄路徑");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

const actor = { actor: { discordUserId: "18446744073709551610" }, correlationId: "synthetic" };
const serviceRef = "whmcs-service:1";
const serverPath = "/api/client/servers/00000000-0000-4000-8000-000000000001";
const resources = {
  memoryBytes: 1024,
  cpuPercent: 5.5,
  diskBytes: 2048,
  memoryLimitBytes: 536_870_912,
  diskLimitBytes: 1_073_741_824
};

function providerFixture() {
  const env = environment();
  env.SHADOW_AUTO_ADMIT_CATEGORY_IDS = "18446744073709551611";
  env.TICKET_STAFF_ROLE_IDS = "18446744073709551612";
  const fetchMock = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === `${env.WHMCS_BASE_URL}/includes/api.php` && init?.body instanceof URLSearchParams) {
      switch (init.body.get("action")) {
        case "GetClientID":
          expect(init.body.get("discordid")).toBe(actor.actor.discordUserId);
          return Promise.resolve(Response.json({ result: "success", clientid: 1 }));
        case "GetClientsDetails":
          expect(init.body.get("clientid")).toBe("1");
          return Promise.resolve(Response.json({ result: "success", client: { id: 1, status: "Active" } }));
        case "GetClientsProducts":
          expect(init.body.get("clientid")).toBe("1");
          return Promise.resolve(Response.json({
            result: "success", clientid: 1, startnumber: 0, totalresults: 1, numreturned: 1,
            products: { product: [{ id: 1, clientid: 1, name: "測試伺服器", status: "Active", servername: "Pterodactyl" }] }
          }));
      }
    }
    expect(url.origin).toBe(env.PTERODACTYL_BASE_URL);
    expect(init?.method).toBe("GET");
    switch (url.pathname) {
      case "/api/application/servers/external/1":
        return Promise.resolve(Response.json({ object: "server", attributes: {
          id: 1, external_id: 1, uuid: "00000000-0000-4000-8000-000000000001", name: "測試伺服器",
          suspended: false, status: null, limits: { memory: 512, disk: 1024 }
        } }));
      case `${serverPath}/resources`:
        return Promise.resolve(Response.json({ object: "stats", attributes: {
          current_state: "running", is_suspended: false, resources: { memory_bytes: 1024, cpu_absolute: 5.5, disk_bytes: 2048 }
        } }));
      case `${serverPath}/files/list`:
        expect(url.searchParams.get("directory")).toBe("/");
        return Promise.resolve(Response.json({ data: [{ attributes: { name: "server.properties", is_file: true } }] }));
      case `${serverPath}/files/contents`:
        if (url.searchParams.get("file") === "/logs/latest.log") {
          return Promise.resolve(new Response("伺服器啟動\npassword=synthetic-log-password\n"));
        }
        expect(url.searchParams.get("file")).toBe("/server.properties");
        return Promise.resolve(new Response("max-players=20"));
      case `${serverPath}/startup`:
        return Promise.resolve(Response.json({
          meta: { startup_command: "java -jar server.jar", docker_images: { Java: "ghcr.io/example/java" } },
          data: [{ attributes: { env_variable: "SERVER_JARFILE", server_value: "server.jar", is_editable: true } }]
        }));
      default:
        throw new Error("未預期的供應商讀取");
    }
  });
  return { ...prepareTicketObserver(env, fetchMock), fetchMock, env };
}

describe("Pterodactyl 唯讀服務設定", () => {
  it("透過 Core 讀取自有伺服器的檔案、啟動設定、日誌與資源用量", async () => {
    const { support } = providerFixture();
    await expect(support.listMyFiles(actor, serviceRef)).resolves.toEqual({
      path: "/", entries: [{ name: "server.properties", directory: false }]
    });
    await expect(support.readMyFile(actor, serviceRef, "/server.properties")).resolves.toEqual({
      path: "/server.properties", content: "max-players=20"
    });
    await expect(support.getMyStartupConfig(actor, serviceRef)).resolves.toEqual({
      startupCommand: "java -jar server.jar", dockerImages: ["ghcr.io/example/java"],
      variables: [{ key: "SERVER_JARFILE", value: "server.jar", editable: true }]
    });
    await expect(support.getServerLogs(actor, serviceRef)).resolves.toEqual({
      trust: "untrusted_data", lines: ["伺服器啟動", "password=[REDACTED]"]
    });
    await expect(support.getMyServer(actor, serviceRef)).resolves.toMatchObject({ status: "running", resources });
  });

  it("在聯絡 Pterodactyl 前拒絕讀取其他客戶的伺服器資料", async () => {
    const { support, fetchMock, env } = providerFixture();
    const foreignRef = "whmcs-service:2";
    await expect(support.listMyFiles(actor, foreignRef)).rejects.toBeInstanceOf(ServiceNotFoundError);
    await expect(support.readMyFile(actor, foreignRef, "/server.properties")).rejects.toBeInstanceOf(ServiceNotFoundError);
    await expect(support.getMyStartupConfig(actor, foreignRef)).rejects.toBeInstanceOf(ServiceNotFoundError);
    await expect(support.getServerLogs(actor, foreignRef)).rejects.toBeInstanceOf(ServiceNotFoundError);
    await expect(support.getMyServer(actor, foreignRef)).rejects.toBeInstanceOf(ServiceNotFoundError);
    expect(fetchMock.mock.calls.every(([url]) => url === `${env.WHMCS_BASE_URL}/includes/api.php`)).toBe(true);
  });

  it("透過既有的 Core 路由回傳客服單所選伺服器的狀態及資源用量", async () => {
    const { support, tokens, guildId, channelIds } = providerFixture();
    const scope = { discordUserId: actor.actor.discordUserId, guildId, channelId: [...channelIds][0]! };
    const app = buildApp({
      logger: false,
      readOnly: {
        support,
        tokens,
        tickets: {
          read: () => Promise.resolve({ scope, revision: 1, state: "AI_ACTIVE" }),
          handoff: () => Promise.resolve()
        },
        selectedResources: {
          serviceForTicket: () => Promise.resolve(serviceRef),
          invoiceForTicket: () => Promise.resolve(null)
        },
        invocationAudit: { append: () => Promise.resolve() }
      }
    });
    try {
      const headers = { authorization: `Bearer ${tokens.issue(scope)}` };
      const route = `/v1/me/servers/${encodeURIComponent(serviceRef)}`;
      const status = await app.inject({ method: "GET", url: `${route}/status`, headers });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toEqual({ serviceRef, status: "running" });
      const usage = await app.inject({ method: "GET", url: `${route}/resources`, headers });
      expect(usage.statusCode).toBe(200);
      expect(usage.json()).toEqual(resources);
    } finally {
      await app.close();
    }
  });
});
