import type { HostingServiceStatus, OwnInvoice, ServerStatus } from "@support-ai-agent/contracts";

/** 問候摘要的查詢來源：全部唯讀，任一查詢失敗不影響其他查詢。 */
export interface TicketGreetingLookups {
  identity(): Promise<{ linked: boolean } | undefined>;
  services(): Promise<readonly TicketGreetingService[] | undefined>;
  servers(): Promise<readonly TicketGreetingServer[] | undefined>;
  invoice(): Promise<OwnInvoice | undefined>;
}

export interface TicketGreetingService {
  readonly displayName: string;
  readonly status: HostingServiceStatus;
  readonly runtimeProvider?: "pterodactyl";
  readonly serviceRef: string;
}

export interface TicketGreetingServer {
  readonly displayName: string;
  readonly status: ServerStatus;
  readonly serviceRef: string;
}

export interface TicketGreetingContext {
  /** Discord 顯示名稱；取不到時問候不具名。 */
  readonly displayName?: string;
  /** 身分已確認，或任一客戶範圍查詢成功即視為已綁定。 */
  readonly linked: boolean;
  /** undefined 表示查詢失敗；空陣列表示查詢成功但名下沒有。 */
  readonly services?: readonly TicketGreetingService[];
  readonly servers?: readonly TicketGreetingServer[];
  /** "unavailable" 表示帳單查詢失敗。 */
  readonly invoice?: OwnInvoice | "unavailable";
}

const serverStatusLabel: Readonly<Record<ServerStatus, string>> = {
  installing: "安裝中", install_failed: "安裝失敗", reinstall_failed: "重新安裝失敗", restoring_backup: "從備份還原中",
  running: "運行中", offline: "已離線", starting: "啟動中", stopping: "停止中", unknown: "狀態不明"
};

const serviceStatusLabel: Readonly<Record<HostingServiceStatus, string>> = {
  active: "啟用中", suspended: "已暫停", pending: "待啟用", terminated: "已終止", unknown: "狀態不明"
};

function formatMoney(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
  const text = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return currency === "TWD" ? `NT$${text}` : `${text} ${currency}`;
}

/** 並行查詢基本資料；任一查詢失敗只影響該段內容，不阻擋問候。 */
export async function collectTicketGreeting(lookups: TicketGreetingLookups,
  displayName?: string): Promise<TicketGreetingContext> {
  const [identity, services, servers, invoice] = await Promise.all([
    lookups.identity().catch(() => undefined),
    lookups.services().catch(() => undefined),
    lookups.servers().catch(() => undefined),
    lookups.invoice().catch(() => undefined)
  ]);
  const linked = identity?.linked === true || services !== undefined || servers !== undefined || invoice !== undefined;
  return { ...(displayName ? { displayName } : {}), linked,
    ...(services !== undefined ? { services } : {}), ...(servers !== undefined ? { servers } : {}),
    invoice: invoice ?? "unavailable" };
}

/** 以查到的基本資料組成繁體中文問候摘要；不含原始 ID 與內部欄位名稱。 */
export function buildTicketGreeting(context: TicketGreetingContext): string {
  const lines = [context.displayName
    ? `你好，${context.displayName}，我是 Coffee Host 的客服 AI，先幫你查好基本資料。`
    : "你好，我是 Coffee Host 的客服 AI，先幫你查好基本資料。"];
  if (!context.linked) {
    lines.push("尚未綁定商店帳號，查不到名下伺服器與帳單資料。");
    return lines.join("\n");
  }
  const servers = context.servers ?? [];
  if (servers.length > 0) {
    lines.push("伺服器：");
    for (const server of servers) lines.push(`• ${server.displayName} — ${serverStatusLabel[server.status]}`);
  }
  const shownServers = new Set(servers.map(server => server.serviceRef));
  // 已終止的服務對這次客服單沒有幫助，只會佔版面（客戶常有好幾個舊方案），不列出。
  const services = (context.services ?? []).filter(service =>
    service.status !== "terminated" && !(service.runtimeProvider === "pterodactyl" && shownServers.has(service.serviceRef)));
  if (services.length > 0) {
    lines.push("服務：");
    for (const service of services) lines.push(`• ${service.displayName} — ${serviceStatusLabel[service.status]}`);
  }
  if (servers.length === 0 && services.length === 0) {
    if (context.services === undefined && context.servers === undefined && context.invoice === "unavailable") {
      lines.push("基本資料暫時查不到，稍後由客服協助確認。");
      return lines.join("\n");
    }
    lines.push("名下目前沒有伺服器或託管服務。");
  }
  if (context.invoice === "unavailable") {
    lines.push("帳單資料目前無法讀取。");
  } else if (context.invoice) {
    const amount = formatMoney(context.invoice.amountMinor, context.invoice.currency);
    if (context.invoice.status === "unpaid") lines.push(`帳單：有一張未付帳單，金額 ${amount}。`);
    else if (context.invoice.status === "paid") lines.push(`帳單：最近一張帳單已繳清（${amount}）。`);
    else lines.push("帳單：最近一張帳單已取消。");
  }
  return lines.join("\n");
}

/** 查詢並組成問候摘要；查詢全部失敗時仍回傳一行說明，不拋出錯誤。 */
export async function fetchTicketGreeting(lookups: TicketGreetingLookups, displayName?: string): Promise<string> {
  return buildTicketGreeting(await collectTicketGreeting(lookups, displayName));
}
