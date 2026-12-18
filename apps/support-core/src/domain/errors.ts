export type SupportErrorCode =
  | "KNOWLEDGE_NOT_FOUND"
  | "IDENTITY_NOT_LINKED"
  | "INVOICE_PERMISSION_DENIED"
  | "SERVICE_NOT_FOUND"
  | "SERVICE_NOT_OWNED"
  | "SERVER_NOT_FOUND"
  | "MUTATION_NOT_ALLOWED"
  | "MUTATION_RATE_LIMITED"
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_REJECTED"
  | "PROVIDER_PERMISSION_DENIED"
  | "ACCOUNT_READ_ONLY";

export abstract class SupportDomainError extends Error {
  abstract readonly code: SupportErrorCode;

  protected constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** 帳戶不是啟用中：只開放帳單、訂單與服務狀態的唯讀查詢。 */
export class AccountReadOnlyError extends SupportDomainError {
  readonly code = "ACCOUNT_READ_ONLY" as const;

  constructor() {
    super("此客戶帳戶未啟用，只能查詢帳單、訂單與服務狀態");
  }
}

export class IdentityNotLinkedError extends SupportDomainError {
  readonly code = "IDENTITY_NOT_LINKED" as const;

  constructor() {
    super("此 Discord 使用者尚未綁定客戶帳戶");
  }
}

export class ServiceNotFoundError extends SupportDomainError {
  readonly code = "SERVICE_NOT_FOUND" as const;

  constructor(message = "找不到指定的託管服務") {
    super(message);
  }
}

export class InvoicePermissionDeniedError extends SupportDomainError {
  readonly code = "INVOICE_PERMISSION_DENIED" as const;

  constructor() {
    super("帳單供應商拒絕查詢操作");
  }
}

export class ServiceNotOwnedError extends SupportDomainError {
  readonly code = "SERVICE_NOT_OWNED" as const;

  constructor() {
    super("指定的託管服務不屬於已驗證的客戶");
  }
}

export class ServerNotFoundError extends SupportDomainError {
  readonly code = "SERVER_NOT_FOUND" as const;

  constructor() {
    super("找不到此自有託管服務對應的遊戲伺服器");
  }
}

/** 上游失敗原因的安全摘要：只有短代碼與 HTTP 狀態碼，不含原始訊息、回應內文或憑證。 */
export type UpstreamDiagnostic = Readonly<Record<string, string | number>>;

const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/u;

/** 從介接器的錯誤挑出固定的安全欄位（錯誤類型、失敗階段、HTTP 狀態碼、result 類型、連線錯誤代碼）。 */
export function upstreamDiagnostic(error: unknown): UpstreamDiagnostic | undefined {
  if (!error || typeof error !== "object") return undefined;
  const source = error as Record<string, unknown>;
  const extra = (source.diagnostic && typeof source.diagnostic === "object" ? source.diagnostic : {}) as Record<string, unknown>;
  const token = (value: unknown) => typeof value === "string" && SAFE_TOKEN.test(value) ? value : undefined;
  const status = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 100 && value < 600 ? value : undefined;
  const picked: Record<string, string | number | undefined> = {
    name: token(source.name), reason: token(source.reason),
    httpStatus: status(source.httpStatus) ?? status(extra.httpStatus),
    result: token(extra.result), errorName: token(extra.errorName), errorCode: token(extra.errorCode)
  };
  const entries = Object.entries(picked).filter((entry): entry is [string, string | number] => entry[1] !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export class UpstreamUnavailableError extends SupportDomainError {
  readonly code = "UPSTREAM_UNAVAILABLE" as const;
  readonly provider: string;
  /** 排查用的安全摘要（見 upstreamDiagnostic）；不保留原始錯誤。 */
  readonly diagnostic: UpstreamDiagnostic | undefined;

  constructor(provider: string, diagnostic?: UpstreamDiagnostic) {
    super(`目前無法使用${provider}`);
    this.provider = provider;
    this.diagnostic = diagnostic;
  }
}

export class MutationNotAllowedError extends SupportDomainError {
  readonly code = "MUTATION_NOT_ALLOWED" as const;
  /** 因伺服器目前狀態不允許時附上狀態（例如已經在啟動中還要開機），讓代理知道不用重試。 */
  readonly serverStatus: string | undefined;
  constructor(serverStatus?: string) { super("此客服操作需要符合該操作的核准"); this.serverStatus = serverStatus; }
}

export class MutationRateLimitedError extends SupportDomainError {
  readonly code = "MUTATION_RATE_LIMITED" as const;
  constructor() { super("近期已提出此客服操作"); }
}

export class KnowledgeNotFoundError extends SupportDomainError {
  readonly code = "KNOWLEDGE_NOT_FOUND" as const;
  constructor() { super("此知識庫文章或指定行數已無法使用，請重新搜尋"); }
}

/** 上游（面板、帳務系統）拒絕了請求，附上清理過的原因讓代理說明。 */
export class UpstreamRejectedError extends SupportDomainError {
  readonly code = "UPSTREAM_REJECTED" as const;
  constructor(readonly provider: string, readonly detail: string) { super(`${provider}拒絕了請求：${detail}`); }
}

/** 介接帳號沒有開放這個動作的權限（例如 WHMCS API 角色）。 */
export class ProviderPermissionDeniedError extends SupportDomainError {
  readonly code = "PROVIDER_PERMISSION_DENIED" as const;
  constructor(readonly action: string) { super(`介接帳號沒有 ${action} 的權限`); }
}
