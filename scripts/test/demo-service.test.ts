import { describe, expect, it } from "vitest";
import type { ActorContext, CustomerIdentity, HostingService } from "@support-ai-agent/contracts";
import { AgentSetupError, demoServiceConfig, withDemoService } from "../lib/agent-setup.js";

const DEMO_USER = "123456789012345678";
const OTHER_USER = "223456789012345678";
const actor = (discordUserId: string) => ({ actor: { discordUserId } }) as unknown as ActorContext;
const customer = { customerRef: "whmcs-client:7" } as CustomerIdentity;
const real: HostingService = { serviceRef: "whmcs-service:1", customerRef: "whmcs-client:7", displayName: "Minecraft", status: "active", runtimeProvider: "pterodactyl" };
const base = {
  listForCustomer: () => Promise.resolve([real]),
  findByReference: (ref: string) => Promise.resolve(ref === real.serviceRef ? real : null)
};

describe("演示用服務", () => {
  it("沒設定時不啟用；設定不完整或外部 ID 太小會拒絕啟動", () => {
    expect(demoServiceConfig({})).toBeUndefined();
    expect(() => demoServiceConfig({ DEMO_SERVICE_USER_ID: DEMO_USER })).toThrow(AgentSetupError);
    expect(() => demoServiceConfig({ DEMO_SERVICE_USER_ID: DEMO_USER, DEMO_SERVICE_EXTERNAL_ID: "123" })).toThrow(AgentSetupError);
    expect(demoServiceConfig({ DEMO_SERVICE_USER_ID: DEMO_USER, DEMO_SERVICE_EXTERNAL_ID: "900000001", DEMO_SERVICE_NAME: "Test Server" }))
      .toEqual({ discordUserId: DEMO_USER, externalId: "900000001", name: "Test Server" });
  });

  it("只有指定帳號看得到、選得到演示服務；其他人查同一個代號一律找不到", async () => {
    const demo = { discordUserId: DEMO_USER, externalId: "900000001", name: "Test Server" };
    const provider = withDemoService(base, demo, () => Promise.resolve(customer));
    expect((await provider.listForCustomer(customer, actor(DEMO_USER))).map(item => item.serviceRef)).toEqual(["whmcs-service:1", "whmcs-service:900000001"]);
    expect((await provider.listForCustomer(customer, actor(OTHER_USER))).map(item => item.serviceRef)).toEqual(["whmcs-service:1"]);
    expect(await provider.findByReference("whmcs-service:900000001", actor(DEMO_USER))).toMatchObject({ displayName: "Test Server", status: "active", runtimeProvider: "pterodactyl" });
    expect(await provider.findByReference("whmcs-service:900000001", actor(OTHER_USER))).toBeNull();
    expect(await provider.findByReference("whmcs-service:1", actor(OTHER_USER))).toEqual(real);
  });
});
