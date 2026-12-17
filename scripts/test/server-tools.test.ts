import { randomUUID } from "node:crypto";
import { PterodactylGameServerProvider } from "@support-ai-agent/pterodactyl";
import { WhmcsAccountReader, WhmcsPermissionError } from "@support-ai-agent/whmcs";
import { describe, expect, it, vi } from "vitest";

const actor = { actor: { discordUserId: "100000000000000005" }, correlationId: "server-tools-test" };
const customer = { customerRef: "whmcs:91" };
const uuid = "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b";
const server = { serverRef: `pterodactyl:${uuid}`, serviceRef: "whmcs-service:5", displayName: "MC", status: "running" as const };

function whmcs(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("未預期的 WHMCS 請求"));
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  const reader = new WhmcsAccountReader({ baseUrl: "https://whmcs.example.invalid/", apiIdentifier: randomUUID(), apiSecret: randomUUID() }, fetchMock);
  const bodies = () => fetchMock.mock.calls.map(([, init]) => Object.fromEntries(init?.body as URLSearchParams));
  return { reader, bodies };
}

function panel(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("未預期的面板請求"));
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  const provider = new PterodactylGameServerProvider({ baseUrl: "https://panel.example.invalid", applicationApiKey: "ptla_x", clientApiKey: "ptlc_x",
    externalIdStrategy: "whmcs-service-id" }, fetchMock);
  return { provider, fetchMock };
}

describe("WHMCS 帳戶查詢", () => {
  it("訂單以已驗證客戶查詢，只回傳整理過的欄位", async () => {
    const { reader, bodies } = whmcs(Response.json({ result: "success", orders: { order: [
      { id: 7, userid: 91, ordernum: "123", status: "Pending", paymentstatus: "Paid", amount: "150.00", invoiceid: 88, ipaddress: "1.2.3.4", notes: "內部備註",
        lineitems: { lineitem: [{ product: "Minecraft 4GB", billingcycle: "Monthly", amount: "150.00", status: "Pending" }] } }
    ] } }));
    const orders = await reader.query(customer, { topic: "orders" }, actor) as Record<string, unknown>[];
    expect(bodies()[0]).toMatchObject({ action: "GetOrders", userid: "91" });
    expect(orders[0]).toMatchObject({ orderId: "7", status: "Pending", paymentStatus: "Paid", items: [{ product: "Minecraft 4GB" }] });
    expect(JSON.stringify(orders)).not.toMatch(/1\.2\.3\.4|內部備註/u);
  });

  it("任何一筆不屬於客戶的資料都整批拒絕", async () => {
    const { reader } = whmcs(Response.json({ result: "success", invoices: { invoice: [{ id: 1, userid: 91 }, { id: 2, userid: 92 }] } }));
    await expect(reader.query(customer, { topic: "invoices" }, actor)).rejects.toThrow();
  });

  it("單筆帳單要屬於客戶", async () => {
    const { reader } = whmcs(Response.json({ result: "success", invoiceid: 5, userid: 92, total: "1.00" }));
    await expect(reader.query(customer, { topic: "invoice", invoiceId: "5" }, actor)).rejects.toThrow();
  });

  it("服務清單不回傳密碼與帳號", async () => {
    const { reader } = whmcs(Response.json({ result: "success", products: { product: [
      { id: 5, clientid: 91, name: "MC", status: "Active", nextduedate: "2026-12-31", username: "u1", password: "secret-pw" }
    ] } }));
    const services = await reader.query(customer, { topic: "services" }, actor);
    expect(JSON.stringify(services)).not.toMatch(/secret-pw|u1/u);
    expect(services).toMatchObject([{ serviceRef: "whmcs-service:5", nextDue: "2026-12-31" }]);
  });

  it("API 角色沒有權限時回報權限錯誤", async () => {
    const { reader } = whmcs(Response.json({ result: "error", message: "Invalid Permissions: API action \"GetOrders\" is not allowed" }));
    await expect(reader.query(customer, { topic: "orders" }, actor)).rejects.toBeInstanceOf(WhmcsPermissionError);
  });

  it("取消申請只回傳自己服務的紀錄，別人的格式錯誤也不影響", async () => {
    const { reader, bodies } = whmcs(
      Response.json({ result: "success", products: { product: [{ id: 5, clientid: 91 }] } }),
      Response.json({ result: "success", packages: { package: [
        { id: 3, relid: 5, date: "2026-12-01", type: "End of Billing Period", reason: "不玩了" },
        { id: 2, relid: 6, date: "2026-11-01", type: "Immediate", reason: "別人的原因" },
        { id: 1, relid: "壞掉", reason: "格式錯誤" }
      ] } }));
    const result = await reader.query(customer, { topic: "cancellations" }, actor);
    expect(bodies().map(body => body.action)).toEqual(["GetClientsProducts", "GetCancelledPackages"]);
    expect(result).toEqual([{ serviceRef: "whmcs-service:5", date: "2026-12-01", type: "End of Billing Period", reason: "不玩了" }]);
  });

  it("聯絡人以客戶查詢且要屬於客戶；公告去掉 HTML 且略過未發佈", async () => {
    const contacts = whmcs(Response.json({ result: "success", contacts: { contact: [{ id: 1, userid: 91, firstname: "小", lastname: "明", email: "a@example.invalid" }] } }));
    await expect(contacts.reader.query(customer, { topic: "contacts" }, actor)).resolves.toEqual([{ name: "小 明", email: "a@example.invalid" }]);
    expect(contacts.bodies()[0]).toMatchObject({ action: "GetContacts", userid: "91" });
    const other = whmcs(Response.json({ result: "success", contacts: { contact: [{ id: 2, userid: 92 }] } }));
    await expect(other.reader.query(customer, { topic: "contacts" }, actor)).rejects.toThrow();
    const news = whmcs(Response.json({ result: "success", announcements: { announcement: [
      { id: 2, date: "2026-12-07", title: "維護", announcement: "<p>今晚&nbsp;維護</p>", published: true },
      { id: 3, date: "2026-12-08", title: "草稿", announcement: "x", published: false }
    ] } }));
    const items = await news.reader.query(customer, { topic: "announcements" }, actor) as { title: string; summary: string }[];
    expect(items.map(item => item.title)).toEqual(["維護"]);
    expect(items[0]!.summary).not.toMatch(/<p>|&nbsp;/u);
  });

  it("只審核屬於客戶且待處理的訂單", async () => {
    const order = (status: string) => Response.json({ result: "success", orders: { order: [{ id: 7, userid: 91, status }] } });
    const done = whmcs(order("Active"));
    await expect(done.reader.acceptOrder(customer, "7")).rejects.toThrow();
    const ok = whmcs(order("Pending"), Response.json({ result: "success" }), order("Active"));
    await expect(ok.reader.acceptOrder(customer, "7")).resolves.toEqual({ orderId: "7", status: "Active" });
    expect(ok.bodies()[1]).toMatchObject({ action: "AcceptOrder", orderid: "7", autosetup: "true" });
  });
});

describe("Pterodactyl 面板操作", () => {
  it("刪除檔案送到正確的端點；面板拒絕時保留原因", async () => {
    const { provider, fetchMock } = panel(new Response(null, { status: 204 }),
      Response.json({ errors: [{ detail: "Backup limit reached" }] }, { status: 400 }));
    await provider.execute({ operation: "delete_files", serviceRef: "whmcs-service:5", root: "/plugins", files: ["a.jar"] }, server, actor);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`https://panel.example.invalid/api/client/servers/${uuid}/files/delete`);
    expect(JSON.parse(init?.body as string)).toEqual({ root: "/plugins", files: ["a.jar"] });
    await expect(provider.execute({ operation: "create_backup", serviceRef: "whmcs-service:5" }, server, actor))
      .rejects.toMatchObject({ detail: "Backup limit reached" });
  });

  it("切換 Egg：沿用同名變數、用新 Egg 的映像，內部工具類 Nest 不能選", async () => {
    const application = Response.json({ attributes: { id: 12, uuid, external_id: "5", egg: 24,
      container: { image: "ghcr.io/java:21", environment: { MINECRAFT_VERSION: "1.21.1", SERVER_JARFILE: "server.jar" } } } });
    const nests = Response.json({ data: [{ attributes: { id: 1, name: "Minecraft" } }, { attributes: { id: 9, name: "Other" } }] });
    const eggs = Response.json({ data: [{ attributes: { id: 57, name: "模組｜NeoForge", startup: "java -jar server.jar", docker_images: { "Java 21": "ghcr.io/java:21" },
      relationships: { variables: { data: [{ attributes: { env_variable: "MINECRAFT_VERSION", default_value: "latest" } },
        { attributes: { env_variable: "NEOFORGE_VERSION", default_value: "" } }] } } } }] });
    const { provider, fetchMock } = panel(application, nests, eggs, Response.json({ attributes: {} }));
    const result = await provider.execute({ operation: "change_egg", serviceRef: "whmcs-service:5", egg: "57" }, server, actor) as Record<string, unknown>;
    const [url, init] = fetchMock.mock.calls[3]!;
    expect(url).toBe("https://panel.example.invalid/api/application/servers/12/startup");
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(init?.body as string)).toEqual({ startup: "java -jar server.jar", egg: 57, image: "ghcr.io/java:21", skip_scripts: false,
      environment: { MINECRAFT_VERSION: "1.21.1", NEOFORGE_VERSION: "" } });
    expect(result).toMatchObject({ egg: "模組｜NeoForge" });
    // Other（內部工具）的 Egg 不在清單裡：沒查它的 Egg，也不能切過去。
    expect(fetchMock.mock.calls.some(([target]) => (typeof target === "string" ? target : target instanceof URL ? target.href : "").includes("nests/9/"))).toBe(false);
    const again = panel(Response.json({ attributes: { id: 12, uuid, external_id: "5", egg: 24, container: {} } }));
    await expect(again.provider.execute({ operation: "change_egg", serviceRef: "whmcs-service:5", egg: "88" }, server, actor)).rejects.toThrow();
  });

  it("安裝狀態：取自 Application API；安裝中讀不到主控台時說明稍後再查", async () => {
    const installing = Response.json({ attributes: { id: 12, uuid, external_id: "5", status: "installing", container: { installed: 0 } } });
    const { provider } = panel(installing, Response.json({ errors: [{ detail: "This server has not yet completed its installation process" }] }, { status: 409 }));
    const result = await provider.query(server, { topic: "install_status" }, actor) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "installing", label: "安裝中", installOutput: null });
    const ready = panel(Response.json({ attributes: { id: 12, uuid, external_id: "5", status: null, container: { installed: 1 } } }));
    expect(await ready.provider.query(server, { topic: "install_status" }, actor)).toMatchObject({ status: "ready", installed: true });
  });

  it("送出指令：讀不到主控台時改用 API 送出", async () => {
    const { provider, fetchMock } = panel(Response.json({ errors: [] }, { status: 500 }), new Response(null, { status: 204 }));
    const result = await provider.execute({ operation: "send_command", serviceRef: "whmcs-service:5", command: "list" }, server, actor) as Record<string, unknown>;
    expect(fetchMock.mock.calls[1]![0]).toBe(`https://panel.example.invalid/api/client/servers/${uuid}/command`);
    expect(result).toMatchObject({ sent: "list", output: null });
  });

  it("管理員層級啟動設定：改啟動指令保留其他設定；未知變數拒絕；panel_config 隱藏機密變數", async () => {
    const server12 = () => Response.json({ attributes: { id: 12, uuid, external_id: "5", egg: 57, status: null, allocation: 3,
      container: { startup_command: "java -jar {{SERVER_JARFILE}}", image: "ghcr.io/java:21", skip_scripts: false, installed: 1,
        environment: { SERVER_JARFILE: "server.jar", BOT_TOKEN: "abc" } },
      limits: { memory: 4096 }, feature_limits: { backups: 0 },
      relationships: { variables: { data: [{ attributes: { env_variable: "SERVER_JARFILE", server_value: "server.jar", user_editable: false, user_viewable: true,
        description: "伺服器的 jar 檔名，例如 server.jar" } },
        { attributes: { env_variable: "BOT_TOKEN", server_value: "abc", user_editable: true, user_viewable: true } }] },
        node: { attributes: { name: "TW-1", maintenance_mode: false } }, egg: { attributes: { id: 57, name: "NeoForge", config: { startup: "{\"done\":\"Done\"}", stop: "stop" }, script: { container: "alpine", install: "echo hi" } } },
        allocations: { data: [{ attributes: { id: 3, ip: "1.2.3.4", alias: "a.cfh.tw", port: 25565 } }] } } } });
    const { provider, fetchMock } = panel(server12(), Response.json({ attributes: {} }));
    await provider.execute({ operation: "update_startup_command", serviceRef: "whmcs-service:5", startup: "java -Xmx3G -jar {{SERVER_JARFILE}}" }, server, actor);
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("https://panel.example.invalid/api/application/servers/12/startup");
    expect(JSON.parse(init?.body as string)).toEqual({ startup: "java -Xmx3G -jar {{SERVER_JARFILE}}", egg: 57, image: "ghcr.io/java:21", skip_scripts: false,
      environment: { SERVER_JARFILE: "server.jar", BOT_TOKEN: "abc" } });
    const unknown = panel(server12());
    await expect(unknown.provider.execute({ operation: "set_startup_environment", serviceRef: "whmcs-service:5", key: "NOPE", value: "1" }, server, actor)).rejects.toThrow();
    // 客戶看不到的變數：不能改，值也不顯示。
    const hiddenServer = () => Response.json({ attributes: { id: 12, uuid, external_id: "5", egg: 57, status: null,
      container: { startup_command: "x", image: "i", environment: { LICENSE_TIER: "gold" } },
      relationships: { variables: { data: [{ attributes: { env_variable: "LICENSE_TIER", server_value: "gold", user_editable: false, user_viewable: false,
        description: "內部授權等級說明" } }] },
        node: { attributes: {} }, egg: { attributes: { script: { install: "API_KEY=supersecret ./install.sh" } } }, allocations: { data: [] } } } });
    const hidden = panel(hiddenServer());
    await expect(hidden.provider.execute({ operation: "set_startup_environment", serviceRef: "whmcs-service:5", key: "LICENSE_TIER", value: "platinum" }, server, actor)).rejects.toThrow();
    const hiddenView = panel(hiddenServer());
    const hv = JSON.stringify(await hiddenView.provider.query(server, { topic: "panel_config" }, actor));
    expect(hv).not.toContain("gold");
    expect(hv).not.toContain("supersecret");
    expect(hv).not.toContain("內部授權等級說明");
    const config = panel(server12());
    const view = await config.provider.query(server, { topic: "panel_config" }, actor) as Record<string, unknown>;
    expect(JSON.stringify(view)).not.toContain("abc");
    expect(view).toMatchObject({ startupCommand: "java -jar {{SERVER_JARFILE}}", featureLimits: { backups: 0 }, node: { name: "TW-1", maintenance: false },
      egg: { stopCommand: "stop" }, allocations: [{ ip: "a.cfh.tw", port: 25565, primary: true }] });
    expect(JSON.stringify(view)).toContain("伺服器的 jar 檔名，例如 server.jar");
  });

  it("拒絕路徑跳脫與不在結構內的操作", async () => {
    const { provider, fetchMock } = panel();
    await expect(provider.execute({ operation: "delete_files", serviceRef: "whmcs-service:5", root: "/", files: ["../x"] }, server, actor)).rejects.toThrow();
    await expect(provider.execute({ operation: "send_command", serviceRef: "whmcs-service:9", command: "stop" }, server, actor)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("資料庫查詢不回傳密碼，子使用者信箱遮蔽", async () => {
    const { provider } = panel(
      Response.json({ data: [{ attributes: { id: "abc", name: "s5_db", username: "u5", host: { address: "10.0.0.1", port: 3306 }, connections_from: "%",
        relationships: { password: { attributes: { password: "db-secret" } } } } }] }),
      Response.json({ data: [{ attributes: { uuid, username: "friend", email: "friend@example.com", permissions: ["control.console"] } }] }));
    const databases = await provider.query(server, { topic: "databases" }, actor);
    expect(JSON.stringify(databases)).not.toContain("db-secret");
    const users = await provider.query(server, { topic: "subusers" }, actor);
    expect(users).toMatchObject([{ email: "f***@example.com", permissions: ["control.console"] }]);
  });
});

describe("讀取伺服器日誌", () => {
  it.each([["/home/container", "/"], ["/home/container/plugins", "/plugins"], ["/plugins", "/plugins"]])("列出檔案時 %s 換成面板的 %s", async (given, expected) => {
    const { provider, fetchMock } = panel(Response.json({ data: [] }));
    await provider.listFiles(server, given, actor);
    expect(new URL(fetchMock.mock.calls[0]![0] as string).searchParams.get("directory")).toBe(expected);
  });

  it.each([404, 500])("沒有 /logs/latest.log（例如基岩版，面板回 %i）時改讀主控台最近的輸出", async status => {
    class FakeSocket {
      onopen?: () => void; onmessage?: (message: { data: string }) => void; onerror?: () => void; onclose?: () => void;
      constructor() { setTimeout(() => this.onopen?.(), 0); }
      send(data: string) {
        const event = (JSON.parse(data) as { event: string }).event;
        if (event === "auth") setTimeout(() => this.onmessage?.({ data: JSON.stringify({ event: "auth success" }) }), 0);
        if (event === "send logs") setTimeout(() => this.onmessage?.({ data: JSON.stringify({ event: "console output", args: ["[INFO] Server started.", "[INFO] IPv4 supported, port: 14177"] }) }), 0);
      }
      close() { /* 測試用 */ }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { provider } = panel(new Response("not found", { status }),
        Response.json({ data: { socket: "wss://node.example.invalid/api/servers/x/ws", token: "t" } }));
      const pending = provider.read(server, actor);
      await vi.advanceTimersByTimeAsync(10_000);
      const logs = await pending;
      expect(logs.lines.join("\n")).toContain("port: 14177");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("其他錯誤照常回報，不改讀主控台", async () => {
    const { provider, fetchMock } = panel(new Response("forbidden", { status: 403 }));
    await expect(provider.read(server, actor)).rejects.toMatchObject({ reason: "http", httpStatus: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
