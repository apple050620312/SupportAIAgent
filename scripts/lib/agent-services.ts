import { randomUUID } from "node:crypto";
import { ToolFailure, type ActionExecutor, type CustomerTools, type KnowledgePassage, type KnowledgeRetriever } from "@support-ai-agent/agent";
import type { ActorContext, MutationOperation } from "@support-ai-agent/contracts";
import type { ActionRecord, AgentStore, TicketRecord } from "@support-ai-agent/store";
import { WHMCS_LATEST_INVOICE_REF } from "@support-ai-agent/whmcs";
import { SupportDomainError } from "../../apps/support-core/dist/src/domain/errors.js";
import type { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { fetchTicketGreeting } from "./ticket-greeting.js";

/** Support Core 的網域錯誤轉成可以讓模型看到的說明；其他錯誤一律通用化。 */
export function publicFailure(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error;
  if (error instanceof SupportDomainError) {
    switch (error.code) {
      case "IDENTITY_NOT_LINKED":
        return new ToolFailure("這個 Discord 帳號尚未綁定 Coffee Host 客戶帳號，無法查詢帳戶資料。請客戶到會員中心綁定 Discord，或提供訂單資訊讓真人協助。");
      case "SERVICE_NOT_FOUND":
      case "SERVICE_NOT_OWNED":
        return new ToolFailure("找不到這個服務，或它不屬於這位客戶。請先用 list_my_services 確認。");
      case "SERVER_NOT_FOUND":
        return new ToolFailure("這個服務目前沒有可用的遊戲伺服器（可能未啟用、已暫停或不是遊戲伺服器）。");
      case "INVOICE_PERMISSION_DENIED":
        return new ToolFailure("帳單系統目前沒有開放查詢權限，請改問真人客服。");
      case "MUTATION_RATE_LIMITED":
        return new ToolFailure("這台伺服器剛操作過，請等兩分鐘後再試。");
      case "MUTATION_NOT_ALLOWED":
        return new ToolFailure("目前的狀態不允許這個操作（例如伺服器沒有在運行就無法重啟）。");
      case "KNOWLEDGE_NOT_FOUND":
        return new ToolFailure("找不到這份文件。");
      case "UPSTREAM_UNAVAILABLE":
        return new ToolFailure("相關系統暫時無法連線，請稍後再試或請真人協助。");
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
export function customerToolsFor(ticket: TicketRecord, support: HostingSupportService, store: AgentStore): CustomerTools {
  const actor = () => actorFor(ticket);
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) { throw publicFailure(error); }
  };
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
      store.updateTicket(ticket.channelId, { serviceRef: service.serviceRef });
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
    getServerLogs: serviceRef => guard(async () => (await support.getServerLogs(actor(), await activeServiceRef(serviceRef))).lines.join("\n")),
    listFiles: (path, serviceRef) => guard(async () => support.listMyFiles(actor(), await activeServiceRef(serviceRef), path)),
    readFile: (path, serviceRef) => guard(async () => support.readMyFile(actor(), await activeServiceRef(serviceRef), path)),
    getStartupConfig: serviceRef => guard(async () => support.getMyStartupConfig(actor(), await activeServiceRef(serviceRef))),
    getInvoices: () => guard(async () => {
      const invoice = await support.getInvoice(actor(), WHMCS_LATEST_INVOICE_REF);
      return { latest: { status: invoice.status, amount: invoice.amountMinor / 100, currency: invoice.currency } };
    })
  };
}

/**
 * 開單問候摘要：經 Support Core 唯讀查詢開單者的服務、伺服器與最近帳單。
 * 身分一律取自已驗證的開單者；任一查詢失敗只影響該段內容。
 */
export function ticketGreetingFor(ticket: TicketRecord, support: HostingSupportService, displayName?: string): Promise<string> {
  const actor = () => actorFor(ticket);
  return fetchTicketGreeting({
    identity: () => support.resolveCustomer(actor()).then(() => ({ linked: true })),
    services: () => support.listMyServices(actor()),
    servers: () => support.listMyServers(actor()),
    invoice: () => support.getInvoice(actor(), WHMCS_LATEST_INVOICE_REF)
  }, displayName);
}

/** 代理的操作請求轉成 Support Core 的型別化操作。 */
export function mutationFor(action: ActionRecord): MutationOperation | "restart" {
  const params = action.params as Record<string, string | undefined>;
  const serviceRef = action.serviceRef;
  const required = (key: string) => {
    const value = params[key];
    if (typeof value !== "string" || !value) throw new ToolFailure(`缺少參數 ${key}`);
    return value;
  };
  switch (action.kind) {
    case "restart": return "restart";
    case "start": case "stop": case "kill": return { operation: "power", serviceRef, action: action.kind };
    case "reinstall": return { operation: "reinstall", serviceRef };
    case "update_startup_variable": return { operation: "update_startup_variable", serviceRef, key: required("key"), value: params.value ?? "" };
    case "update_docker_image": return { operation: "update_docker_image", serviceRef, image: required("image") };
    case "write_file": return { operation: "write_file", serviceRef, path: required("path"), content: required("content") };
    case "move_file": return { operation: "move_file", serviceRef, from: required("from"), to: required("to") };
    default: throw new ToolFailure(`不支援的操作 ${action.kind}`);
  }
}

/** 正式模式的操作執行器。執行前重新解析客戶與伺服器，執行後讀回狀態。 */
export function coreActionExecutor(support: HostingSupportService): ActionExecutor {
  return {
    async execute(ticket, action) {
      const actor = actorFor(ticket);
      try {
        const operation = mutationFor(action);
        if (operation === "restart") {
          await support.restartMyServer(actor, action.serviceRef);
        } else {
          const customer = await support.resolveCustomer(actor);
          const server = await support.getMyServer(actor, action.serviceRef);
          await support.executeApprovedMutation(actor, operation, { customerRef: customer.customerRef, serverRef: server.serverRef });
        }
        const after = await support.getMyServer(actor, action.serviceRef);
        return `完成，伺服器目前狀態：${after.status}`;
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

/** 已發佈的文件知識庫（Markdown／語意索引），只當輔助參考。 */
export function docsRetriever(knowledge: SupportKnowledgeService): KnowledgeRetriever {
  return {
    async search(query, limit, signal) {
      const result = await knowledge.search({ query: query.slice(0, 300), limit: Math.min(8, Math.max(1, limit)) }, signal);
      return result.matches.map((match, index): KnowledgePassage => ({
        id: "", origin: "docs", title: match.heading && match.heading !== match.title ? `${match.title} › ${match.heading}` : match.title,
        text: stripDocImages(match.excerpt), ref: match.articleRef, score: 1 - index * 0.05, ...(match.teachingDate ? { date: match.teachingDate } : {})
      }));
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
