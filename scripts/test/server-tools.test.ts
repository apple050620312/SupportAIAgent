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
