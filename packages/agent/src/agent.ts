import { hasToolCall, jsonSchema, stepCountIs, tool, ToolLoopAgent, type FilePart, type LanguageModel, type TextPart, type ToolSet } from "ai";
import { MAX_TURN_IMAGES, type ImageLoader } from "./images.js";
import { buildTurnPrompt, SYSTEM_PROMPT } from "./prompt.js";
import type {
  AgentDecision, AgentToolCall, AgentTurnInput, AgentTurnResult, KnowledgePassage, ServerActionKind
} from "./types.js";

/** 工具失敗時可以讓模型看到的說明；其他錯誤一律以通用訊息取代，避免洩漏內部細節。 */
export class ToolFailure extends Error {
  constructor(readonly publicMessage: string) { super(publicMessage); this.name = "ToolFailure"; }
}

/** 回覆涉及政策、價格、期限等事實時的依據檢查。回傳 null 表示沒有問題。 */
export type GroundingChecker = (input: { reply: string; passages: readonly KnowledgePassage[]; transcript: string; signal?: AbortSignal }) =>
  Promise<{ supported: boolean; issue: string } | null>;

export interface AgentOptions {
  readonly model: LanguageModel;
  readonly grounding?: GroundingChecker;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  /** 讀取客戶附的圖片；未提供時代理看不到圖片（只知道有附圖）。 */
  readonly images?: ImageLoader;
}

/** 交給模型的圖片與對應的逐字稿（附圖位置標上編號）。 */
interface TurnImages { readonly transcript: AgentTurnInput["transcript"]; readonly parts: readonly (TextPart | FilePart)[] }

const TERMINAL_TOOLS = ["reply_to_customer", "ask_staff", "handoff_to_staff", "request_server_action"] as const;
const ACTION_KINDS: readonly ServerActionKind[] = ["restart", "start", "stop", "kill", "reinstall", "update_startup_variable",
  "update_docker_image", "write_file", "move_file"];
/** 回覆中出現這些內容時，才需要檢查是否有知識庫依據。 */
const POLICY_CLAIM = /退款|退費|補償|賠償|價格|費用|收費|折扣|優惠|方案|保證|承諾|期限|天內|小時內|工作天|NT\$|\$\s?\d|\d+\s?(?:元|塊|%|％)|政策|規定|條款|終止|刪除|停用|暫停|到期|續費|自動扣款|自動升級|自動開通|補繳|差額|升級|降級|轉移|轉讓|保留|refund|price|guarantee|policy/iu;
const MAX_TOOL_TEXT = 6_000;

function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…（已截斷）`;
}

function stringify(value: unknown): string {
  return truncate(typeof value === "string" ? value : JSON.stringify(value), MAX_TOOL_TEXT);
}

function cleanCustomerText(text: string): string {
  // 代理文字一律不得提及他人；移除模型可能留下的知識代號。
  return text.replace(/@(everyone|here)/gu, "@​$1").replace(/<@[!&]?\d+>/gu, "").replace(/\s*\[K\d+\]/gu, "").trim();
}

/** 單輪代理：讀完整對話、自行查詢、以一個結束動作收尾。 */
export class SupportAgent {
  constructor(private readonly options: AgentOptions) {}

  async run(input: AgentTurnInput): Promise<AgentTurnResult> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 150_000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const passages = new Map<string, KnowledgePassage>();
    const images = await this.#loadImages(input, signal);
    let first = await this.#attempt(input, signal, passages, undefined, images);
    let rewrites = 0;
    const transcriptText = input.transcript.map(message => `${message.role}: ${message.content}`).join("\n");
    if (first.decision.type === "reply" && this.options.grounding && POLICY_CLAIM.test(first.decision.text)) {
      const check = await this.options.grounding({ reply: first.decision.text, passages: [...passages.values()], transcript: transcriptText, signal })
        .catch(() => ({ supported: false, issue: "無法驗證這段說法的依據" }));
      if (check && !check.supported) {
        rewrites = 1;
        const retry = await this.#attempt(input, signal, passages,
          `你上一版回覆有沒有依據的內容：${check.issue}\n可以再查一次知識庫。仍找不到依據的說法就刪掉或改成不斷言的說法，其餘有用的內容保留，照樣回覆客戶。只有客戶的核心問題本身就取決於這項公司規定時，才改用 ask_staff。`, images);
        const again = retry.decision.type === "reply" && POLICY_CLAIM.test(retry.decision.text)
          ? await this.options.grounding({ reply: retry.decision.text, passages: [...passages.values()], transcript: transcriptText, signal }).catch(() => ({ supported: false, issue: "無法驗證這段說法的依據" }))
          : null;
        first = again && !again.supported
          ? { ...retry, decision: { type: "ask_staff", question: `客戶的問題需要確認公司規定：${again.issue}`,
            customerNotice: "這部分我需要跟同事確認一下最新的規定，確認後馬上回覆你，請稍等。" } }
          : retry;
      }
    }
    return { decision: first.decision, toolCalls: first.toolCalls, passages: [...passages.values()], rewrites };
  }

  /** 下載最近幾則客戶訊息附的圖片，並在逐字稿標上「[附圖 N]」讓模型對得上。 */
  async #loadImages(input: AgentTurnInput, signal: AbortSignal): Promise<TurnImages> {
    const wanted = input.transcript.flatMap(message => message.role === "customer" ? (message.images ?? []).map(url => ({ id: message.id, url })) : [])
      .slice(-MAX_TURN_IMAGES);
    const loader = this.options.images;
    const loaded = loader ? await Promise.all(wanted.map(item => loader.load(item.url, signal))) : wanted.map(() => null);
    const numbers = new Map<string, number>();
    const parts: (TextPart | FilePart)[] = [];
    wanted.forEach((item, index) => {
      const image = loaded[index];
      if (!image) return;
      numbers.set(item.url, numbers.size + 1);
      parts.push({ type: "text", text: `[附圖 ${numbers.size}]` }, { type: "file", mediaType: image.mediaType, data: image.data });
    });
    const transcript = input.transcript.map(message => message.images?.length
      // 超過張數上限或下載失敗的圖片只標示存在。
      ? { ...message, content: `${message.content}\n${message.images.map(url => numbers.has(url) ? `[附圖 ${numbers.get(url)}]` : "[附圖（未載入）]").join(" ")}` }
      : message);
    return { transcript, parts };
  }

  async #attempt(input: AgentTurnInput, signal: AbortSignal, passages: Map<string, KnowledgePassage>, correction: string | undefined,
    images: TurnImages = { transcript: input.transcript, parts: [] }):
  Promise<{ decision: AgentDecision; toolCalls: AgentToolCall[] }> {
    const calls: AgentToolCall[] = [];
    let decision: AgentDecision | undefined;
    const record = <T>(name: string, run: () => Promise<T>) => async (): Promise<unknown> => {
      try {
        const result = await run();
        calls.push({ name, ok: true });
        return stringify(result);
      } catch (error) {
        calls.push({ name, ok: false });
        signal.throwIfAborted();
        return { error: error instanceof ToolFailure ? error.publicMessage : "查詢暫時失敗，請稍後再試或改用其他方式確認。" };
      }
    };
    const optionalService = { serviceRef: { type: "string", description: "服務代號（例如 whmcs-service:123）；省略時使用目前選定的服務" } } as const;
    const tools: ToolSet = {
      search_knowledge: tool({
        description: "搜尋公司知識庫、學到的規定與過往相似案例。回答政策、步驟、價格前必須先搜尋。可以用不同關鍵字多搜幾次。",
        inputSchema: jsonSchema<{ query: string }>({ type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 300 } },
          required: ["query"], additionalProperties: false }),
        execute: ({ query }) => record("search_knowledge", async () => {
          const results = await input.knowledge.search(query, 6, signal);
          if (!results.length) return "沒有找到相關資料。";
          return results.map(passage => {
            const existing = [...passages.values()].find(item => item.ref === passage.ref && item.text === passage.text);
            const id = existing?.id ?? `K${passages.size + 1}`;
            if (!existing) passages.set(id, { ...passage, id });
            const origin = passage.origin === "docs" ? "文件" : passage.origin === "case" ? "過往案例" : "學到的規定";
            return `[${id}]（${origin}${passage.date ? `，${passage.date}` : ""}${passage.origin === "docs" ? `，ref=${passage.ref}` : ""}）${passage.title}\n${passage.text}`;
          }).join("\n\n");
        })()
      }),
      ...(input.knowledge.read ? {
        read_article: tool({
          description: "讀取知識庫文件全文（ref 取自 search_knowledge 的文件結果）。",
          inputSchema: jsonSchema<{ ref: string }>({ type: "object", properties: { ref: { type: "string", minLength: 1, maxLength: 512 } },
            required: ["ref"], additionalProperties: false }),
          execute: ({ ref }) => record("read_article", async () => (await input.knowledge.read!(ref, signal)) ?? "找不到這份文件。")()
        })
      } : {}),
      ...(input.tools ? this.#accountTools(input.tools, record, optionalService) : {}),
      reply_to_customer: tool({
        description: "結束這輪並回覆客戶（回答、步驟、追問或寒暄）。",
        inputSchema: jsonSchema<{ message: string; resolved?: boolean }>({ type: "object", properties: {
          message: { type: "string", minLength: 1, maxLength: 3_500, description: "要發給客戶的完整訊息" },
          resolved: { type: "boolean", description: "客戶的問題已確認解決時為 true" }
        }, required: ["message"], additionalProperties: false }),
        execute: ({ message, resolved }) => { decision ??= { type: "reply", text: cleanCustomerText(message), resolved: resolved === true }; return "已送出"; }
      }),
      ask_staff: tool({
        description: "向內部真人客服提問。客戶會先收到 customer_notice，真人回答後你會繼續回覆客戶。需要客戶提供的資料先用 reply_to_customer 問齊再用這個。",
        inputSchema: jsonSchema<{ question: string; customer_notice: string }>({ type: "object", properties: {
          question: { type: "string", minLength: 1, maxLength: 1_500, description: "給真人客服的具體問題，附上客戶提供的資料與你已查到的事實" },
          customer_notice: { type: "string", minLength: 1, maxLength: 600, description: "告訴客戶你正在確認的訊息" }
        }, required: ["question", "customer_notice"], additionalProperties: false }),
        execute: ({ question, customer_notice }) => {
          decision ??= { type: "ask_staff", question: question.trim(), customerNotice: cleanCustomerText(customer_notice) };
          return "已送出";
        }
      }),
      handoff_to_staff: tool({
        description: "轉給真人客服接手。需要客戶提供的資料先用 reply_to_customer 問齊再轉交。summary 給客服看（客戶要什麼、客戶提供的資料、已查到的事實、已嘗試的步驟、還缺什麼），customer_notice 給客戶看。",
        inputSchema: jsonSchema<{ summary: string; customer_notice: string }>({ type: "object", properties: {
          summary: { type: "string", minLength: 1, maxLength: 1_500 },
          customer_notice: { type: "string", minLength: 1, maxLength: 600 }
        }, required: ["summary", "customer_notice"], additionalProperties: false }),
        execute: ({ summary, customer_notice }) => {
          decision ??= { type: "handoff", summary: summary.trim(), customerNotice: cleanCustomerText(customer_notice) };
          return "已送出";
        }
      }),
      ...(input.tools ? {
        request_server_action: tool({
          description: "請求對客戶伺服器執行操作。restart/start/stop 由客戶在客服單按確認；其他操作需客服核准。params：update_startup_variable 用 key、value；update_docker_image 用 image；write_file 用 path、content；move_file 用 from、to。",
          inputSchema: jsonSchema<{ action: ServerActionKind; serviceRef?: string; params?: Record<string, string>; reason: string; customer_notice: string }>({
            type: "object", properties: {
              action: { type: "string", enum: [...ACTION_KINDS] },
              ...optionalService,
              params: { type: "object", additionalProperties: { type: "string", maxLength: 20_000 } },
              reason: { type: "string", minLength: 1, maxLength: 800, description: "為什麼需要這個操作（給核准者看）" },
              customer_notice: { type: "string", minLength: 1, maxLength: 800, description: "向客戶說明即將執行的操作與影響" }
            }, required: ["action", "reason", "customer_notice"], additionalProperties: false
          }),
          execute: ({ action, serviceRef, params, reason, customer_notice }) => {
            decision ??= { type: "action", kind: action, serviceRef: serviceRef ?? null, params: params ?? {}, reason: reason.trim(),
              customerNotice: cleanCustomerText(customer_notice) };
            return "已送出";
          }
        })
      } : {})
    };
    const agent = new ToolLoopAgent({
      model: this.options.model,
      instructions: SYSTEM_PROMPT,
      tools,
      temperature: 0.3,
      maxRetries: 2,
      toolCallConcurrency: 1,
      providerOptions: { openai: { store: false } },
      stopWhen: [hasToolCall(...TERMINAL_TOOLS), stepCountIs(this.options.maxSteps ?? 16)]
    });
    const prompt = buildTurnPrompt({ ...input, transcript: images.transcript }, this.options.now?.() ?? new Date())
      + (correction ? `\n\n<修正要求>\n${correction}\n</修正要求>` : "");
    const result = images.parts.length
      ? await agent.generate({ messages: [{ role: "user", content: [{ type: "text", text: prompt }, ...images.parts] }], abortSignal: signal })
      : await agent.generate({ prompt, abortSignal: signal });
    if (!decision) {
      const text = cleanCustomerText(result.text);
      decision = text
        ? { type: "reply", text, resolved: false }
        : { type: "ask_staff", question: "AI 在限定步數內無法完成這張客服單的判斷，請協助確認客戶的需求。",
          customerNotice: "我需要跟同事確認一下細節，確認後馬上回覆你，請稍等。" };
    }
    if (decision.type === "reply" && !decision.text) {
      decision = { type: "ask_staff", question: "AI 產生了空白回覆，請協助處理。", customerNotice: "我需要跟同事確認一下，請稍等。" };
    }
    return { decision, toolCalls: calls };
  }

  #accountTools(tools: NonNullable<AgentTurnInput["tools"]>, record: <T>(name: string, run: () => Promise<T>) => () => Promise<unknown>,
    optionalService: { serviceRef: { type: "string"; description: string } }): ToolSet {
    const serviceOnly = jsonSchema<{ serviceRef?: string }>({ type: "object", properties: { ...optionalService }, additionalProperties: false });
    const path = (description: string) => jsonSchema<{ path: string; serviceRef?: string }>({ type: "object", properties: {
      path: { type: "string", minLength: 1, maxLength: 512, description }, ...optionalService
    }, required: ["path"], additionalProperties: false });
    return {
      list_my_services: tool({
        description: "列出客戶的託管服務（名稱、狀態、服務代號）。",
        inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {}, additionalProperties: false }),
        execute: () => record("list_my_services", () => tools.listServices())()
      }),
      select_service: tool({
        description: "把客服單目前處理的服務設為指定服務（必須是客戶自己的服務）。",
        inputSchema: jsonSchema<{ serviceRef: string }>({ type: "object", properties: { serviceRef: { type: "string", minLength: 1, maxLength: 64 } },
          required: ["serviceRef"], additionalProperties: false }),
        execute: ({ serviceRef }) => record("select_service", () => tools.selectService(serviceRef))()
      }),
      get_server_status: tool({ description: "查詢遊戲伺服器狀態（running/offline/starting/stopping）。", inputSchema: serviceOnly,
        execute: ({ serviceRef }) => record("get_server_status", () => tools.getServerStatus(serviceRef))() }),
      get_server_resources: tool({ description: "查詢伺服器 CPU、記憶體、磁碟用量與上限。", inputSchema: serviceOnly,
        execute: ({ serviceRef }) => record("get_server_resources", () => tools.getServerResources(serviceRef))() }),
      get_server_logs: tool({ description: "讀取伺服器最新主控台日誌（已遮蔽個資，最多 100 行）。診斷開不起來、崩潰、錯誤時優先使用。", inputSchema: serviceOnly,
        execute: ({ serviceRef }) => record("get_server_logs", () => tools.getServerLogs(serviceRef))() }),
      list_files: tool({ description: "列出伺服器目錄內容。", inputSchema: path("目錄路徑，根目錄為 /"),
        execute: ({ path: dir, serviceRef }) => record("list_files", () => tools.listFiles(dir, serviceRef))() }),
      read_file: tool({ description: "讀取伺服器上的文字檔（設定檔、日誌、崩潰報告）。", inputSchema: path("檔案路徑"),
        execute: ({ path: file, serviceRef }) => record("read_file", () => tools.readFile(file, serviceRef))() }),
      get_startup_config: tool({ description: "查詢啟動指令、Docker 映像與啟動變數（含是否可修改）。", inputSchema: serviceOnly,
        execute: ({ serviceRef }) => record("get_startup_config", () => tools.getStartupConfig(serviceRef))() }),
      get_invoices: tool({ description: "查詢客戶的帳單（狀態、金額）。",
        inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {}, additionalProperties: false }),
        execute: () => record("get_invoices", () => tools.getInvoices())() })
    };
  }
}
