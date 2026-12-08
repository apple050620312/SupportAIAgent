import { describe, expect, it } from "vitest";
import { buildCase, dataUrlImageLoader, simulatedTools, simulatorPrompt } from "../lib/holdout-eval.js";

const PNG = `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`;

describe("保留測試集評估", () => {
  it("考題保留客戶在客服回覆前附的圖片", () => {
    const item = buildCase({ id: "transcript-1", category: "伺服器問題", service: null, customerId: "c", lines: [
      { authorId: "c", bot: false, at: 1, text: "開不起來 [圖片 1]", images: [PNG] },
      { authorId: "s", bot: false, at: 2, text: "請換 Java 21" }
    ] } as never, new Set(["s"]));
    expect(item?.question[0]?.images).toEqual([PNG]);
    expect(item?.reference).toContain("Java 21");
  });

  it("圖片直接從 data URL 解碼，不連網；其他網址不載入", async () => {
    const loader = dataUrlImageLoader();
    const image = await loader.load(PNG);
    expect(image?.mediaType).toBe("image/png");
    expect(Buffer.from(image!.data).toString()).toBe("png-bytes");
    expect(await loader.load("https://cdn.discordapp.com/x.png")).toBeNull();
  });

  it("模擬帳戶工具把呼叫與參數交給模擬器", async () => {
    const calls: [string, unknown][] = [];
    const tools = simulatedTools((tool, args) => { calls.push([tool, args]); return Promise.resolve({ ok: tool }); });
    expect(await tools.getServerLogs()).toEqual({ ok: "getServerLogs" });
    await tools.queryAccount("invoices", {});
    expect(calls.map(([tool]) => tool)).toEqual(["getServerLogs", "queryAccount"]);
    const prompt = simulatorPrompt({ id: "x", category: null, customerId: "c", question: [{ at: 1, text: "幫我看日誌" }], reference: "客服：\"Java 版本不對\"" },
      "getServerLogs", {});
    expect(prompt).toContain("Java 版本不對");
    expect(prompt).toContain("getServerLogs");
  });
});
