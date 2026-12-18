import { describe, expect, it } from "vitest";
import { HealthMonitor, classifyFailure, type HealthAlert } from "../lib/health-alerts.js";

const whmcsDown = { event: "tool_failure", code: "UPSTREAM_UNAVAILABLE", error: "UpstreamUnavailableError: 目前無法使用客戶身分介接器",
  cause: { name: "WhmcsIdentityResolutionError", reason: "transport", errorName: "TimeoutError" } };

describe("服務異常警示（2026-12-18）", () => {
  it("路徑打錯或檔案太大不算服務異常；WHMCS 連線逾時算", () => {
    expect(classifyFailure({ event: "tool_failure", code: "UPSTREAM_UNAVAILABLE", error: "x: 目前無法使用遊戲伺服器檔案介接器", cause: { reason: "http", httpStatus: 500 } })).toBeNull();
    expect(classifyFailure({ event: "tool_failure", code: "UPSTREAM_UNAVAILABLE", error: "x: 目前無法使用已遮蔽的伺服器日誌", cause: { reason: "response" } })).toBeNull();
    expect(classifyFailure({ event: "tool_failure", code: "IDENTITY_NOT_LINKED" })).toBeNull();
    expect(classifyFailure(whmcsDown)).toMatchObject({ key: "upstream:客戶身分介接器", label: "WHMCS（客戶身分介接器）" });
    expect(classifyFailure({ event: "agent_failed" })?.key).toBe("model");
  });

  it("10 分鐘內失敗 5 次才發警示，冷卻時間內不重複；10 分鐘沒再失敗發恢復通知", async () => {
    let now = 0;
    const sent: HealthAlert[] = [];
    const monitor = new HealthMonitor(alert => { sent.push(alert); return Promise.resolve(); }, { now: () => now });
    for (let i = 0; i < 4; i++) { monitor.observe(whmcsDown); now += 60_000; }
    expect(sent).toEqual([]);
    monitor.observe(whmcsDown);
    for (let i = 0; i < 5; i++) { now += 60_000; monitor.observe(whmcsDown); }
    await Promise.resolve();
    expect(sent.map(alert => alert.kind)).toEqual(["down"]);
    expect(sent[0]?.detail).toContain("transport");
    now += 5 * 60_000; monitor.check();
    expect(sent).toHaveLength(1);
    now += 6 * 60_000; monitor.check();
    await Promise.resolve();
    expect(sent.map(alert => alert.kind)).toEqual(["down", "recovered"]);
    expect(sent[1]?.failures).toBe(10);
    // 恢復後很快又壞：還在 30 分鐘冷卻內，不再發警示。
    for (let i = 0; i < 6; i++) monitor.observe(whmcsDown);
    await Promise.resolve();
    expect(sent).toHaveLength(2);
  });
});
