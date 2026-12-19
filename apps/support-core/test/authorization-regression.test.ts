import { describe, expect, it, vi } from "vitest";
import type { GameServer, HostingService } from "@support-ai-agent/contracts";
import type { GameServerFileProvider, GameServerMutationProvider } from "../src/ports/index.js";
import { HostingSupportService } from "../src/services/hosting-support-service.js";

const actor = { actor: { discordUserId: "18446744073709551615" }, correlationId: "synthetic" };
const service: HostingService = { serviceRef: "whmcs-service:1", customerRef: "whmcs:1", displayName: "Synthetic", status: "active", runtimeProvider: "pterodactyl" };
describe("authorization port regressions", () => {
  it.each([
    { services: [{ ...service, customerRef: "whmcs:2" }] }, { services: [service, service] }
  ])("rejects foreign/duplicate owned lists before panel calls %#", async ({ services }) => {
    const panel = vi.fn();
    const core = new HostingSupportService({ identityResolver: { resolveActor: async () => Promise.resolve({ customerRef: "whmcs:1" }) },
      hostingServices: { listForCustomer: async () => Promise.resolve(services), findByReference: vi.fn() },
      gameServers: { findForOwnedService: panel } });
    await expect(core.listMyServers(actor)).rejects.toMatchObject({ code: "SERVICE_NOT_OWNED" });
    expect(panel).not.toHaveBeenCalled();
  });
  it.each(["suspended", "pending", "terminated", "unknown"] as const)("stops panel access for a %s service", async (status) => {
    const panel = vi.fn();
    const core = new HostingSupportService({ identityResolver: { resolveActor: async () => Promise.resolve({ customerRef: "whmcs:1" }) },
      hostingServices: { listForCustomer: vi.fn(), findByReference: async () => Promise.resolve({ ...service, status }) },
      gameServers: { findForOwnedService: panel } });
    await expect(core.getMyServer(actor, service.serviceRef)).rejects.toMatchObject({ code: "SERVER_NOT_FOUND" });
    expect(panel).not.toHaveBeenCalled();
  });
  it("rejects a substituted selector even if ownership matches", async () => {
    const panel = vi.fn();
    const core = new HostingSupportService({ identityResolver: { resolveActor: async () => Promise.resolve({ customerRef: "whmcs:1" }) },
      hostingServices: { listForCustomer: vi.fn(), findByReference: async () => Promise.resolve({ ...service, serviceRef: "whmcs-service:2" }) },
      gameServers: { findForOwnedService: panel } });
    await expect(core.getMyService(actor, service.serviceRef)).rejects.toMatchObject({ code: "SERVICE_NOT_FOUND" });
    await expect(core.getMyServer(actor, service.serviceRef)).rejects.toMatchObject({ code: "SERVICE_NOT_FOUND" });
    expect(panel).not.toHaveBeenCalled();
  });
});

describe("歸屬檢查的型別保證", () => {
  it("介接器只接受核對過歸屬的伺服器，未核對的伺服器編譯不過", () => {
    const unchecked: GameServer = { serverRef: "pterodactyl:00000000", serviceRef: "whmcs-service:1", displayName: "Synthetic", status: "running" };
    const mutations: GameServerMutationProvider = { restart: () => Promise.resolve(), execute: () => Promise.resolve(null) };
    const files: Pick<GameServerFileProvider, "readFile"> = { readFile: () => Promise.resolve({ path: "/", content: "", truncated: false } as never) };
    // 這兩行如果編譯得過，代表有人放寬了型別，漏掉歸屬檢查也能直接動伺服器。
    // @ts-expect-error 未經 getMyServer 核對的伺服器不能交給介接器
    void mutations.restart(unchecked, actor);
    // @ts-expect-error 未經 getMyServer 核對的伺服器不能讀檔
    void files.readFile(unchecked, "/", actor);
    expect(true).toBe(true);
  });
});
