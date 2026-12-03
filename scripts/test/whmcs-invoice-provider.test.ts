import { randomUUID } from "node:crypto";
import { WHMCS_LATEST_INVOICE_REF, WhmcsInvoicePermissionError, WhmcsInvoiceProvider } from "@support-ai-agent/whmcs";
import { describe, expect, it, vi } from "vitest";

const actor = { actor: { discordUserId: "100000000000000005" }, correlationId: "invoice-test" };
const customer = { customerRef: "whmcs:91" };
const row = { id: 42, userid: 91, status: "Unpaid", currencycode: "TWD", date: "2026-11-30" };
const detail = { result: "success", invoiceid: "42", userid: "91", status: "Unpaid", total: "19.95" };

function listed(invoice: object, totalresults = 1) {
  return Response.json({ result: "success", totalresults, startnumber: 0, numreturned: 1, invoices: { invoice: [invoice] } });
}

function empty() {
  return Response.json({ result: "success", totalresults: 0, startnumber: 0, numreturned: 0, invoices: "" });
}

function fixture(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("未預期的 WHMCS 請求"));
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  const resolveActor = vi.fn().mockResolvedValue(customer);
  const config = { baseUrl: "https://whmcs.example.invalid/billing", apiIdentifier: randomUUID(), apiSecret: randomUUID() };
  const provider = new WhmcsInvoiceProvider(config, { resolveActor }, fetchMock);
  const requests = () => fetchMock.mock.calls.map(([url, init]) => {
    expect(url).toBe("https://whmcs.example.invalid/billing/includes/api.php");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const body = init?.body as URLSearchParams;
    return Object.fromEntries(["action", "userid", "invoiceid", "status", "limitstart", "limitnum", "orderby", "order"]
      .filter(key => body.has(key)).map(key => [key, body.get(key)]));
  });
  return { provider, resolveActor, requests, lookup: () => provider.find(WHMCS_LATEST_INVOICE_REF, actor) };
}

const latestRequest = { action: "GetInvoices", userid: "91", limitstart: "0", limitnum: "1", orderby: "date", order: "desc" };

describe("WHMCS 唯讀帳單介接器", () => {
  it("先從已驗證的客戶查詢日期最新的未付款帳單", async () => {
    const result = fixture(listed(row, 3), Response.json({ ...detail, notes: "帳單私人備註" }));
    await expect(result.lookup()).resolves.toEqual({ ...customer, invoice: { status: "unpaid", amountMinor: 1995, currency: "TWD" } });
    expect(result.resolveActor).toHaveBeenCalledExactlyOnceWith(actor);
    expect(result.requests()).toEqual([
      { ...latestRequest, status: "Unpaid" }, { action: "GetInvoice", invoiceid: "42" }
    ]);
  });

  it("沒有未付款帳單時改查日期最新的帳單，並依幣別換算金額", async () => {
    const result = fixture(empty(), listed({ ...row, status: "Paid", currencycode: "JPY" }, 4),
      Response.json({ ...detail, status: "Paid", total: "250.00" }));
    await expect(result.lookup()).resolves.toEqual({ ...customer, invoice: { status: "paid", amountMinor: 250, currency: "JPY" } });
    expect(result.requests()).toEqual([
      { ...latestRequest, status: "Unpaid" }, latestRequest, { action: "GetInvoice", invoiceid: "42" }
    ]);
  });

  it("客戶沒有帳單時回傳 null", async () => {
    const result = fixture(empty(), empty());
    await expect(result.lookup()).resolves.toBeNull();
    expect(result.requests()).toEqual([{ ...latestRequest, status: "Unpaid" }, latestRequest]);
  });

  it("清單包含其他客戶的帳單時拒絕查詢明細", async () => {
    const result = fixture(listed({ ...row, userid: 92 }));
    await expect(result.lookup()).rejects.toThrow("WHMCS 回傳的帳單不屬於已驗證的客戶");
    expect(result.requests()).toEqual([{ ...latestRequest, status: "Unpaid" }]);
  });

  it("明細的帳單歸屬不同時拒絕回傳", async () => {
    const result = fixture(listed(row), Response.json({ ...detail, userid: 92 }));
    await expect(result.lookup()).rejects.toThrow("WHMCS 回傳的帳單不屬於已驗證的客戶");
  });

  it("拒絕呼叫端指定帳單 ID", async () => {
    const result = fixture();
    await expect(result.provider.find("whmcs-invoice:42", actor)).rejects.toThrow("有效的客服單選擇條件");
    expect(result.resolveActor).not.toHaveBeenCalled();
    expect(result.requests()).toEqual([]);
  });

  it.each(["GetInvoices", "GetInvoice"] as const)("個別回報 %s 權限遭拒", async (action) => {
    const denied = Response.json({ result: "error", message: `Invalid Permissions: API action ${action} is not allowed. 私人回應` });
    const result = fixture(...(action === "GetInvoices" ? [denied] : [listed(row), denied]));
    const failure: unknown = await result.lookup().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WhmcsInvoicePermissionError);
    expect(failure).toMatchObject({ action, message: `WHMCS 拒絕 ${action} 帳單查詢操作` });
    expect(failure).not.toHaveProperty("cause");
    expect(result.requests()).toHaveLength(action === "GetInvoices" ? 1 : 2);
  });

  it("將 HTTP 403 回報為權限遭拒", async () => {
    await expect(fixture(new Response(null, { status: 403 })).lookup()).rejects.toBeInstanceOf(WhmcsInvoicePermissionError);
  });

  it("將 HTTP 503 回報為上游暫時無法使用", async () => {
    await expect(fixture(new Response(null, { status: 503 })).lookup()).rejects.toThrow("目前無法使用 WHMCS 帳單查詢");
  });

  it("拒絕格式錯誤的 JSON", async () => {
    const invalid = new Response("{", { headers: { "content-type": "application/json" } });
    await expect(fixture(invalid).lookup()).rejects.toThrow("WHMCS 帳單回應格式無效");
  });

  it.each([{}, { ...row, currencycode: "NT$" }])("拒絕欄位格式錯誤的清單資料 %#", async (invoice) => {
    await expect(fixture(listed(invoice)).lookup()).rejects.toThrow("WHMCS 帳單回應格式無效");
  });

  it.each([{ invoiceid: 43 }, { total: "1.999" }, { total: "90071992547409.92" }, { status: "Refunded" }])(
    "拒絕明細中不符契約的欄位值 %#", async (override) => {
      await expect(fixture(listed(row), Response.json({ ...detail, ...override })).lookup()).rejects.toThrow("WHMCS 帳單回應格式無效");
    }
  );
});
