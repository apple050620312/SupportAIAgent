import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { attachConsole, runConsoleCommand, type ConsoleCatalog } from "../lib/console-commands.js";

const catalog: ConsoleCatalog = {
  allProducts: () => Promise.resolve([
    { productId: "1", groupId: "2", group: "Minecraft", type: "other", name: "臺灣｜Minecraft 高效主機 - TW-S-8G", module: "pterodactyl", payType: "recurring", hidden: false, retired: false },
    { productId: "9", groupId: "5", group: null, type: "server", name: "臺灣｜Xeon VPS 雲端主機 - TW-VPS-X1", module: "virtualizor", payType: "recurring", hidden: false, retired: false },
    { productId: "12", groupId: "7", group: null, type: "other", name: "神秘加購", module: "", payType: "onetime", hidden: true, retired: false }
  ]),
  emailTemplates: () => Promise.resolve([{ id: "40", name: "更新帳戶資訊", subject: "請更新帳戶資料", custom: true }])
};

describe("主控台除錯指令", () => {
  it("order products 列出每個產品與對應的服務種類", async () => {
    const entries: Record<string, unknown>[] = [];
    expect(await runConsoleCommand("order products", catalog, entry => entries.push(entry))).toBe(true);
    const products = entries.filter(entry => entry.event === "console_product");
    expect(products.map(entry => [entry.productId, entry.module, entry.serviceKind])).toEqual([
      ["1", "pterodactyl", "Minecraft Java 版"], ["9", "virtualizor", "VPS 雲端主機"], ["12", "", null]]);
    expect(entries.at(-1)).toMatchObject({ command: "order products", count: 3 });
  });

  it("order templates 列出範本名稱；不是 order 開頭的輸入忽略，未知指令回報說明", async () => {
    const entries: Record<string, unknown>[] = [];
    await runConsoleCommand("order templates", catalog, entry => entries.push(entry));
    expect(entries[0]).toMatchObject({ event: "console_template", name: "更新帳戶資訊" });
    expect(await runConsoleCommand("stop", catalog, entry => entries.push(entry))).toBe(false);
    await runConsoleCommand("order nope", catalog, entry => entries.push(entry));
    expect(entries.at(-1)).toMatchObject({ error: "未知的指令：nope" });
  });

  it("從 stdin 讀指令，錯誤寫進 log 不會讓程式中斷", async () => {
    const input = new PassThrough();
    const entries: Record<string, unknown>[] = [];
    const failing: ConsoleCatalog = { ...catalog, allProducts: () => Promise.reject(new Error("連不上")) };
    const detach = attachConsole(failing, entry => entries.push(entry), input);
    input.write("order products\n");
    await vi.waitFor(() => expect(entries.at(-1)).toMatchObject({ error: "Error: 連不上" }));
    detach();
  });

  it("knowledge revoke 只接受完整 ID，撤銷生效中的知識並回報略過的", async () => {
    const input = new PassThrough();
    const entries: Record<string, unknown>[] = [];
    const active = new Set(["11111111-1111-4111-8111-111111111111"]);
    const detach = attachConsole(catalog, entry => entries.push(entry), input, undefined, undefined,
      { revoke: id => active.delete(id) ? { title: "舊的 DirectAdmin 說明" } : null });
    input.write("knowledge revoke 11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222,1111\n");
    await vi.waitFor(() => expect(entries.at(-1)).toMatchObject({ command: "knowledge revoke", requested: 2, revoked: 1, skipped: ["22222222"] }));
    detach();
  });
});
