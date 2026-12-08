import type { TicketRecord, TranscriptMessage } from "@support-ai-agent/store";

/**
 * 綁定在已驗證客服單客戶身上的帳戶工具。由可信任的主程式建立；
 * 每次呼叫都經 Support Core 重新解析客戶並核對服務歸屬，模型無法指定客戶。
 * serviceRef 省略時使用客服單目前選定的服務。
 */
export interface CustomerTools {
  listServices(): Promise<unknown>;
  /** 驗證服務屬於這位客戶後，設為客服單目前的服務。 */
  selectService(serviceRef: string): Promise<unknown>;
  getServerStatus(serviceRef?: string): Promise<unknown>;
  getServerResources(serviceRef?: string): Promise<unknown>;
  getServerLogs(serviceRef?: string): Promise<unknown>;
  listFiles(path: string, serviceRef?: string): Promise<unknown>;
  readFile(path: string, serviceRef?: string): Promise<unknown>;
  getStartupConfig(serviceRef?: string): Promise<unknown>;
  getInvoices(): Promise<unknown>;
}

export type KnowledgeOrigin = "docs" | "learned" | "case";
export interface KnowledgePassage {
  /** 對模型顯示的短代號，例如 K1。 */
  readonly id: string;
  readonly origin: KnowledgeOrigin;
  readonly title: string;
  readonly text: string;
  /** 文件路徑或學習條目 ID，用於追蹤；不會顯示給客戶。 */
  readonly ref: string;
  /** 學到的知識的日期（YYYY-MM-DD）；同主題時較新的優先。 */
  readonly date?: string;
  readonly score: number;
}

export interface KnowledgeRetriever {
  search(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgePassage[]>;
  /** 讀取文件全文（只適用於 docs）。 */
  read?(ref: string, signal?: AbortSignal): Promise<string | null>;
}

export type ServerActionKind =
  | "restart" | "start" | "stop" | "kill"
  | "reinstall" | "update_startup_variable" | "update_docker_image" | "write_file" | "move_file";

export const LOW_RISK_ACTIONS: ReadonlySet<ServerActionKind> = new Set(["restart", "start", "stop"]);

export type AgentDecision =
  | { readonly type: "reply"; readonly text: string; readonly resolved: boolean }
  | { readonly type: "ask_staff"; readonly question: string; readonly customerNotice: string; readonly urgent?: boolean }
  | { readonly type: "action"; readonly kind: ServerActionKind; readonly serviceRef: string | null;
      readonly params: Readonly<Record<string, string>>; readonly reason: string; readonly customerNotice: string };

export interface AgentToolCall {
  readonly name: string;
  readonly ok: boolean;
}

export interface AgentTurnResult {
  readonly decision: AgentDecision;
  readonly toolCalls: readonly AgentToolCall[];
  readonly passages: readonly KnowledgePassage[];
  /** 依據檢查退回重寫的次數。 */
  readonly rewrites: number;
}

export interface AgentTurnInput {
  readonly ticket: TicketRecord;
  readonly transcript: readonly TranscriptMessage[];
  readonly tools: CustomerTools | null;
  readonly knowledge: KnowledgeRetriever;
  /** 真人剛回答的問題；代理要依此續答客戶。 */
  readonly staffAnswer?: { readonly question: string; readonly answer: string; readonly scope?: "general" | "once" };
  /** 已經問過真人、還沒得到回答的問題。 */
  readonly pendingQuestions?: readonly string[];
  /** 系統事件，例如「客戶已確認重啟，結果：成功」。 */
  readonly systemNote?: string;
  /** 帳戶工具無法使用時的原因（例如 Discord 未綁定 WHMCS），讓代理據此回覆。 */
  readonly accountUnavailableReason?: string;
  /** 額外的場合規則（例如公開頻道）。 */
  readonly channelGuidance?: string;
  readonly signal?: AbortSignal;
}
