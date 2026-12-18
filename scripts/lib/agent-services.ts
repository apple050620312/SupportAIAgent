import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ToolFailure, isActionKind, type ActionExecutor, type CustomerTools, type KnowledgePassage, type KnowledgeRetriever } from "@support-ai-agent/agent";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AccountQuerySchema, BasicOperationSchemas, MutationOperationSchema, ServerOperationSchemas, ServerQuerySchema, type AccountQuery, type ActorContext, type MutationOperation, type ServerQuery } from "@support-ai-agent/contracts";
import { PERMISSION_MODES, type ActionRecord, type AgentStore, type PermissionMode, type TicketRecord } from "@support-ai-agent/store";
import { SupportDomainError } from "../../apps/support-core/dist/src/domain/errors.js";
import type { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";

/** Support Core 的網域錯誤轉成可以讓模型看到的說明；其他錯誤一律通用化。 */
/** 工具或操作失敗時記錄原始錯誤（給客戶與代理看的訊息會簡化，排查要靠這份紀錄）。 */
let failureLogger: ((event: Record<string, unknown>) => void) | null = null;
export function setFailureLogger(logger: ((event: Record<string, unknown>) => void) | null): void { failureLogger = logger; }

/** 上游失敗原因的安全摘要（Support Core 已挑過欄位；這裡再檢查一次型別，只收短代碼與數字）。 */
export function failureCause(error: unknown): Record<string, string | number> | undefined {
  const diagnostic = (error as { diagnostic?: unknown } | null)?.diagnostic;
  if (!diagnostic || typeof diagnostic !== "object") return undefined;
  const entries = Object.entries(diagnostic as Record<string, unknown>).filter((entry): entry is [string, string | number] =>
    (typeof entry[1] === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/u.test(entry[1])) || (typeof entry[1] === "number" && Number.isInteger(entry[1])));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function publicFailure(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error;
  try {
    const cause = failureCause(error);
    failureLogger?.({ event: "tool_failure", code: error instanceof SupportDomainError ? error.code : null,
      error: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 400), ...(cause ? { cause } : {}) });
  } catch { /* 紀錄失敗不影響處理 */ }
  if (error instanceof SupportDomainError) {
    switch (error.code) {
      case "IDENTITY_NOT_LINKED":
        return new ToolFailure("這個 Discord 帳號尚未綁定超大咖託管客戶帳號，無法查詢帳戶資料。請客戶到會員中心綁定 Discord，或提供訂單資訊讓真人協助。");
      case "SERVICE_NOT_FOUND":
      case "SERVICE_NOT_OWNED":
        return new ToolFailure("找不到這個服務，或它不屬於這位客戶。請先用 list_my_services 確認。");
      case "SERVER_NOT_FOUND":
        return new ToolFailure("這個服務目前沒有可用的遊戲伺服器（可能未啟用、已暫停或不是遊戲伺服器）。");
      case "ACCOUNT_READ_ONLY":
        return new ToolFailure("這位客戶的帳戶目前未啟用（常見原因是服務都已到期或停用），只能查帳單、訂單與服務狀態；伺服器內容（日誌、檔案、設定）與任何操作都不開放。需要取回檔案、恢復服務或其他處理時請改問真人。");
      case "INVOICE_PERMISSION_DENIED":
        return new ToolFailure("帳單系統目前沒有開放查詢權限，請改問真人客服。");
      case "MUTATION_RATE_LIMITED":
        return new ToolFailure("這台伺服器剛操作過，請等兩分鐘後再試。");
      case "MUTATION_NOT_ALLOWED": {
        const status = (error as SupportDomainError & { serverStatus?: string }).serverStatus;
        if (status) return new ToolFailure(status === "offline"
          ? "伺服器目前是關閉（offline）狀態，沒有在運行，不能重啟；要開機請用開機操作。"
          : `伺服器目前狀態是 ${status}（running 是運行中、starting 是正在啟動、stopping 是正在關閉），已經在運作或正在切換，不需要再開機；等一下再查狀態與日誌，不要當成系統故障。`);
        return new ToolFailure("目前的狀態不允許這個操作（例如伺服器沒有在運行就無法重啟）。");
      }
      case "KNOWLEDGE_NOT_FOUND":
        return new ToolFailure("找不到這份文件。");
      case "UPSTREAM_UNAVAILABLE": {
        // 依失敗原因給具體說明，避免代理把「路徑打錯」「檔案太大」當成系統故障去問真人（客服單 8266）。
        const cause = failureCause(error);
        const provider = (error as SupportDomainError & { provider?: string }).provider ?? "";
        const files = /檔案|日誌/u.test(provider);
        if (files && cause?.reason === "response") return new ToolFailure("回應太大或格式不對（例如檔案超過 256 KB、資料夾裡超過 1000 個項目，或不是文字檔），不是系統故障。日誌請用 get_server_logs；大檔案請改讀其他較小的檔案，或請客戶自己下載查看。");
        if (files && cause?.reason === "http" && (cause.httpStatus === 404 || cause.httpStatus === 500)) return new ToolFailure("面板找不到或無法讀取這個路徑：這個面板對不存在的檔案或資料夾會回錯誤，多半是路徑或名稱打錯（注意簡繁體、全形符號、大小寫）。先用 list_files 列出上一層確認實際名稱再試；上一層也列不出來，才是面板或節點有問題。");
        return new ToolFailure("相關系統暫時無法連線，請稍後再試或請真人協助。");
      }
      case "UPSTREAM_REJECTED":
        return new ToolFailure(`系統拒絕了這個請求：${(error as SupportDomainError & { detail?: string }).detail ?? "沒有說明"}`);
      case "PROVIDER_PERMISSION_DENIED":
        return new ToolFailure("帳務系統目前沒有開放這項查詢的權限，請改問真人客服。");
    }
  }
  return new ToolFailure("查詢暫時失敗，請稍後再試或改用其他方式確認。");
}

export function actorFor(ticket: TicketRecord): ActorContext {
  return { actor: { discordUserId: ticket.customerId }, correlationId: randomUUID() };
}

/**
 * 綁定客服單客戶的帳戶工具（ADR 0010）。身分一律取自已驗證的開單者；
 * 模型提供的服務代號由 HostingSupportService 核對歸屬。
 */
export function customerToolsFor(ticket: TicketRecord, support: HostingSupportService, store: AgentStore,
  onPermissionChanged?: (ticket: TicketRecord, from: PermissionMode, to: PermissionMode, quote: string) => Promise<void>): CustomerTools {
  const actor = () => actorFor(ticket);
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) { throw publicFailure(error); }
  };
  /** 查看伺服器內容前，客戶必須已在免責聲明後選擇授權（唯讀以上）。 */
  function requireServerAccess(): void {
    const mode: PermissionMode | null = store.getTicket(ticket.channelId)?.permissionMode ?? null;
    if (mode === null) throw new ToolFailure("還沒取得客戶授權查看伺服器。請用 request_server_access 說明你要看什麼，讓客戶看免責聲明並選擇授權方式。");
    if (mode === "declined") throw new ToolFailure("客戶不同意 AI 查看或操作伺服器，只能用文字引導；客戶明確改口時再用 request_server_access。");
  }
  async function activeServiceRef(requested?: string): Promise<string> {
    if (requested) return requested;
    const current = store.getTicket(ticket.channelId)?.serviceRef;
    if (current) return current;
    // 只有一個有效的遊戲伺服器服務時自動選定。
    const services = (await support.listMyServices(actor())).filter(service => service.status === "active" && service.runtimeProvider === "pterodactyl");
    if (services.length === 1) {
      store.updateTicket(ticket.channelId, { serviceRef: services[0]!.serviceRef });
      return services[0]!.serviceRef;
    }
    throw new ToolFailure(services.length
      ? "客戶有多個伺服器，尚未選定。請先用 list_my_services 列出，能從對話判斷就 select_service，否則請客戶指出是哪一台。"
      : "客戶沒有有效的遊戲伺服器服務。");
  }
  return {
    listServices: () => guard(async () => {
      const selected = store.getTicket(ticket.channelId)?.serviceRef ?? null;
      return (await support.listMyServices(actor())).map(service => ({
        serviceRef: service.serviceRef, name: service.displayName, status: service.status,
        gameServer: service.runtimeProvider === "pterodactyl", selected: service.serviceRef === selected
      }));
    }),
    selectService: serviceRef => guard(async () => {
      const service = await support.getMyService(actor(), serviceRef);
      // 換了服務時，服務名稱也跟著換，知識的適用範圍才會正確。
      const current = store.getTicket(ticket.channelId);
      store.updateTicket(ticket.channelId, { serviceRef: service.serviceRef,
        ...(current?.serviceRef !== service.serviceRef ? { serviceLabel: service.displayName.slice(0, 200) } : {}) });
      return { selected: service.serviceRef, name: service.displayName, status: service.status };
    }),
    getServerStatus: serviceRef => guard(async () => {
      const server = await support.getMyServer(actor(), await activeServiceRef(serviceRef));
      return { serviceRef: server.serviceRef, name: server.displayName, status: server.status };
    }),
    getServerResources: serviceRef => guard(async () => {
      const server = await support.getMyServer(actor(), await activeServiceRef(serviceRef));
      const resources = server.resources;
      if (!resources) return { status: server.status, note: "伺服器沒有在運行，沒有即時用量。" };
      const mb = (bytes: number | undefined) => bytes === undefined ? null : Math.round(bytes / 1_048_576);
      return { status: server.status, cpuPercent: Math.round(resources.cpuPercent), memoryMB: mb(resources.memoryBytes),
        memoryLimitMB: mb(resources.memoryLimitBytes), diskMB: mb(resources.diskBytes), diskLimitMB: mb(resources.diskLimitBytes) };
    }),
    getServerLogs: serviceRef => guard(async () => { requireServerAccess(); return (await support.getServerLogs(actor(), await activeServiceRef(serviceRef))).lines.join("\n"); }),
    listFiles: (path, serviceRef) => guard(async () => { requireServerAccess(); return support.listMyFiles(actor(), await activeServiceRef(serviceRef), path); }),
    readFile: (path, serviceRef) => guard(async () => { requireServerAccess(); return support.readMyFile(actor(), await activeServiceRef(serviceRef), path); }),
    getStartupConfig: serviceRef => guard(async () => { requireServerAccess(); return support.getMyStartupConfig(actor(), await activeServiceRef(serviceRef)); }),
    queryServer: (topic, params, serviceRef) => guard(async () => {
      requireServerAccess();
      const query = { topic, ...params } as ServerQuery;
      if (!Value.Check(ServerQuerySchema, query)) throw new ToolFailure("查詢參數不正確：schedule 需要排程 id、file_download_link 需要 / 開頭的 path、backup_download_link 需要備份 uuid。");
      return support.queryMyServer(actor(), await activeServiceRef(serviceRef), query);
    }),
    queryAccount: (topic, params) => guard(async () => {
      const query = { topic, ...params } as AccountQuery;
      if (!Value.Check(AccountQuerySchema, query)) throw new ToolFailure("查詢參數不正確：invoice 需要 invoiceId。");
      return support.queryMyAccount(actor(), query);
    }),
    setPermissionMode: (mode, quote) => guard(() => {
      const current = store.getTicket(ticket.channelId);
      if (!current?.permissionMode) throw new ToolFailure("客戶還沒看過免責聲明，請先用 request_server_access 讓他選擇。");
      if (!(PERMISSION_MODES as readonly string[]).includes(mode)) throw new ToolFailure("沒有這個授權方式。");
      // 放寬授權（例如改成交給 AI 審核）需要客戶一整則訊息明確表示；收緊只要引用出自客戶即可。
      const loosening = PERMISSION_RANK[mode]! > PERMISSION_RANK[current.permissionMode]!;
      if (!quoteFromCustomer(store, ticket.channelId, quote, loosening)) throw new ToolFailure("找不到客戶說過這句話。只有客戶在最近的訊息中明確表示時才能調整授權，請逐字引用。");
      store.updateTicket(ticket.channelId, { permissionMode: mode });
      store.logEvent("permission_set", ticket.channelId, { mode, by: "customer", via: "conversation" });
      if (current.permissionMode !== mode) void onPermissionChanged?.(current, current.permissionMode, mode, quote).catch(() => undefined);
      return Promise.resolve({ permissionMode: mode, note: "已依客戶的明確授權調整" });
    })
  };
}

/** 比對引用時忽略空白、標點與大小寫。 */
function normalizeQuote(text: string): string { return text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase(); }

/** 引用必須出自客戶最近幾則訊息（AI 最後一次發言之後，或最近 3 則）。 */
export function quoteFromCustomer(store: AgentStore, channelId: string, quote: string, wholeMessage = false): boolean {
  const wanted = normalizeQuote(quote);
  if (wanted.length < 2) return false;
  const transcript = store.transcript(channelId, 30);
  const customer = transcript.filter(message => message.role === "customer").slice(-3).map(message => normalizeQuote(message.content));
  return customer.some(text => wholeMessage ? text === wanted : text.includes(wanted));
}

const PERMISSION_RANK: Readonly<Record<string, number>> = { declined: 0, read_only: 1, ask: 2, auto: 3 };

const BOOLEAN_PARAMS = new Set(["truncate", "locked", "isActive", "onlyWhenOnline", "continueOnFailure", "skipScripts"]);
const LIST_PARAMS = new Set(["files", "permissions"]);
const SERVICE_PLACEHOLDER = "whmcs-service:1";

/** 模型給的字串參數轉成操作需要的型別（布林、整數、清單）。 */
function typedParams(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(params)) {
    if (typeof raw !== "string") { result[key] = raw; continue; }
    const value = raw.trim();
    if (BOOLEAN_PARAMS.has(key)) result[key] = value === "true" ? true : value === "false" ? false : value;
    else if (key === "timeOffset") result[key] = /^\d+$/u.test(value) ? Number(value) : value;
    else if (LIST_PARAMS.has(key)) {
      let list: unknown = null;
      if (value.startsWith("[")) { try { list = JSON.parse(value); } catch { list = null; } }
      result[key] = Array.isArray(list) ? list : value.split(/[,\n]/u).map(item => item.trim()).filter(Boolean);
    } else result[key] = key === "content" || key === "value" || key === "payload" || key === "notes" ? raw : value;
  }
  return result;
}

/** 代理的操作請求轉成 Support Core 的型別化操作；restart、start 與 accept_order 走專用流程。 */
export function mutationFor(action: Pick<ActionRecord, "kind" | "serviceRef" | "params">): MutationOperation | { special: "restart" | "start" | "accept_order"; orderId?: string } {
  const params = typedParams(action.params);
  switch (action.kind) {
    case "restart": case "start": return { special: action.kind };
    case "accept_order": {
      const orderId = typeof params.orderId === "string" ? params.orderId : "";
      if (!/^[1-9][0-9]{0,15}$/u.test(orderId)) throw new ToolFailure("orderId 必須是訂單 ID（數字）");
      return { special: "accept_order", orderId };
    }
    case "stop": case "kill": return { operation: "power", serviceRef: action.serviceRef, action: action.kind };
    case "reinstall": case "assign_allocation": case "fix_stuck_install":
      return { operation: action.kind, serviceRef: action.serviceRef };
    case "update_startup_variable":
      return { operation: "update_startup_variable", serviceRef: action.serviceRef, key: params.key, value: params.value ?? "" } as MutationOperation;
    default: {
      // 只接受代理操作目錄內的種類（不含停權／解除停權）；參數不得覆寫操作種類與服務。
      if (!isActionKind(action.kind)) throw new ToolFailure(`沒有 ${action.kind} 這個操作`);
      if ("operation" in params || "serviceRef" in params) throw new ToolFailure("參數不可包含 operation 或 serviceRef");
      const operation = { ...params, operation: action.kind, serviceRef: action.serviceRef } as MutationOperation;
      const problem = operationProblem(operation);
      if (problem) throw new ToolFailure(problem);
      return operation;
    }
  }
}

/** 驗證型別化操作；用該操作自己的結構產生指出欄位的錯誤說明（聯集結構的錯誤訊息看不出哪個欄位有問題）。 */
function operationProblem(operation: MutationOperation): string | null {
  if (Value.Check(MutationOperationSchema, operation)) return null;
  const name = (operation as { operation?: unknown }).operation;
  const specific = [...BasicOperationSchemas, ...ServerOperationSchemas].find(schema => {
    const literal = schema.properties.operation as { const?: unknown; anyOf?: { const?: unknown }[] };
    return literal.const === name || literal.anyOf?.some(option => option.const === name);
  }) as TSchema | undefined;
  const first = specific ? [...Value.Errors(specific, operation)][0] : undefined;
  return first ? `${first.path.slice(1) || String(name)}：${first.message}` : `${String(name)} 的參數不正確`;
}

/** 送出操作請求前檢查參數（用占位的服務代號，實際服務在執行時才核對歸屬）。 */
export function validateActionParams(kind: string, params: Readonly<Record<string, string>>): string | null {
  try {
    const operation = mutationFor({ kind, serviceRef: SERVICE_PLACEHOLDER, params });
    if ("special" in operation) return null;
    return operationProblem(operation);
  } catch (error) {
    return error instanceof ToolFailure ? error.publicMessage : "參數不正確";
  }
}

function describe(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text;
}

/** 正式模式的操作執行器。執行前重新解析客戶與伺服器，執行後讀回狀態。 */
export function coreActionExecutor(support: HostingSupportService): ActionExecutor {
  return {
    async execute(ticket, action) {
      const actor = actorFor(ticket);
      try {
        const operation = mutationFor(action);
        if ("special" in operation) {
          if (operation.special === "accept_order") {
            const result = await support.acceptMyOrder(actor, operation.orderId!);
            return `訂單 ${result.orderId} 目前狀態：${result.status ?? "未知"}`;
          }
          // 開機／重啟後看主控台到伺服器進入 running、停下或逾時（沿用 PteroAI 的確認方式）。
          const watched = await support.powerAndWatch(actor, action.serviceRef, operation.special);
          return `伺服器狀態：${watched.state}${watched.state === "running" ? "（已正常啟動）" : ""}\n主控台最後輸出：\n${watched.lines.slice(-40).join("\n")}`;
        }
        const customer = await support.resolveCustomer(actor);
        const server = await support.getMyServer(actor, action.serviceRef);
        const result = await support.executeApprovedMutation(actor, operation, { customerRef: customer.customerRef, serverRef: server.serverRef });
        // 操作已經成功；之後讀狀態失敗（例如重新安裝中面板暫時拒絕查詢）不能把整個操作當成失敗。
        const after = await support.getMyServer(actor, action.serviceRef).then(found => found.status, (error: unknown) => {
          publicFailure(error);
          return action.kind === "reinstall" ? "重新安裝進行中（安裝期間無法讀取狀態，請稍後用 get_server_status 確認）" : "暫時無法讀取";
        });
        return `完成。${describe(result)}\n伺服器目前狀態：${after}`;
      } catch (error) {
        throw new Error(publicFailure(error).publicMessage);
      }
    }
  };
}

/** 移除文件中的圖片與 HTML 標籤：AI 看不到圖，只會佔掉篇幅。 */
export function stripDocImages(text: string): string {
  return text.replace(/!\[[^\]]*\]\([^)]*\)/gu, "").replace(/<img\b[^>]*>/giu, "").replace(/\n{3,}/gu, "\n\n").trim();
}

/** 官方說明文件的網址（知識庫由 scripts/import-docs.ts 依官方文件路徑產生）。 */
export function officialDocUrl(source: string): string | null {
  if (!/^[\w/-]+\.md$/u.test(source)) return null;
  const path = source.replace(/\.md$/u, "").replace(/(^|\/)index$/u, "");
  return `https://docs.coffeehost.net/docs${path ? `/${path}` : ""}`;
}

/** 從文件索引（.kb-index/passages.json）整理官方說明文件的所有頁面標題與網址，給代理的 list_doc_pages 使用。 */
export async function loadDocPages(indexPath: string): Promise<{ title: string; url: string }[]> {
  const raw = JSON.parse(await readFile(indexPath, "utf8")) as { passages?: { source?: string; title?: string }[] };
  const pages = new Map<string, string>();
  for (const passage of raw.passages ?? []) {
    const url = passage.source ? officialDocUrl(passage.source) : null;
    if (url && !pages.has(url)) pages.set(url, (passage.title ?? "").trim() || url);
  }
  return [...pages].map(([url, title]) => ({ title, url })).sort((left, right) => left.url.localeCompare(right.url));
}

/** 官方說明文件知識庫（Markdown／語意索引），正確率最高的依據。 */
export function docsRetriever(knowledge: SupportKnowledgeService): KnowledgeRetriever {
  return {
    async search(query, limit, signal) {
      const result = await knowledge.search({ query: query.slice(0, 300), limit: Math.min(8, Math.max(1, limit)) }, signal);
      return result.matches.map((match, index): KnowledgePassage => {
        const url = officialDocUrl(match.source);
        return { id: "", origin: "docs", title: match.heading && match.heading !== match.title ? `${match.title} › ${match.heading}` : match.title,
          text: `${url ? `網址：${url}\n` : ""}${stripDocImages(match.excerpt)}`, ref: match.articleRef, score: 1 - index * 0.05,
          ...(match.teachingDate ? { date: match.teachingDate } : {}) };
      });
    },
    async read(ref, signal) {
      if (!/^kb:[0-9a-f]{64}$/u.test(ref)) return null;
      try {
        const article = await knowledge.read({ articleRef: ref, maxLines: 120 }, signal);
        return `${article.title}\n\n${stripDocImages(article.content)}`;
      } catch { return null; }
    }
  };
}
