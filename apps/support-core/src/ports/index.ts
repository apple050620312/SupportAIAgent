import type {
  OwnInvoice, RedactedServerLogs,
  ActorContext,
  CustomerIdentity,
  GameServer,
  HostingService,
  HandoffRequest,
  FileContentsResponse,
  FileListResponse,
  MutationOperation,
  StartupConfigResponse,
  TicketScope,
  TicketSnapshot,
  SupportAuditEvent,
  ServerQuery,
  AccountQuery
} from "@support-ai-agent/contracts";
import type { KnowledgeSearchRequest, KnowledgeSearchResponse, KnowledgeReadRequest, KnowledgeReadResponse } from "@support-ai-agent/contracts";

/** Operator-reviewed shared documentation only; never customer records or authority. */
export interface SupportKnowledgeProvider {
  search(request: KnowledgeSearchRequest, signal?: AbortSignal): Promise<KnowledgeSearchResponse>;
  read(request: KnowledgeReadRequest, signal?: AbortSignal): Promise<KnowledgeReadResponse | null>;
}

export interface SupportAuditRecorder {
  /** Best effort only; implementations must bound waiting and discard raw failures. */
  record(event: SupportAuditEvent): Promise<void>;
}

export interface CustomerIdentityResolver {
  resolveActor(actorContext: ActorContext): Promise<CustomerIdentity | null>;
}

export interface TicketAccessProvider {
  read(scope: TicketScope): Promise<TicketSnapshot | null>;
  handoff(scope: TicketScope, request: HandoffRequest): Promise<void>;
}

export interface HostingServiceProvider {
  listForCustomer(
    customer: CustomerIdentity,
    actorContext: ActorContext
  ): Promise<readonly HostingService[]>;

  findByReference(
    serviceRef: string,
    actorContext: ActorContext
  ): Promise<HostingService | null>;
}

declare const ownershipVerified: unique symbol;
/**
 * 已在 Support Core 核對過歸屬（這台伺服器屬於目前這位客戶）的伺服器。
 * 只有 HostingSupportService 在歸屬檢查通過後才會產生這個型別；所有會碰到伺服器的介接器方法都只接受它，
 * 以後新增功能時若漏掉歸屬檢查、直接把伺服器交給介接器，TypeScript 就會編譯失敗。
 */
export type OwnedGameServer = GameServer & { readonly [ownershipVerified]: true };

export interface GameServerProvider {
  findForOwnedService(
    service: HostingService,
    actorContext: ActorContext
  ): Promise<GameServer | null>;
}

/** State-changing provider capability. The Core calls it only after ownership is re-resolved. */
export interface GameServerMutationProvider {
  restart(server: OwnedGameServer, actorContext: ActorContext): Promise<void>;
  /** 回傳給代理看的結果摘要（可省略）。 */
  execute(operation: MutationOperation, server: OwnedGameServer, actorContext: ActorContext): Promise<unknown>;
  /** 送出開機／重啟並觀察到 running、停下或逾時，回傳期間的主控台輸出（已遮蔽）。 */
  powerAndWatch?(server: OwnedGameServer, power: "start" | "restart", actorContext: ActorContext): Promise<{ state: string; lines: string[] }>;
}

/** 伺服器的唯讀查詢（客戶在面板上看得到的資料）。 */
export interface GameServerQueryProvider {
  query(server: OwnedGameServer, query: ServerQuery, actorContext: ActorContext): Promise<unknown>;
}

/** 客戶帳戶（帳單、訂單、交易、網域等）的唯讀查詢；客戶由 Core 解析後傳入。 */
/** 公開販售的方案與價格（不含客戶資料）。 */
export interface ProductCatalogProvider {
  products(keyword?: string): Promise<unknown>;
}

export interface AccountQueryProvider {
  query(customer: CustomerIdentity, query: AccountQuery, actorContext: ActorContext): Promise<unknown>;
  order(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; number: string | null; status: string | null; paymentStatus: string | null;
    amount: string | null; invoiceId: string | null; items: string[] }>;
}

/** 審核（接受）待處理訂單；只在客服核准後呼叫。 */
/** 訂單全自動審核（2026-12-15 擁有者決定）：WHMCS 待審訂單的讀取、接受與寄信。 */
export interface PendingOrderItemView {
  readonly name: string | null; readonly module: string | null; readonly productId: string | null;
  readonly itemType: string | null; readonly cycle: string | null; readonly amount: string | null;
}
export interface PendingOrderView {
  readonly orderId: string; readonly number: string | null; readonly clientId: string; readonly date: string | null; readonly amount: string | null;
  readonly paymentStatus: string | null; readonly invoiceId: string | null; readonly promoCode: string | null; readonly items: readonly PendingOrderItemView[];
}
export interface OrderReviewContextView extends PendingOrderView {
  readonly status: string | null;
  readonly client: {
    readonly status: string | null; readonly firstName: string | null; readonly lastName: string | null; readonly company: string | null;
    readonly address1: string | null; readonly address2: string | null; readonly city: string | null; readonly state: string | null;
    readonly postcode: string | null; readonly country: string | null; readonly hasPhone: boolean; readonly emailVerified: boolean | null;
    readonly createdDate: string | null;
  };
  readonly invoice: { readonly status: string | null; readonly total: string | null; readonly balance: string | null; readonly credit: string | null;
    readonly paymentMethod: string | null; readonly paidAmount: string | null; readonly transactions: number } | null;
  readonly sameIpOtherClients: number;
  readonly profileHash: string;
}
export interface PendingOrderProvider {
  pendingOrders(): Promise<readonly PendingOrderView[]>;
  reviewContext(orderId: string): Promise<OrderReviewContextView>;
  orderStatus(orderId: string): Promise<string | null>;
  acceptPendingOrder(orderId: string): Promise<{ orderId: string; status: string | null }>;
  sendTemplateEmail(orderId: string, template: string): Promise<void>;
  moduleOf?(productName: string): Promise<string | null>;
}

export interface OrderReviewProvider {
  acceptOrder(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; status: string | null }>;
}

export interface GameServerFileProvider {
  listFiles(server: OwnedGameServer, path: string, actorContext: ActorContext): Promise<FileListResponse>;
  readFile(server: OwnedGameServer, path: string, actorContext: ActorContext): Promise<FileContentsResponse>;
  getStartupConfig(server: OwnedGameServer, actorContext: ActorContext): Promise<StartupConfigResponse>;
}

/** No generic query capability; records remain internal until Core checks ownership. */
export interface InvoiceProvider {
  find(invoiceRef: string, actor: ActorContext): Promise<{ customerRef: string; invoice: OwnInvoice } | null>;
}
export interface RedactedServerLogProvider {
  /** Adapter must redact secrets/PII before returning bounded untrusted lines. */
  read(server: OwnedGameServer, actor: ActorContext): Promise<RedactedServerLogs>;
}
