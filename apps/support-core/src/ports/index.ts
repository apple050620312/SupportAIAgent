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

export interface GameServerProvider {
  findForOwnedService(
    service: HostingService,
    actorContext: ActorContext
  ): Promise<GameServer | null>;
}

/** State-changing provider capability. The Core calls it only after ownership is re-resolved. */
export interface GameServerMutationProvider {
  restart(server: GameServer, actorContext: ActorContext): Promise<void>;
  /** 回傳給代理看的結果摘要（可省略）。 */
  execute(operation: MutationOperation, server: GameServer, actorContext: ActorContext): Promise<unknown>;
  /** 送出開機／重啟並觀察到 running、停下或逾時，回傳期間的主控台輸出（已遮蔽）。 */
  powerAndWatch?(server: GameServer, power: "start" | "restart", actorContext: ActorContext): Promise<{ state: string; lines: string[] }>;
}

/** 伺服器的唯讀查詢（客戶在面板上看得到的資料）。 */
export interface GameServerQueryProvider {
  query(server: GameServer, query: ServerQuery, actorContext: ActorContext): Promise<unknown>;
}

/** 客戶帳戶（帳單、訂單、交易、網域等）的唯讀查詢；客戶由 Core 解析後傳入。 */
export interface AccountQueryProvider {
  query(customer: CustomerIdentity, query: AccountQuery, actorContext: ActorContext): Promise<unknown>;
  order(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; number: string | null; status: string | null; paymentStatus: string | null;
    amount: string | null; invoiceId: string | null; items: string[] }>;
}

/** 審核（接受）待處理訂單；只在客服核准後呼叫。 */
export interface OrderReviewProvider {
  acceptOrder(customer: CustomerIdentity, orderId: string): Promise<{ orderId: string; status: string | null }>;
}

export interface GameServerFileProvider {
  listFiles(server: GameServer, path: string, actorContext: ActorContext): Promise<FileListResponse>;
  readFile(server: GameServer, path: string, actorContext: ActorContext): Promise<FileContentsResponse>;
  getStartupConfig(server: GameServer, actorContext: ActorContext): Promise<StartupConfigResponse>;
}

/** No generic query capability; records remain internal until Core checks ownership. */
export interface InvoiceProvider {
  find(invoiceRef: string, actor: ActorContext): Promise<{ customerRef: string; invoice: OwnInvoice } | null>;
}
export interface RedactedServerLogProvider {
  /** Adapter must redact secrets/PII before returning bounded untrusted lines. */
  read(server: GameServer, actor: ActorContext): Promise<RedactedServerLogs>;
}
