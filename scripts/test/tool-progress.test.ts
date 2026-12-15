import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { AgentStore } from "@support-ai-agent/store";
import { SupportAgent, type CustomerTools, type ToolProgressEvent } from "@support-ai-agent/agent";
import { ProgressBoard, isProgressMessage, renderProgress, toolProgressLabel } from "../lib/tool-progress.js";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
let id = 0;
function call(name: string, input: unknown = {}) {
  return { content: [{ type: "tool-call" as const, toolCallId: `p-${++id}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage, warnings: [] };
}

describe("工具進度", () => {
  it("一次呼叫一行 -# 小字，連續相同的合併成 ×N，失敗附標記", () => {
    expect(toolProgressLabel("search_knowledge", { query: "伺服器開不起來" })).toBe('🔍 搜尋知識庫："伺服器開不起來"');
    expect(toolProgressLabel("account_info", { topic: "invoices" })).toBe("💳 查詢帳戶：帳單");
    expect(toolProgressLabel("reply_to_customer", { message: "x" })).toBeNull();
    expect(toolProgressLabel("search_knowledge", { query: "點[這裡](https://evil.example) 或 www.evil.example/x" })).toBe('🔍 搜尋知識庫："點這裡 或"');
    expect(toolProgressLabel("account_info", { topic: "[x](https://evil.example)" })).toBe("💳 查詢帳戶資料");
    expect(toolProgressLabel("search_knowledge", { query: "a".repeat(80) })!.length).toBeLessThan(60);
    const rows = [
      { id: "1", label: "📜 讀取主控台日誌", status: "ok" as const },
      { id: "2", label: "📜 讀取主控台日誌", status: "ok" as const },
      { id: "3", label: '📄 讀取檔案："/a.log"', status: "failed" as const }
    ];
    const text = renderProgress(rows);
    expect(text).toBe('-# 📜 讀取主控台日誌 (×2)\n-# 📄 讀取檔案："/a.log" ⚠️ 失敗');
    expect(isProgressMessage(text)).toBe(true);
    expect(isProgressMessage("你好\n-# 小字")).toBe(false);
  });

  it("第一次呼叫才發訊息，之後編輯同一則；不回覆時刪掉", async () => {
    const sent: string[] = []; const edits: string[] = []; const removed: string[] = [];
    const board = new ProgressBoard({
      send: content => { sent.push(content); return Promise.resolve("m1"); },
      edit: (_id, content) => { edits.push(content); return Promise.resolve(); },
      remove: messageId => { removed.push(messageId); return Promise.resolve(); }
    }, 0);
    const event = (eventId: string, status: ToolProgressEvent["status"]): ToolProgressEvent => ({ id: eventId, name: "get_server_logs", args: {}, status });
    board.push(event("a", "running"));
    board.push(event("a", "ok"));
    board.push({ id: "b", name: "read_file", args: { path: "/x" }, status: "failed" });
    await board.finish();
    expect(sent).toEqual(["-# 📜 讀取主控台日誌"]);
    expect(edits.at(-1)).toBe('-# 📜 讀取主控台日誌\n-# 📄 讀取檔案："/x" ⚠️ 失敗');
    await board.finish(true);
    expect(removed).toEqual(["m1"]);
  });

  it("代理在每次工具呼叫開始與結束時通知，結束動作也會通知但不顯示", async () => {
    const store = new AgentStore(":memory:");
    const ticket = store.openTicket({ channelId: "c1", guildId: "g1", customerId: "cust", categoryLabel: "售後服務", mode: "live", serviceRef: "whmcs-service:1" });
    const tools = { getServerLogs: () => Promise.resolve({ lines: [] }) } as unknown as CustomerTools;
    const events: ToolProgressEvent[] = [];
    await new SupportAgent({ model: new MockLanguageModelV4({ doGenerate: [call("get_server_logs"), call("reply_to_customer", { message: "好了" })] }) })
      .run({ ticket, transcript: [], tools, knowledge: { search: () => Promise.resolve([]) }, onToolProgress: event => events.push(event) });
    expect(events.filter(event => event.name === "get_server_logs").map(event => event.status)).toEqual(["running", "ok"]);
    expect(events.map(event => toolProgressLabel(event.name, event.args)).filter(Boolean)).toEqual(["📜 讀取主控台日誌", "📜 讀取主控台日誌"]);
  });
});
