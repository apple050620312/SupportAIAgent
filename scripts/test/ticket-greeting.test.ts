import { describe, expect, it } from "vitest";
import { buildTicketGreeting, collectTicketGreeting, fetchTicketGreeting, type TicketGreetingLookups } from "../lib/ticket-greeting.js";

const services = [
  { displayName: "Test server", status: "active" as const, runtimeProvider: "pterodactyl" as const, serviceRef: "whmcs-service:41" },
  { displayName: "Other server", status: "active" as const, runtimeProvider: "pterodactyl" as const, serviceRef: "whmcs-service:42" },
  { displayName: "Domain", status: "active" as const, serviceRef: "whmcs-service:43" }
];
const servers = [
  { displayName: "Test server", status: "running" as const, serviceRef: "whmcs-service:41" },
  { displayName: "Other server", status: "offline" as const, serviceRef: "whmcs-service:42" }
];
const lookups: TicketGreetingLookups = {
  identity: () => Promise.resolve({ linked: true }),
  services: () => Promise.resolve(services),
  servers: () => Promise.resolve(servers),
  invoice: () => Promise.resolve({ status: "unpaid" as const, amountMinor: 1995, currency: "TWD" })
};

describe("ticket greeting summary", () => {
  it("以查到的伺服器狀態與未付帳單組成問候，不重複列出已有伺服器的服務", async () => {
    const text = await fetchTicketGreeting(lookups, "test_customer");
    expect(text).toBe([
      "你好，test_customer，我是 Coffee Host 的客服 AI，先幫你查好基本資料。",
      "伺服器：",
      "• Test server — 運行中",
      "• Other server — 已離線",
      "服務：",
      "• Domain — 啟用中",
      "帳單：有一張未付帳單，金額 NT$19.95。"
    ].join("\n"));
    expect(text).not.toContain("whmcs-service:");
    expect(text).not.toContain("amountMinor");
  });

  it("無顯示名稱時問候不具名，已繳清帳單只簡述金額", () => {
    const text = buildTicketGreeting({ linked: true, services: [], servers: [],
      invoice: { status: "paid", amountMinor: 2000, currency: "TWD" } });
    expect(text).toBe([
      "你好，我是 Coffee Host 的客服 AI，先幫你查好基本資料。",
      "名下目前沒有伺服器或託管服務。",
      "帳單：最近一張帳單已繳清（NT$20）。"
    ].join("\n"));
  });

  it("帳單查詢失敗不阻擋問候，只註明無法讀取", async () => {
    const context = await collectTicketGreeting({ ...lookups, invoice: () => Promise.reject(new Error("denied")) });
    expect(context.invoice).toBe("unavailable");
    expect(buildTicketGreeting(context)).toContain("帳單資料目前無法讀取。");
    expect(buildTicketGreeting(context)).toContain("• Test server — 運行中");
  });

  it("未綁定商店帳號時只留一行說明，不列伺服器與帳單", async () => {
    const context = await collectTicketGreeting({
      identity: () => Promise.resolve(undefined),
      services: () => Promise.resolve(undefined),
      servers: () => Promise.resolve(undefined),
      invoice: () => Promise.resolve(undefined)
    });
    expect(context.linked).toBe(false);
    expect(buildTicketGreeting(context)).toBe(
      "你好，我是 Coffee Host 的客服 AI，先幫你查好基本資料。\n尚未綁定商店帳號，查不到名下伺服器與帳單資料。");
  });

  it("身分查詢失敗但其他查詢成功時，不誤報為未綁定", async () => {
    const context = await collectTicketGreeting({ ...lookups, identity: () => Promise.resolve(undefined) });
    expect(context.linked).toBe(true);
    expect(buildTicketGreeting(context)).toContain("• Test server — 運行中");
  });

  it("已綁定但全部查詢失敗時，只留一行暫時查不到的說明", () => {
    const text = buildTicketGreeting({ linked: true, invoice: "unavailable" });
    expect(text).toBe(
      "你好，我是 Coffee Host 的客服 AI，先幫你查好基本資料。\n基本資料暫時查不到，稍後由客服協助確認。");
  });
});
