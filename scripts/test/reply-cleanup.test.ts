import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { DiscordAPIError, RESTJSONErrorCodes, type Client } from "discord.js";
import { afterEach, describe, expect, it } from "vitest";
import { replySources } from "@support-ai-agent/agent";
import { AgentStore, type TranscriptMessage } from "@support-ai-agent/store";
import { ReplyCleanup } from "../lib/reply-cleanup.js";

const DAY = 24 * 60 * 60_000;

function message(id: string, role: TranscriptMessage["role"]): TranscriptMessage {
  return { id, channelId: "c1", role, authorId: role === "customer" ? "u1" : null, content: id, createdAt: 0, delivered: true };
}

function unknownMessage(): DiscordAPIError {
  return new DiscordAPIError({ code: RESTJSONErrorCodes.UnknownMessage, message: "Unknown Message" }, RESTJSONErrorCodes.UnknownMessage, 404, "GET", "/", {});
}

/** 假的 Discord：existing 是還在的訊息，deleted 記錄代理刪掉的訊息。 */
function fakeClient(existing: Set<string>) {
  const deleted: string[] = [];
  const channel = {
    isTextBased: () => true,
    messages: {
      delete: (id: string) => { deleted.push(id); existing.delete(id); return Promise.resolve(); },
      fetch: ({ message: id }: { message: string }) => existing.has(id) ? Promise.resolve({ id }) : Promise.reject(unknownMessage())
    }
  };
  const client = Object.assign(new EventEmitter(), { channels: { fetch: () => Promise.resolve(channel) } });
  return { client: client as unknown as Client, deleted };
}

describe("replySources", () => {
  it("收集最後一則 AI 訊息之後的客戶訊息，跳過 AI 剛送出的與客服訊息", () => {
    const transcript = [message("old", "customer"), message("a1", "agent"), message("q1", "customer"), message("s1", "staff"),
      message("q2", "customer"), message("a2", "agent")];
    expect(replySources(transcript)).toEqual(["q1", "q2"]);
    expect(replySources([message("a1", "agent")])).toEqual([]);
  });
});

describe("AgentStore 回覆對應", () => {
  it("回應的訊息全部被刪才回傳要刪的回覆，且只回傳一次", () => {
    const store = new AgentStore(":memory:");
    store.linkReplies("c1", ["r1", "r1b"], ["q1", "q2"]);
    expect(store.sourceDeleted("q1")).toEqual([]);
    expect(store.sourceDeleted("q2").map(item => item.replyId).sort()).toEqual(["r1", "r1b"]);
    store.replyDeleted("r1");
    store.replyDeleted("r1b");
    expect(store.sourceDeleted("q2")).toEqual([]);
  });

  it("被刪的訊息不再出現在逐字稿，但仍視為已處理過", () => {
    const store = new AgentStore(":memory:");
    store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "u1", content: "hi", delivered: true });
    store.markMessageDeleted("q1");
    expect(store.transcript("c1")).toEqual([]);
    expect(store.hasMessage("q1")).toBe(true);
  });
});

describe("ReplyCleanup", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("客戶刪掉提問時刪除 AI 的回覆，並從逐字稿移除兩者", async () => {
    const store = new AgentStore(":memory:");
    store.appendMessage({ id: "q1", channelId: "c1", role: "customer", authorId: "u1", content: "伺服器開不起來", delivered: true });
    store.appendMessage({ id: "r1", channelId: "c1", role: "agent", authorId: null, content: "我幫你看看", delivered: true });
    store.linkReplies("c1", ["r1"], ["q1"]);
    const { client, deleted } = fakeClient(new Set(["r1"]));
    const cleanup = new ReplyCleanup(client, store, () => undefined);
    const detach = cleanup.attach();
    (client as unknown as EventEmitter).emit("messageDelete", { id: "q1" });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(deleted).toEqual(["r1"]);
    expect(store.transcript("c1")).toEqual([]);
    detach();
  });

  it("重新啟動後補查：離線期間被刪的提問照樣刪除回覆，超過追蹤天數的不處理", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reply-cleanup-"));
    dirs.push(dir);
    const path = join(dir, "agent.db");
    const now = { value: Date.now() };
    const first = new AgentStore(path, { now: () => now.value });
    now.value -= 10 * DAY;
    first.linkReplies("c1", ["r-old"], ["q-old"]);
    now.value += 10 * DAY;
    first.linkReplies("public:c2", ["r-public"], ["q-public"]);
    first.linkReplies("c1", ["r-kept"], ["q-kept"]);
    first.close();

    // 重新啟動：換一個新的資料庫連線，對應關係仍在。
    const store = new AgentStore(path);
    const { client, deleted } = fakeClient(new Set(["q-kept", "r-old", "r-public", "r-kept"]));
    const result = await new ReplyCleanup(client, store, () => undefined, 7).reconcile();
    expect(deleted).toEqual(["r-public"]);
    expect(result).toEqual({ checked: 2, deleted: 1 });
    store.close();
  });
});
