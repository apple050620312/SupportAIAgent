import { describe, expect, it } from "vitest";
import { LearnedKnowledgeRetriever, scopeCompatible, scopeFromPlanCode, scopeFromProduct, scopeOfTicket } from "@support-ai-agent/agent";
import { AgentStore } from "@support-ai-agent/store";
import { parseTranscriptHtml } from "../lib/transcript-html.js";

describe("服務範圍", () => {
  it("由開單的服務名稱與升級分類的方案代號判斷產品線", () => {
    expect(scopeFromProduct("#4644 - 臺灣｜Minecraft 高效主機 - TW-S-12G")).toEqual({ kind: "Minecraft Java 版", line: null });
    expect(scopeFromProduct("臺灣｜Minecraft 抗攻擊服務")).toEqual({ kind: "Minecraft Java 版", line: null });
    expect(scopeFromProduct("臺灣｜Minecraft 極致主機【缺貨】 - TW-X-7")).toEqual({ kind: "Minecraft Java 版", line: null });
    expect(scopeFromProduct("臺灣｜Palworld 幻獸帕魯 - TW-PW-8G")).toEqual({ kind: "Palworld", line: "Palworld 幻獸帕魯" });
    expect(scopeFromPlanCode("TW-VPS-E-4")).toEqual({ kind: "VPS 雲端主機", line: "EPYC VPS 雲端主機" });
    expect(scopeFromPlanCode("TW-P-2")).toEqual({ kind: "Minecraft Java 版", line: null });
    expect(scopeOfTicket("帳務支援 - 升級產品 - TW-BR-8G", null)).toEqual({ kind: "Minecraft 基岩版", line: "Minecraft 基岩版主機" });
    expect(scopeOfTicket("一般客服 - 選購問題", null)).toEqual({ kind: null, line: null });
  });

  it("其他服務種類的知識不能用；通用知識與沒指定服務的客服單都可以", () => {
    const minecraft = { kind: "Minecraft Java 版", line: "Minecraft 性能主機" };
    expect(scopeCompatible({ kind: "Palworld", line: null }, minecraft)).toBe(false);
    expect(scopeCompatible({ kind: "Minecraft Java 版", line: "Minecraft 超值主機" }, minecraft)).toBe(true);
    expect(scopeCompatible({ kind: null, line: null }, minecraft)).toBe(true);
    expect(scopeCompatible({ kind: "Palworld", line: null }, { kind: null, line: null })).toBe(true);
  });

  it("檢索時過濾掉其他服務的知識並標出適用範圍", async () => {
    const store = new AgentStore(":memory:");
    store.addKnowledge({ kind: "case", title: "修改最大玩家數", body: "修改最大玩家數的設定", source: "history", sensitive: false, scopeKind: "Palworld" });
    store.addKnowledge({ kind: "case", title: "修改最大玩家數", body: "修改最大玩家數 server.properties max-players", source: "history", sensitive: false,
      scopeKind: "Minecraft Java 版" });
    const retriever = new LearnedKnowledgeRetriever(store);
    const minecraft = await retriever.search("修改最大玩家數", 5, undefined, { kind: "Minecraft Java 版", line: "Minecraft 性能主機" });
    expect(minecraft.map(passage => passage.title)).toEqual(["【適用：Minecraft Java 版】修改最大玩家數"]);
    expect(await retriever.search("修改最大玩家數", 5)).toHaveLength(2);
  });

  it("歷史客服單解析開單訊息的服務名稱", () => {
    const html = `<script>window.$discordMessage={profiles:{"1":{"author":"bot","bot":true},"2":{"author":"客戶"}}}</script>` +
      `<discord-message timestamp="2026-01-01T00:00:00.000Z" profile="1"><discord-embed embed-title="🔔．售後服務 - 伺服器問題" slot="embeds"></discord-embed>` +
      `<discord-embed embed-title="#4644 - 臺灣｜Minecraft 高效主機 - TW-S-12G" slot="embeds"></discord-embed></discord-message>` +
      `<discord-message timestamp="2026-01-01T00:01:00.000Z" profile="2">伺服器開不起來</discord-message>`;
    expect(parseTranscriptHtml("t", html)).toMatchObject({ category: "售後服務 - 伺服器問題", service: "臺灣｜Minecraft 高效主機 - TW-S-12G" });
  });
});
