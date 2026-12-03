export type SupportErrorCode =
  | "KNOWLEDGE_NOT_FOUND"
  | "IDENTITY_NOT_LINKED"
  | "INVOICE_PERMISSION_DENIED"
  | "SERVICE_NOT_FOUND"
  | "SERVICE_NOT_OWNED"
  | "SERVER_NOT_FOUND"
  | "MUTATION_NOT_ALLOWED"
  | "MUTATION_RATE_LIMITED"
  | "UPSTREAM_UNAVAILABLE";

export abstract class SupportDomainError extends Error {
  abstract readonly code: SupportErrorCode;

  protected constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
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

export class UpstreamUnavailableError extends SupportDomainError {
  readonly code = "UPSTREAM_UNAVAILABLE" as const;
  readonly provider: string;

  constructor(provider: string, options?: ErrorOptions) {
    super(`目前無法使用${provider}`, options);
    this.provider = provider;
  }
}

export class MutationNotAllowedError extends SupportDomainError {
  readonly code = "MUTATION_NOT_ALLOWED" as const;
  constructor() { super("此客服操作需要符合該操作的核准"); }
}

export class MutationRateLimitedError extends SupportDomainError {
  readonly code = "MUTATION_RATE_LIMITED" as const;
  constructor() { super("近期已提出此客服操作"); }
}

export class KnowledgeNotFoundError extends SupportDomainError {
  readonly code = "KNOWLEDGE_NOT_FOUND" as const;
  constructor() { super("此知識庫文章或指定行數已無法使用，請重新搜尋"); }
}
