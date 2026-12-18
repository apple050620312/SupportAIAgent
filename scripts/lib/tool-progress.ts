import type { ToolProgressEvent } from "@support-ai-agent/agent";

/**
 * AI 查資料時的工具進度（2026-12-16 擁有者要求，格式參考 Hermes Agent 的 Discord 顯示）：
 * 一輪裡連續的工具呼叫寫在同一則訊息、用編輯更新，一次呼叫一行，用 -# 小字與表情符號。
 * 例：
 *   -# 🔍 搜尋知識庫："伺服器開不起來"
 *   -# 📜 讀取主控台日誌
 *   -# 📄 讀取檔案："/logs/latest.log" ⚠️ 失敗
 * 只顯示對客戶無害的參數（查詢字、路徑、主題）；結束這輪的動作（回覆、問真人、請求操作）不顯示。
 */

/** 預覽最長字數（Hermes 預設 40）。 */
const PREVIEW_MAX = 40;

const SERVER_TOPICS: Record<string, string> = {
  details: "基本資料", backups: "備份", databases: "資料庫", schedules: "排程", schedule: "排程內容", allocations: "網路與端口",
  subusers: "子使用者", activity: "活動紀錄", console: "主控台", eggs: "可切換的遊戲類型", install_status: "安裝狀態",
  panel_config: "面板設定", file_download_link: "檔案下載連結", backup_download_link: "備份下載連結"
};
const ACCOUNT_TOPICS: Record<string, string> = {
  profile: "帳戶資料", services: "服務", invoices: "帳單", invoice: "帳單內容", orders: "訂單", transactions: "交易紀錄", domains: "網域",
  addons: "加購項目", credits: "餘額", quotes: "報價單", emails: "寄出的信件", catalog: "方案目錄", payment_methods: "付款方式",
  announcements: "公告", contacts: "聯絡人", cancellations: "取消申請"
};

const ACTION_EMOJI: Record<string, string> = {
  start: "▶️", restart: "🔄", stop: "⏹️", kill: "⏹️", send_command: "⌨️", write_file: "📝", delete_files: "🗑️", create_backup: "💾",
  restore_backup: "♻️", delete_backup: "🗑️", reinstall: "🛠️", fix_stuck_install: "🛠️", change_egg: "🥚", update_docker_image: "🐳"
};

/** 結束這輪的動作：由回覆或卡片呈現，不寫進進度。 */
const DECISION_TOOLS = new Set(["reply_to_customer", "ask_staff", "request_server_action", "request_server_access", "confirm_pending_action"]);

function preview(value: unknown): string | null {
  if (typeof value !== "string") return null;
  // 參數可能受客戶話術影響：去掉網址與 markdown 符號（含遮罩連結的 []()），避免在進度裡夾帶可點的連結或格式。
  const text = value.replace(/[a-z][a-z0-9+.-]*:\/\/\S*/giu, "").replace(/www\.\S*/giu, "")
    .replace(/[`*_~|<>@#[\]()\\]/gu, "").replace(/\s+/gu, " ").trim();
  if (!text) return null;
  return `"${text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1)}…` : text}"`;
}

/** 一次工具呼叫的進度文字（不含 -# 與結果標記）；不顯示的工具回傳 null。 */
export function toolProgressLabel(name: string, args: Readonly<Record<string, unknown>>): string | null {
  if (DECISION_TOOLS.has(name)) return null;
  const withArg = (emoji: string, verb: string, arg: unknown) => {
    const shown = preview(arg);
    return shown ? `${emoji} ${verb}：${shown}` : `${emoji} ${verb}`;
  };
  switch (name) {
    case "search_knowledge": return withArg("🔍", "搜尋知識庫", args.query);
    case "list_doc_pages": return withArg("📚", "查看說明文件目錄", args.keyword);
    case "read_article": {
      const ref = typeof args.ref === "string" ? args.ref.split(/[\\/]/u).at(-1)?.replace(/\.mdx?$/u, "") : null;
      return withArg("📖", "閱讀文件", ref);
    }
    case "list_my_services": return "🗂️ 查看你的服務";
    case "read_previous_ticket": return "🗃️ 查看你之前的客服單";
    case "product_prices": return withArg("🏷️", "查詢方案價格", args.keyword);
    case "service_announcements": return withArg("📢", "查看公告與即時狀態", args.keyword);
    case "read_procedure": return "📘 查看作業流程";
    case "select_service": return "👉 切換到指定的服務";
    case "get_server_status": return "🟢 查看伺服器狀態";
    case "get_server_resources": return "📊 查看資源用量";
    case "get_server_logs": return "📜 讀取主控台日誌";
    case "list_files": return withArg("📁", "列出檔案", args.path);
    case "read_file": return withArg("📄", "讀取檔案", args.path);
    case "get_startup_config": return "⚙️ 查看啟動設定";
    // 主題只顯示已知的中文名稱，未知值不顯示原文。
    case "server_info": { const topic = typeof args.topic === "string" ? SERVER_TOPICS[args.topic] : undefined; return `🖥️ 查詢伺服器${topic ? `：${topic}` : "資訊"}`; }
    case "account_info": { const topic = typeof args.topic === "string" ? ACCOUNT_TOPICS[args.topic] : undefined; return `💳 查詢帳戶${topic ? `：${topic}` : "資料"}`; }
    case "set_permission_mode": return "🔐 更新授權方式";
    // 伺服器操作（由協調器在核准、執行時送出；label 是程式內的中文名稱，不是模型給的文字）。
    case "server_action": {
      const label = typeof args.label === "string" ? args.label : "伺服器操作";
      const by = args.by === "reviewer" ? "（AI 審核）" : args.by === "customer" ? "（客戶同意）" : args.by === "staff" ? "（客服核准）" : "";
      return `${ACTION_EMOJI[typeof args.kind === "string" ? args.kind : ""] ?? "🔧"} ${label}${by}`;
    }
    default: return /^[a-z_]{1,40}$/u.test(name) ? `⚡ ${name}` : "⚡ 查詢中";
  }
}

interface Row { readonly id: string; readonly label: string; status: ToolProgressEvent["status"] }

/** 把進度列組成訊息：連續相同的列合併成「(×N)」（Hermes 的做法），失敗的列附上標記。 */
export function renderProgress(rows: readonly Row[]): string {
  const lines: { text: string; count: number }[] = [];
  for (const row of rows) {
    const action = row.id.startsWith("action:");
    const mark = row.status === "failed" ? " ⚠️ 失敗" : row.status === "declined" ? " ✋ 審核未通過，沒有執行"
      : action && row.status === "ok" ? " ✅" : action && row.status === "running" ? " ⏳ 執行中" : "";
    const text = `${row.label}${mark}`;
    const last = lines.at(-1);
    if (last?.text === text) last.count++;
    else lines.push({ text, count: 1 });
  }
  return lines.map(line => `-# ${line.text}${line.count > 1 ? ` (×${line.count})` : ""}`).join("\n").slice(0, 1_900);
}

/** 只由 -# 小字組成的訊息（進度訊息）；補登客服單歷史時不當成 AI 的回覆。 */
export function isProgressMessage(content: string): boolean {
  const lines = content.split("\n").filter(line => line.trim());
  return lines.length > 0 && lines.every(line => line.startsWith("-# "));
}

/**
 * 一輪的進度訊息：第一次有工具呼叫才發出，之後用編輯更新（節流，避免撞到 Discord 的編輯頻率限制）。
 * send／edit 由呼叫端提供（客服單頻道、測試模式的審閱討論串或公開頻道）。
 */
export class ProgressBoard {
  readonly #rows: Row[] = [];
  #messageId: Promise<string | null> | null = null;
  #timer: NodeJS.Timeout | null = null;
  #flushing: Promise<void> = Promise.resolve();
  #shown = "";

  constructor(private readonly io: { send(content: string): Promise<string>; edit(messageId: string, content: string): Promise<void>;
    remove(messageId: string): Promise<void> },
    private readonly delayMs = 1_000) {}

  /** 已經發出的進度訊息 ID（沒有工具呼叫時是 null）。 */
  async messageId(): Promise<string | null> { return this.#messageId ? this.#messageId : null; }

  push(event: ToolProgressEvent): void {
    const label = toolProgressLabel(event.name, event.args);
    if (!label) return;
    const existing = this.#rows.find(row => row.id === event.id || row.id === `action:${event.id}`);
    if (existing) existing.status = event.status;
    else this.#rows.push({ id: event.name === "server_action" ? `action:${event.id}` : event.id, label, status: event.status });
    if (!this.#messageId) {
      // 第一列立刻發出，讓客戶馬上看到 AI 在查。
      this.#messageId = this.#send();
      return;
    }
    this.#timer ??= setTimeout(() => { this.#timer = null; this.#flushing = this.#flushing.then(() => this.#edit()); }, this.delayMs);
  }

  async #send(): Promise<string | null> {
    this.#shown = renderProgress(this.#rows);
    return this.io.send(this.#shown).catch(() => null);
  }

  async #edit(): Promise<void> {
    const id = await this.#messageId;
    const content = renderProgress(this.#rows);
    if (!id || content === this.#shown) return;
    this.#shown = content;
    await this.io.edit(id, content).catch(() => undefined);
  }

  /** 這輪結束：送出最後一次更新；discard 時（AI 決定不回覆、或這輪結果作廢）刪掉進度訊息，避免留下沒有下文的進度。 */
  async finish(discard = false): Promise<void> {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    await this.#flushing;
    if (!discard) { await this.#edit(); return; }
    const id = await this.messageId();
    if (id) await this.io.remove(id).catch(() => undefined);
  }
}
