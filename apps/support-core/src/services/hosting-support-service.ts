import {
  OwnInvoiceSchema, RedactedServerLogsSchema,
  CustomerIdentitySchema,
  HostingServiceSchema,
  GameServerSchema,
  MutationOperationSchema,
  ServerQuerySchema,
  AccountQuerySchema,
  type AccountQuery,
  type ServerQuery,
  type ActorContext,
  type CustomerIdentity,
  type FileContentsResponse,
  type FileListResponse,
  type GameServer,
  type HostingService,
  type MutationOperation,
  type StartupConfigResponse
} from "@support-ai-agent/contracts";
import { Value } from "@sinclair/typebox/value";
import {
  AccountReadOnlyError,
  IdentityNotLinkedError,
  ServerNotFoundError,
  ServiceNotFoundError,
  ServiceNotOwnedError,
  SupportDomainError,
  MutationNotAllowedError,
  MutationRateLimitedError,
  UpstreamUnavailableError,
  upstreamDiagnostic,
  UpstreamRejectedError,
  ProviderPermissionDeniedError
} from "../domain/errors.js";
import type {
  InvoiceProvider, RedactedServerLogProvider,
  CustomerIdentityResolver,
  GameServerProvider,
  GameServerFileProvider,
  HostingServiceProvider,
  GameServerMutationProvider,
  GameServerQueryProvider,
  AccountQueryProvider,
  ProductCatalogProvider,
  OrderReviewProvider,
  OwnedGameServer
} from "../ports/index.js";

export interface HostingSupportDependencies {
  readonly invoices?: InvoiceProvider;
  readonly logs?: RedactedServerLogProvider;
  readonly identityResolver: CustomerIdentityResolver;
  readonly hostingServices: HostingServiceProvider;
  readonly gameServers: GameServerProvider;
  readonly gameServerFiles?: GameServerFileProvider;
  readonly gameServerMutations?: GameServerMutationProvider;
  readonly gameServerQueries?: GameServerQueryProvider;
  readonly accounts?: AccountQueryProvider;
  /** 公開的方案與價格；不需客戶身分（不含任何客戶資料）。 */
  readonly catalog?: ProductCatalogProvider;
  /** 只有允許寫入時才提供。 */
  readonly orderReview?: OrderReviewProvider;
}

export class HostingSupportService {
  #restartAt = new Map<string, number>();
  constructor(private readonly dependencies: HostingSupportDependencies) {}

  async getInvoice(actor: ActorContext, invoiceRef: string, expectedCustomerRef?: string) {
    const customer = await this.resolveCustomer(actor);
    if (expectedCustomerRef !== undefined && customer.customerRef !== expectedCustomerRef) throw new ServiceNotFoundError();
    const { invoices } = this.dependencies;
    if (!invoices) throw new ServiceNotFoundError("尚未設定帳單介接器");
    const record = await this.callUpstream("帳單介接器", () => invoices.find(invoiceRef, actor));
    if (!record) throw new ServiceNotFoundError("此客戶尚無帳單");
    if (record.customerRef !== customer.customerRef) throw new ServiceNotFoundError();
    if (!Value.Check(OwnInvoiceSchema, record.invoice)) throw new UpstreamUnavailableError("帳單介接器");
    return record.invoice;
  }

  async getServerLogs(actor: ActorContext, serviceRef: string) {
    const server = await this.getMyServer(actor, serviceRef);
    if (!this.dependencies.logs) throw new ServiceNotFoundError();
    const logs = await this.callUpstream("已遮蔽的伺服器日誌", () => this.dependencies.logs!.read(server, actor));
    if (!Value.Check(RedactedServerLogsSchema, logs)) throw new UpstreamUnavailableError("已遮蔽的伺服器日誌");
    return logs;
  }

  async resolveCustomer(actorContext: ActorContext): Promise<CustomerIdentity> {
    const customer = await this.callUpstream("客戶身分介接器", () =>
      this.dependencies.identityResolver.resolveActor(actorContext)
    );

    if (customer === null) {
      throw new IdentityNotLinkedError();
    }

    if (!Value.Check(CustomerIdentitySchema, customer)) throw new UpstreamUnavailableError("客戶身分介接器");

    return customer;
  }

  async listMyServices(actorContext: ActorContext): Promise<readonly HostingService[]> {
    const customer = await this.resolveCustomer(actorContext);
    const services = await this.callUpstream("託管服務介接器", () =>
      this.dependencies.hostingServices.listForCustomer(customer, actorContext)
    );

    // Treat a faulty adapter as an authorization failure, never as usable data.
    const rawServices: unknown = services;
    if (!Array.isArray(rawServices) || rawServices.some((service: unknown) => !Value.Check(HostingServiceSchema, service))) {
      throw new UpstreamUnavailableError("託管服務介接器");
    }
    if (services.some((service) => service.customerRef !== customer.customerRef) ||
        new Set(services.map((service) => service.serviceRef)).size !== services.length) {
      throw new ServiceNotOwnedError();
    }

    return services;
  }

  async getMyServer(
    actorContext: ActorContext,
    serviceRef: string
  ): Promise<OwnedGameServer> {
    const customer = await this.resolveCustomer(actorContext);
    // 未啟用的帳戶不能查看伺服器內容或操作伺服器（日誌、檔案、啟動設定、查詢與所有變更都經過這裡）。
    if (customer.access === "read_only") throw new AccountReadOnlyError();
    const service = await this.callUpstream("託管服務介接器", () =>
      this.dependencies.hostingServices.findByReference(serviceRef, actorContext)
    );

    if (service === null) {
      throw new ServiceNotFoundError();
    }

    if (!Value.Check(HostingServiceSchema, service)) throw new UpstreamUnavailableError("託管服務介接器");
    if (service.serviceRef !== serviceRef) throw new ServiceNotFoundError();

    if (service.customerRef !== customer.customerRef) {
      throw new ServiceNotOwnedError();
    }

    if (service.status !== "active") throw new ServerNotFoundError();

    const server = await this.callUpstream("遊戲伺服器介接器", () =>
      this.dependencies.gameServers.findForOwnedService(service, actorContext)
    );

    if (server === null || server.serviceRef !== service.serviceRef) {
      throw new ServerNotFoundError();
    }

    if (!Value.Check(GameServerSchema, server)) throw new UpstreamUnavailableError("遊戲伺服器介接器");

    // 唯一產生 OwnedGameServer 的地方：上面已核對客戶、服務歸屬與伺服器對應。
    return server as OwnedGameServer;
  }

  async getMyService(actorContext: ActorContext, serviceRef: string): Promise<HostingService> {
    const customer = await this.resolveCustomer(actorContext);
    const service = await this.callUpstream("託管服務介接器", () =>
      this.dependencies.hostingServices.findByReference(serviceRef, actorContext)
    );
    if (service === null) throw new ServiceNotFoundError();
    if (!Value.Check(HostingServiceSchema, service)) throw new UpstreamUnavailableError("託管服務介接器");
    if (service.serviceRef !== serviceRef) throw new ServiceNotFoundError();
    if (service.customerRef !== customer.customerRef) throw new ServiceNotOwnedError();
    return service;
  }

  async listMyServers(actorContext: ActorContext): Promise<readonly GameServer[]> {
    const services = await this.listMyServices(actorContext);
    const servers: GameServer[] = [];
    const seen = new Set<string>();
    for (const service of services) {
      if (service.runtimeProvider !== "pterodactyl" || service.status !== "active") continue;
      const server = await this.callUpstream("遊戲伺服器介接器", () =>
        this.dependencies.gameServers.findForOwnedService(service, actorContext)
      );
      if (server === null) continue;
      if (!Value.Check(GameServerSchema, server)) throw new UpstreamUnavailableError("遊戲伺服器介接器");
      if (server.serviceRef !== service.serviceRef || seen.has(server.serverRef)) throw new ServerNotFoundError();
      seen.add(server.serverRef);
      servers.push(server);
    }
    return servers;
  }

  async listMyFiles(actorContext: ActorContext, serviceRef: string, path = "/"): Promise<FileListResponse> {
    const server = await this.getMyServer(actorContext, serviceRef);
    if (!this.dependencies.gameServerFiles) throw new MutationNotAllowedError();
    return this.callUpstream("遊戲伺服器檔案介接器", () => this.dependencies.gameServerFiles!.listFiles(server, path, actorContext));
  }

  async readMyFile(actorContext: ActorContext, serviceRef: string, path: string): Promise<FileContentsResponse> {
    const server = await this.getMyServer(actorContext, serviceRef);
    if (!this.dependencies.gameServerFiles) throw new MutationNotAllowedError();
    return this.callUpstream("遊戲伺服器檔案介接器", () => this.dependencies.gameServerFiles!.readFile(server, path, actorContext));
  }

  async getMyStartupConfig(actorContext: ActorContext, serviceRef: string): Promise<StartupConfigResponse> {
    const server = await this.getMyServer(actorContext, serviceRef);
    if (!this.dependencies.gameServerFiles) throw new MutationNotAllowedError();
    return this.callUpstream("遊戲伺服器啟動設定介接器", () => this.dependencies.gameServerFiles!.getStartupConfig(server, actorContext));
  }

  /** 伺服器唯讀查詢：先核對服務歸屬。 */
  async queryMyServer(actorContext: ActorContext, serviceRef: string, query: ServerQuery): Promise<unknown> {
    if (!Value.Check(ServerQuerySchema, query) || !this.dependencies.gameServerQueries) throw new MutationNotAllowedError();
    const server = await this.getMyServer(actorContext, serviceRef);
    return this.callUpstream("遊戲伺服器面板", () => this.dependencies.gameServerQueries!.query(server, query, actorContext));
  }

  /** 公開的方案與價格：不需客戶身分，所以公開頻道與還沒綁定帳戶的客戶也能查。 */
  async listProducts(keyword?: string): Promise<unknown> {
    if (!this.dependencies.catalog) throw new ServiceNotFoundError("尚未設定方案目錄");
    const word = typeof keyword === "string" ? keyword.trim().slice(0, 50) : "";
    return this.callUpstream("帳務系統", () => this.dependencies.catalog!.products(word || undefined));
  }

  /** 客戶帳戶唯讀查詢：客戶一律取自已驗證的身分。 */
  async queryMyAccount(actorContext: ActorContext, query: AccountQuery): Promise<unknown> {
    if (!Value.Check(AccountQuerySchema, query) || !this.dependencies.accounts) throw new ServiceNotFoundError("尚未設定帳戶查詢介接器");
    const customer = await this.resolveCustomer(actorContext);
    return this.callUpstream("帳務系統", () => this.dependencies.accounts!.query(customer, query, actorContext));
  }

  /** 讀取客戶自己的一筆訂單（給審核者看）。 */
  async getMyOrder(actorContext: ActorContext, orderId: string) {
    if (!this.dependencies.accounts) throw new ServiceNotFoundError("尚未設定帳戶查詢介接器");
    const customer = await this.resolveCustomer(actorContext);
    return this.callUpstream("帳務系統", () => this.dependencies.accounts!.order(customer, orderId));
  }

  /** 客服核准後審核（接受）客戶的待處理訂單。 */
  async acceptMyOrder(actorContext: ActorContext, orderId: string): Promise<{ orderId: string; status: string | null }> {
    if (!this.dependencies.orderReview) throw new MutationNotAllowedError();
    const customer = await this.resolveCustomer(actorContext);
    if (customer.access === "read_only") throw new AccountReadOnlyError();
    return this.callUpstream("帳務系統", () => this.dependencies.orderReview!.acceptOrder(customer, orderId));
  }

  /** 開機或重啟並觀察啟動結果（沿用 PteroAI 的確認方式）。和重啟共用頻率限制。 */
  async powerAndWatch(actorContext: ActorContext, serviceRef: string, power: "start" | "restart"): Promise<{ state: string; lines: string[] }> {
    const mutations = this.dependencies.gameServerMutations;
    if (!mutations?.powerAndWatch) throw new MutationNotAllowedError();
    const server = await this.getMyServer(actorContext, serviceRef);
    if (power === "start" && server.status !== "offline") throw new MutationNotAllowedError(server.status);
    const now = Date.now();
    if (now - (this.#restartAt.get(server.serverRef) ?? 0) < 120_000) throw new MutationRateLimitedError();
    this.#restartAt.set(server.serverRef, now);
    return this.callUpstream("遊戲伺服器面板", () => mutations.powerAndWatch!(server, power, actorContext));
  }

  /** Called only by the approval workflow after it has consumed a single-use approval. */
  async executeApprovedMutation(actorContext: ActorContext, operation: MutationOperation, binding: { customerRef: string; serverRef: string }): Promise<unknown> {
    if (!Value.Check(MutationOperationSchema, operation) || !this.dependencies.gameServerMutations) {
      throw new MutationNotAllowedError();
    }
    const customer = await this.resolveCustomer(actorContext);
    const server = await this.getMyServer(actorContext, operation.serviceRef);
    if (customer.customerRef !== binding.customerRef || server.serverRef !== binding.serverRef) throw new MutationNotAllowedError();
    if (server.serviceRef !== operation.serviceRef) throw new ServiceNotOwnedError();
    if (operation.operation === "update_startup_variable") {
      if (!this.dependencies.gameServerFiles) throw new MutationNotAllowedError();
      const startup = await this.callUpstream("遊戲伺服器啟動設定介接器", () =>
        this.dependencies.gameServerFiles!.getStartupConfig(server, actorContext));
      const variable = startup.variables.find((item) => item.key === operation.key);
      if (!variable?.editable) throw new MutationNotAllowedError();
    }
    if (operation.operation === "update_docker_image") {
      // 只能換成這個伺服器類型（egg）允許的映像。
      if (!this.dependencies.gameServerFiles) throw new MutationNotAllowedError();
      const startup = await this.callUpstream("遊戲伺服器啟動設定介接器", () =>
        this.dependencies.gameServerFiles!.getStartupConfig(server, actorContext));
      if (!startup.dockerImages.includes(operation.image)) throw new MutationNotAllowedError();
    }
    const result = await this.callUpstream("遊戲伺服器面板", () =>
      this.dependencies.gameServerMutations!.execute(operation, server, actorContext)
    );
    // 面板已經接受這個操作；之後讀狀態失敗或狀態不明（例如重新安裝、切換映像期間）不代表操作失敗，
    // 不能回報失敗，否則代理會以為沒做成而重複操作或一直請真人確認。結果交由呼叫端再查狀態。
    return result;
  }

  /** Low-risk, reversible remediation. Ownership and active state are checked immediately before execution. */
  async restartMyServer(actorContext: ActorContext, serviceRef: string): Promise<void> {
    if (!this.dependencies.gameServerMutations) throw new MutationNotAllowedError();
    const server = await this.getMyServer(actorContext, serviceRef);
    if (!["running"].includes(server.status)) throw new MutationNotAllowedError(server.status);
    const key = server.serverRef;
    const now = Date.now();
    const previous = this.#restartAt.get(key) ?? 0;
    if (now - previous < 120_000) throw new MutationRateLimitedError();
    // Reserve the cooldown before the provider call. A timeout or failed
    // readback may leave the provider mutation uncertain, so never retry it
    // immediately from the same actor/service pair.
    this.#restartAt.set(key, now);
    await this.callUpstream("遊戲伺服器變更介接器", () =>
      this.dependencies.gameServerMutations!.restart(server, actorContext)
    );
    // Read back through the same ownership path before reporting the request as
    // accepted. This does not claim the incident is fixed; it only confirms that
    // the target is still resolvable and the provider returned a known status.
    const verified = await this.getMyServer(actorContext, serviceRef);
    if (!Value.Check(GameServerSchema, verified) || verified.status === "unknown") {
      throw new UpstreamUnavailableError("遊戲伺服器變更結果驗證");
    }
  }

  private async callUpstream<T>(provider: string, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      if (error instanceof SupportDomainError) {
        throw error;
      }
      // 介接器標記為可公開的拒絕原因（已清理），讓代理能說明為什麼失敗。
      const detail = (error as { detail?: unknown } | null)?.detail;
      if (typeof detail === "string" && detail) throw new UpstreamRejectedError(provider, detail);
      if (error instanceof Error && (error.name === "WhmcsPermissionError" || error.name === "WhmcsInvoicePermissionError")) {
        throw new ProviderPermissionDeniedError((error as { action?: string }).action ?? provider);
      }

      // An arbitrary port failure may contain raw credentials/customer information.
      // 不保留原始錯誤，只留下挑過的安全摘要給排查紀錄。
      throw new UpstreamUnavailableError(provider, upstreamDiagnostic(error));
    }
  }
}
