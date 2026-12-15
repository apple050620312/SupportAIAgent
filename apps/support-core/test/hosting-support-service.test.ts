import type {
  ActorContext,
  CustomerIdentity,
  GameServer,
  HostingService,
  OwnInvoice
} from "@support-ai-agent/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  AccountReadOnlyError,
  IdentityNotLinkedError,
  ServerNotFoundError,
  ServiceNotFoundError,
  ServiceNotOwnedError,
  UpstreamUnavailableError
} from "../src/domain/errors.js";
import type { InvoiceProvider } from "../src/ports/index.js";
import { HostingSupportService } from "../src/services/hosting-support-service.js";
import {
  FakeCustomerIdentityResolver,
  FakeGameServerProvider,
  FakeHostingServiceProvider
} from "./fakes.js";

const actor: ActorContext = {
  actor: { discordUserId: "discord-user-1", displayName: "Customer" },
  correlationId: "request-1"
};

const customer: CustomerIdentity = {
  customerRef: "customer-internal-1",
  displayName: "Customer"
};

const ownedService: HostingService = {
  serviceRef: "service-1",
  customerRef: customer.customerRef,
  displayName: "Survival Server",
  status: "active"
};

const anotherCustomersService: HostingService = {
  serviceRef: "service-2",
  customerRef: "customer-internal-2",
  displayName: "Other Server",
  status: "active"
};

const ownedServer: GameServer = {
  serverRef: "server-internal-1",
  serviceRef: ownedService.serviceRef,
  displayName: "Survival Server",
  status: "running",
  resources: { memoryBytes: 1024, cpuPercent: 12, diskBytes: 4096 }
};

function createService(options?: {
  identityFailure?: Error;
  hostingFailure?: Error;
  invoices?: InvoiceProvider;
}) {
  const identityResolver = new FakeCustomerIdentityResolver(
    new Map([[actor.actor.discordUserId, customer]]),
    options?.identityFailure
  );
  const hostingServices = new FakeHostingServiceProvider(
    [ownedService, anotherCustomersService],
    options?.hostingFailure
  );
  const gameServers = new FakeGameServerProvider([ownedServer]);

  return {
    subject: new HostingSupportService({ identityResolver, hostingServices, gameServers,
      ...(options?.invoices && { invoices: options.invoices }) }),
    hostingServices,
    gameServers
  };
}

describe("HostingSupportService", () => {
  it("透過接上的帳單介接器回傳已驗證客戶的帳單", async () => {
    const invoice: OwnInvoice = { status: "unpaid", amountMinor: 1995, currency: "TWD" };
    const find = vi.fn<InvoiceProvider["find"]>().mockResolvedValue({ customerRef: customer.customerRef, invoice });
    const { subject } = createService({ invoices: { find } });

    await expect(subject.getInvoice(actor, "invoice-latest")).resolves.toEqual(invoice);
    expect(find).toHaveBeenCalledExactlyOnceWith("invoice-latest", actor);
  });

  it("帳單介接器未設定時仍拋出 ServiceNotFoundError", async () => {
    const { subject } = createService();
    const result = subject.getInvoice(actor, "invoice-latest");

    await expect(result).rejects.toThrow(ServiceNotFoundError);
    await expect(result).rejects.toThrow("尚未設定帳單介接器");
  });

  it("已驗證客戶沒有帳單時回報查無帳單", async () => {
    const { subject } = createService({ invoices: { find: () => Promise.resolve(null) } });

    await expect(subject.getInvoice(actor, "invoice-latest")).rejects.toThrow("此客戶尚無帳單");
  });

  it("客服單的已驗證帳戶在查詢前改變時停止查詢", async () => {
    const find = vi.fn<InvoiceProvider["find"]>();
    const { subject } = createService({ invoices: { find } });

    await expect(subject.getInvoice(actor, "invoice-latest", "customer-internal-2")).rejects.toThrow(ServiceNotFoundError);
    expect(find).not.toHaveBeenCalled();
  });

  it("resolves a customer through the injected identity resolver", async () => {
    const { subject } = createService();

    await expect(subject.resolveCustomer(actor)).resolves.toEqual(customer);
  });

  it("fails when the Discord actor has no customer link", async () => {
    const subject = new HostingSupportService({
      identityResolver: new FakeCustomerIdentityResolver(new Map()),
      hostingServices: new FakeHostingServiceProvider([]),
      gameServers: new FakeGameServerProvider([])
    });

    await expect(subject.resolveCustomer(actor)).rejects.toBeInstanceOf(IdentityNotLinkedError);
  });

  it("lists services only after resolving and scoping to the customer", async () => {
    const { subject, hostingServices } = createService();

    await expect(subject.listMyServices(actor)).resolves.toEqual([ownedService]);
    expect(hostingServices.requestedCustomerRefs).toEqual([customer.customerRef]);
  });

  it("looks up a game server only through an owned hosting service", async () => {
    const { subject, gameServers } = createService();

    await expect(subject.getMyServer(actor, ownedService.serviceRef)).resolves.toEqual(ownedServer);
    expect(gameServers.requestedServiceRefs).toEqual([ownedService.serviceRef]);
  });

  it("fails closed for an unknown service reference", async () => {
    const { subject, gameServers } = createService();

    await expect(subject.getMyServer(actor, "missing-service")).rejects.toBeInstanceOf(
      ServiceNotFoundError
    );
    expect(gameServers.requestedServiceRefs).toEqual([]);
  });

  it("未設定日誌介接器時回報找不到服務", async () => {
    const { subject } = createService();
    await expect(subject.getServerLogs(actor, ownedService.serviceRef)).rejects.toBeInstanceOf(ServiceNotFoundError);
  });

  it("fails closed before server lookup for another customer's service", async () => {
    const { subject, gameServers } = createService();

    await expect(
      subject.getMyServer(actor, anotherCustomersService.serviceRef)
    ).rejects.toBeInstanceOf(ServiceNotOwnedError);
    expect(gameServers.requestedServiceRefs).toEqual([]);
  });

  it("fails closed when the server adapter returns a mismatched service", async () => {
    const subject = new HostingSupportService({
      identityResolver: new FakeCustomerIdentityResolver(
        new Map([[actor.actor.discordUserId, customer]])
      ),
      hostingServices: new FakeHostingServiceProvider([ownedService]),
      gameServers: {
        findForOwnedService: () =>
          Promise.resolve({ ...ownedServer, serviceRef: "different-service" })
      }
    });

    await expect(subject.getMyServer(actor, ownedService.serviceRef)).rejects.toBeInstanceOf(
      ServerNotFoundError
    );
  });

  it("maps upstream failures to an explicit sanitized domain error", async () => {
    const upstreamError = new Error("raw provider response containing sensitive detail");
    const { subject } = createService({ hostingFailure: upstreamError });

    const failure = await subject.listMyServices(actor).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UpstreamUnavailableError);
    expect((failure as UpstreamUnavailableError).code).toBe("UPSTREAM_UNAVAILABLE");
    expect((failure as Error).message).not.toContain("sensitive detail");
    expect(failure).not.toHaveProperty("cause");
  });

  it("未啟用帳戶可以查服務清單，但不能查看伺服器內容或操作", async () => {
    let mutations = 0;
    const subject = new HostingSupportService({
      identityResolver: new FakeCustomerIdentityResolver(new Map([[actor.actor.discordUserId, { ...customer, access: "read_only" as const }]])),
      hostingServices: new FakeHostingServiceProvider([ownedService]),
      gameServers: { findForOwnedService: () => Promise.resolve(ownedServer) },
      gameServerMutations: { restart: () => { mutations++; return Promise.resolve(); }, execute: () => { mutations++; return Promise.resolve(); } }
    });

    expect(await subject.listMyServices(actor)).toHaveLength(1);
    await expect(subject.getMyServer(actor, ownedService.serviceRef)).rejects.toBeInstanceOf(AccountReadOnlyError);
    await expect(subject.restartMyServer(actor, ownedService.serviceRef)).rejects.toBeInstanceOf(AccountReadOnlyError);
    await expect(subject.executeApprovedMutation(actor, { operation: "power", serviceRef: ownedService.serviceRef, action: "stop" },
      { customerRef: customer.customerRef, serverRef: ownedServer.serverRef })).rejects.toThrow();
    expect(mutations).toBe(0);
  });

  it("does not report a restart when the post-operation status readback is unknown", async () => {
    let reads = 0;
    let mutations = 0;
    const subject = new HostingSupportService({
      identityResolver: new FakeCustomerIdentityResolver(new Map([[actor.actor.discordUserId, customer]])),
      hostingServices: new FakeHostingServiceProvider([ownedService]),
      gameServers: {
        findForOwnedService: () => Promise.resolve(reads++ === 0 ? ownedServer : { ...ownedServer, status: "unknown" })
      },
      gameServerMutations: { restart: () => { mutations++; return Promise.resolve(); }, execute: () => Promise.resolve() }
    });

    await expect(subject.restartMyServer(actor, ownedService.serviceRef)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(mutations).toBe(1);
  });
});
