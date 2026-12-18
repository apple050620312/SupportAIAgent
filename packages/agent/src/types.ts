import type { PermissionMode, TicketRecord, TranscriptMessage } from "@support-ai-agent/store";
import type { ServerActionKind } from "./actions.js";
import type { ServiceScope } from "./service-scope.js";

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
  /** 伺服器的其他唯讀資料（備份、資料庫、排程、網路、子使用者、活動紀錄、主控台、下載連結）。 */
  queryServer(topic: string, params: Readonly<Record<string, string>>, serviceRef?: string): Promise<unknown>;
  /** 客戶帳戶的唯讀資料（帳單、訂單、交易、網域、加購、餘額、報價、郵件、商品與價格）。 */
  queryAccount(topic: string, params: Readonly<Record<string, string>>): Promise<unknown>;
  /**
   * 客戶在對話中明確授權調整 AI 的操作權限。quote 必須是客戶最近訊息裡的原話；
   * 客戶還沒看過免責聲明時不能用（要先 request_server_access）。
   */
  setPermissionMode(mode: PermissionMode, quote: string): Promise<unknown>;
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
  /** scope 是這張客服單的服務範圍：其他服務種類的知識不會回傳。 */
  search(query: string, limit: number, signal?: AbortSignal, scope?: ServiceScope): Promise<KnowledgePassage[]>;
  /** 讀取文件全文（只適用於 docs）。 */
  read?(ref: string, signal?: AbortSignal): Promise<string | null>;
}


export type AgentDecision =
  | { readonly type: "reply"; readonly text: string; readonly resolved: boolean; readonly ping?: boolean;
      /** 客戶接下來可能想問的追問（顯示成按鈕，客戶按下等於送出這句話）。 */
      readonly suggestions?: readonly string[] }
  | { readonly type: "ask_staff"; readonly question: string; readonly customerNotice: string; readonly urgent?: boolean }
  | { readonly type: "action"; readonly kind: ServerActionKind; readonly serviceRef: string | null;
      readonly params: Readonly<Record<string, string>>; readonly reason: string; readonly customerNotice: string }
  /** 第一次操作伺服器前，請客戶看免責聲明並選擇授權方式。 */
  | { readonly type: "access"; readonly customerNotice: string }
  /** 每次詢問模式下，客戶用文字回覆同意或拒絕等待中的操作。 */
  | { readonly type: "confirm_action"; readonly actionId: string; readonly approve: boolean; readonly quote: string };

/** 等待客戶同意的操作（讓代理理解客戶用文字的回覆）。 */
export interface PendingActionView {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
}

export interface AgentToolCall {
  readonly name: string;
  readonly ok: boolean;
}

/** 一次查資料的完整紀錄（名稱、參數、結果），用來把被打斷那輪查到的資料帶到下一輪。 */
export interface ToolLogEntry {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly ok: boolean;
  readonly result: string;
}

export interface AgentTurnResult {
  readonly decision: AgentDecision;
  readonly toolCalls: readonly AgentToolCall[];
  readonly passages: readonly KnowledgePassage[];
  /** 依據檢查退回重寫的次數。 */
  readonly rewrites: number;
}

/** 工具呼叫進度（讓客戶看到 AI 正在查什麼）。同一次呼叫先 running，結束時 ok 或 failed。 */
export interface ToolProgressEvent {
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** declined：伺服器操作被審核模型或客服拒絕，沒有執行。 */
  readonly status: "running" | "ok" | "failed" | "declined";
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
  /** 這張單最近一次真人客服回覆或指示的時間（毫秒）；用來判斷非服務時間同事是否仍在線上。 */
  readonly staffActiveAt?: number;
  /** 帳戶工具無法使用時的原因（例如 Discord 未綁定 WHMCS），讓代理據此回覆。 */
  readonly accountUnavailableReason?: string;
  /** 額外的場合規則（例如公開頻道）。 */
  readonly channelGuidance?: string;
  /** 加或移除表情回應（AI 呼叫工具時馬上執行）；沒有提供就不給 AI 表情工具。messageId 省略代表客戶最新的訊息。 */
  readonly onReaction?: (reaction: { readonly op: "add" | "remove"; readonly emoji: string; readonly messageId?: string }) => Promise<void>;
  /** AI 自己加過、還在的表情回應（給 AI 決定要不要移除）。 */
  readonly myReactions?: string;
  /** 這張客服單可以提及的人與身分組（含顯示名稱）；只有清單裡的對象會收到通知。 */
  readonly mentionables?: string;
  /** 伺服器上客戶看得到的頻道（名稱與 ID），讓代理寫出可點的 <#頻道ID>。 */
  readonly serverChannels?: string;
  /** 同一位客戶最近的其他客服單摘要（客戶結單後又開新單問同一件事時參考）。 */
  readonly previousTickets?: string;
  /** 目前進行中的維護與異常（公告與即時狀態整理好的文字），每輪自動放進提示詞。 */
  readonly activeStatus?: string;
  /** 讀取公告與即時狀態（service_announcements 工具），keyword 可篩選節點或服務名稱。 */
  readonly readStatus?: (keyword?: string) => Promise<string>;
  /** 讀取同一位客戶的某張舊客服單完整對話（呼叫端負責核對是同一位客戶）。 */
  readonly readPreviousTicket?: (channelId: string) => Promise<string>;
  /** 等待客戶用文字或按鈕同意的操作。 */
  readonly pendingActions?: readonly PendingActionView[];
  /** 送出操作請求前檢查參數；有問題時回傳說明，代理可以修正後再送。 */
  readonly validateAction?: (kind: string, params: Readonly<Record<string, string>>) => string | null;
  /** 每次工具呼叫開始與結束時通知（顯示進度用；拋錯不影響代理）。 */
  readonly onToolProgress?: (event: ToolProgressEvent) => void;
  readonly signal?: AbortSignal;
  /** 呼叫端提供的陣列：代理每完成一次查資料就把紀錄推進去（被打斷時呼叫端仍拿得到已完成的部分）。 */
  readonly toolLog?: ToolLogEntry[];
  /** 上一輪被客戶的新訊息打斷前已經查到的資料，這輪直接沿用。 */
  readonly priorToolLog?: readonly ToolLogEntry[];
}
