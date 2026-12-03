// 公開頻道代理：監看三個公開頻道，低機率閒聊、回答託管問題，
// 無法回答時經內部群問真人客服（ask-human relay），公開頻道絕不 @任何人。
// 與客服單共用同一顆腦（SYSTEM_PROMPT + SHARED_INTENT_GUIDANCE），
// 差別只在呈現方式：公開頻道直接回覆，客服單走草稿審閱。
import { ToolLoopAgent, jsonSchema, stepCountIs, tool, type LanguageModel, type ToolSet } from "ai";
import { ChannelType, PermissionFlagsBits, type GuildMember, type TextChannel } from "discord.js";
import {
  ANSWER_LIMIT_MS, citation, evaluateCitationGate, extractHandoffClarification, renderPassageIds,
  retrievalConfidence, SHARED_INTENT_GUIDANCE, SYSTEM_PROMPT, TurnTimeout,
  type AgentHandoff, type DraftVerifier
} from "@support-ai-agent/agent-loop";
import {
  KnowledgeSearchRequestSchema, type ActorContext, type KnowledgeSearchResponse
} from "@support-ai-agent/contracts";
import { WHMCS_LATEST_INVOICE_REF } from "@support-ai-agent/whmcs";
import type { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { IdentityNotLinkedError } from "../../apps/support-core/dist/src/domain/errors.js";
import type { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import { discordStaffRoleMembers, type GuildMemberDirectory } from "./discord-shadow.js";

// 三個公開頻道（主群 1209854332741222490），與客服單類別無關。
export const PUBLIC_CHANNEL_IDS = [
  "1209854335153086481", // 💬｜一般聊天
  "1211529266706260029", // ❓｜社群支援
  "1215666002679959563"  // 💰｜客戶聊天
] as const;
export const PUBLIC_CHANNEL_NAMES: Readonly<Record<string, string>> = {
  "1209854335153086481": "一般聊天",
  "1211529266706260029": "社群支援",
  "1215666002679959563": "客戶聊天"
};
// 閒聊機率閘：每則符合條件的閒聊訊息，10% 機率回覆；且同一頻道
// 30 分鐘內最多回一次閒聊，避免洗版。託管問題不受此閘限制。
export const PUBLIC_CASUAL_REPLY_PROBABILITY = 0.10;
export const PUBLIC_CASUAL_COOLDOWN_MS = 30 * 60_000;
// 公開回覆保持簡短（客服單草稿上限 5800 字太長，不適用公開頻道）。
export const PUBLIC_REPLY_MAX_LENGTH = 2000;

export type PublicChannelOutcome = "replied" | "relayed" | "silent" | "ignored";

export interface PublicRecentMessage {
  readonly id: string;
  readonly author: { readonly id: string; readonly bot: boolean };
  readonly content: string;
}

export interface PublicChannel {
  readonly id: string;
  readonly guildId: string;
  readonly type: ChannelType;
  readonly send: (options: { content: string; allowedMentions: { parse: [] } }) => Promise<unknown>;
  readonly messages: {
    fetch: (options: { limit: number; before?: string; after?: string }) => Promise<Map<string, PublicRecentMessage>>;
  };
}

export interface PublicChannelMessage extends PublicRecentMessage {
  readonly channelId: string;
  readonly channel: PublicChannel;
  readonly guildId: string | null;
  readonly webhookId: string | null;
}

export interface PublicChannelAgentDependencies {
  readonly guildId: string;
  readonly channelIds: ReadonlySet<string>;
  readonly model: LanguageModel;
  readonly verifyDraft: DraftVerifier;
  readonly knowledge: SupportKnowledgeService;
  readonly support: HostingSupportService;
  readonly guildMembers: GuildMemberDirectory;
  readonly staffRoleIds: ReadonlySet<string>;
  /** 公開頻道發送訊息（由 runtime 實作，必須帶 allowedMentions parse: []）。 */
  readonly sendMessage: (channelId: string, text: string) => Promise<void>;
  /** 無法回答的託管問題，在內部群開啟 ask-human relay；未提供時不開 relay。 */
  readonly escalate?: (source: { guildId: string; channelId: string; messageId: string }, handoff: AgentHandoff) => Promise<void>;
  /** 注入用（測試決定性）：預設 Math.random。 */
  readonly random?: () => number;
  /** 注入用（測試決定性）：預設 Date.now。 */
  readonly now?: () => number;
}

// 公開頻道專用補充指引：疊加在共用腦（SYSTEM_PROMPT + SHARED_INTENT_GUIDANCE）之上，
// 不另開一套提示詞。路由決策樹來自店主 2026-12-04 05:10 的說明；
// 知識庫目前只記載「綁定 Discord → 開售後服務」（store/discord.md），
// 帳務／一般客服的完整分流不在知識庫內，故此處明文寫出作為備援，
// 知識庫有記載時以知識庫為準。
export const PUBLIC_CHANNEL_ADDENDUM = `PUBLIC CHANNEL RULES — you are replying in a public Discord channel, not a ticket.
- Never @mention anyone. Never write @username, <@id>, <@&id>, @everyone, or @here. Refer to people by name only, without the @.
- Keep public replies brief: a few sentences, only what the asker needs. Do not paste long procedures here.
- If you have nothing useful to add to a message, reply with exactly NO_REPLY and nothing else.
- You are the Coffee Host support agent. Answer hosting questions from the retrieved KB passages and, when the asker is linked, their own account reads. Never reveal another customer's account state.
- Never paste specific account details in a public reply: no invoice amounts, invoice numbers, due dates, server IPs, or exact account dates. Give only a general status (for example "有一張未繳帳單" or "伺服器目前離線"), and guide the asker to the right ticket for details.
- ROUTING — simple vs. ticket. Use the KB when it documents the flow (for example store/discord.md covers binding Discord and opening an after-sales ticket); when the KB is silent, follow this:
  - Simple question you can answer from the KB or general guidance → answer it here, briefly.
  - Complex question that needs a ticket (account-specific action, deep troubleshooting, billing dispute, anything that needs staff to act on the customer's account) → do NOT try to answer it fully here. Reply with a short guide telling them which ticket to open, and end your reply with a separate line containing exactly TICKET_GUIDE:
    - The asker is linked to a store account → 售後服務 (After-sales service).
    - The asker is not linked but is asking about a purchased product → ask them to bind Discord first, then open 售後服務.
    - Billing question → 帳務支援 (Billing support).
    - General question, or about something not purchased → 一般客服 (General).
- A reply that ends with TICKET_GUIDE is a routing guide, not a full answer: keep it to two or three sentences (which ticket, and why).`;

const HOSTING_TERMS = /伺服器|面板|帳單|付款|付費|續費|續約|儲值|退款|SFTP|模組|插件|外掛|連線|連不上|無法連|錯誤|降版|版本|備份|還原|重啟|重開|開服|關服|延遲|掉線|崩潰|當機|白名單|權限|客服|工單|開單|綁定|帳號|登入|密碼|網域|域名|DNS|IP|端口|port|檔案|上傳|下載|安裝|設定|配置|資料庫|database|MySQL|容量|流量|方案|升級|降級|折扣|優惠|試用|server|panel|invoice|billing|payment|sftp|mod|plugin|connect|error|version|downgrade|backup|restart|lag|crash|whitelist|ticket|support|account|login|domain|upload|download|install|database|upgrade|refund/iu;
const STRONG_QUESTION_MARKERS = /[?？]|怎麼|如何|請問|為什麼|怎麼辦|怎樣|能不能|是否|可不可以/iu;

// 便宜的預篩：像託管問題就走模型判斷；像閒聊就走機率閘。
// 模型才是最後的判斷者（可回 NO_REPLY 拒絕回覆），此處只求召回。
export function isHostingQuestion(text: string): boolean {
  const content = text.normalize("NFKC");
  return HOSTING_TERMS.test(content) || STRONG_QUESTION_MARKERS.test(content);
}

// 公開訊息安全網：拿掉所有可能 ping 到人的寫法（發送時另帶 allowedMentions parse: []）。
// 頻道連結 <#id> 不是提及人，保留；電子郵件中的 @ 不動。
export function stripPublicMentions(text: string): string {
  return text
    .replace(/<@!?\d+>/g, "")
    .replace(/<@&\d+>/g, "")
    .replace(/@everyone|@here/gi, "")
    .replace(/(^|\s)@([A-Za-z0-9_.\u4e00-\u9fa5-]{1,32})/g, "$1$2")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

// 公開回覆截斷：盡量在句尾切斷，超過一半長度才用句尾，否則硬切。
export function truncatePublicReply(text: string, maxLength = PUBLIC_REPLY_MAX_LENGTH): string {
  const content = text.trim();
  if (content.length <= maxLength) return content;
  const cut = content.slice(0, maxLength);
  const boundary = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf("！"), cut.lastIndexOf("？"), cut.lastIndexOf("\n"), cut.lastIndexOf(". "));
  if (boundary > maxLength * 0.5) return `${cut.slice(0, boundary + 1)}…`;
  return `${cut}…`;
}

// 模型回覆不得外洩金鑰：與客服單 runner 相同的遮蔽。
function scrubSecrets(text: string): string {
  let out = text;
  for (const key of ["SUB2API_API_KEY", "OPENAI_API_KEY"]) {
    const value = process.env[key];
    if (value) out = out.split(value).join("[已遮蔽]");
  }
  return out;
}

type PublicReplyKind = "answer" | "social" | "guide" | "handoff" | "none";

interface PublicReply {
  readonly kind: PublicReplyKind;
  readonly text: string;
  readonly handoff?: AgentHandoff;
}

interface PublicRunnerInput {
  readonly message: PublicChannelMessage;
  readonly linked: boolean;
  readonly services: readonly { readonly serviceRef: string; readonly displayName: string; readonly status: string }[];
  readonly recentContext: string;
  readonly actor: ActorContext;
  /** 閒聊路徑：無引用、無佐證的回覆是對話性質，不經引用守門。 */
  readonly casual: boolean;
}

// 轉人工時附上的「已確認」說明（給內部群的 relay 看）。
function buildChecks(attempted: ReadonlySet<string>, linked: boolean, evidence: ReadonlyArray<KnowledgeSearchResponse["matches"][number]>): string {
  const parts: string[] = [];
  if (attempted.has("search_support_knowledge")) {
    parts.push(evidence.length ? `已查詢知識庫，找到 ${evidence.length} 段相關說明。` : "已查詢知識庫，未找到相關說明。");
  }
  parts.push(linked ? "發問者已綁定商店帳號。" : "發問者未綁定商店帳號，無法讀取帳戶資料。");
  return parts.join(" ");
}

async function runPublicReply(input: PublicRunnerInput, deps: PublicChannelAgentDependencies): Promise<PublicReply> {
  const { message, linked, services, recentContext, actor, casual } = input;
  const prompt = message.content.trim();
  const evidence: KnowledgeSearchResponse["matches"] = [];
  const labelsById = new Map<string, string>();
  const accountReads: Record<string, unknown> = {};
  const attempted = new Set<string>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new TurnTimeout("draft")), ANSWER_LIMIT_MS);
  try {
    // 工具輸入不經 Value.Check（scripts 未直接依賴 TypeBox）：
    // schema 由 jsonSchema 傳給模型，execute 內再做防禦性檢查。
    const makeTool = (name: string, schema: Parameters<typeof jsonSchema>[0], description: string,
      execute: (input: unknown, signal: AbortSignal) => Promise<unknown>) => tool({
      description,
      inputSchema: jsonSchema(schema),
      execute: async (toolInput, { abortSignal = controller.signal }) => {
        abortSignal.throwIfAborted();
        attempted.add(name);
        return execute(toolInput, abortSignal);
      }
    });
    const tools: ToolSet = {
      search_support_knowledge: makeTool("search_support_knowledge", KnowledgeSearchRequestSchema,
        "Search reviewed KB; reference-only passages with citations.", async (toolInput, signal) => {
          const query = typeof (toolInput as { query?: unknown } | null)?.query === "string"
            ? (toolInput as { query: string }).query.trim() : "";
          const limit = typeof (toolInput as { limit?: unknown } | null)?.limit === "number"
            ? Math.min(Math.max(Math.floor((toolInput as { limit: number }).limit), 1), 8) : 8;
          const request = { query: query || prompt.slice(0, 300), limit };
          const response = await deps.knowledge.search(request, signal);
          const scored = response.matches.map(match => ({ match, score: retrievalConfidence(prompt, match.excerpt) }));
          let admitted = scored.filter(item => item.score >= 0.2).map(item => item.match);
          if (!admitted.length && scored.length) {
            const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
            if (best.score >= 0.1) admitted = [best.match];
          }
          admitted = [...new Map(admitted.map(match => [citation(match), match])).values()].slice(0, 8);
          const unique = new Map([...evidence, ...admitted].map(match => [citation(match), match]));
          evidence.length = 0;
          evidence.push(...unique.values());
          admitted.forEach((match, index) => labelsById.set(`[P${index + 1}]`, citation(match)));
          if (!admitted.length) return "知識庫中沒有相關說明。";
          return admitted.map((match, index) =>
            `[P${index + 1}] ${citation(match)} ${match.excerpt}`).join("\n");
        })
    };
    if (linked) {
      const refs = new Set(services.map(service => service.serviceRef));
      tools.get_my_server_status = makeTool("get_my_server_status",
        { type: "object", properties: { serviceRef: { type: "string", minLength: 1 } }, required: ["serviceRef"], additionalProperties: false },
        "Read the asker's own server status. serviceRef must be one of the listed services.", async (toolInput, _signal) => {
          const ref = (toolInput as { serviceRef?: unknown } | null)?.serviceRef;
          if (typeof ref !== "string" || !ref) return "沒有這個服務，請使用清單中的 serviceRef。";
          if (!refs.has(ref)) return "沒有這個服務，請使用清單中的 serviceRef。";
          try {
            const server = await deps.support.getMyServer(actor, ref);
            accountReads.get_my_server_status = `後端回報的伺服器狀態為 ${server.status}。`;
            return JSON.stringify({ serviceRef: server.serviceRef, displayName: server.displayName, status: server.status });
          } catch {
            return "目前無法讀取伺服器狀態。";
          }
        });
      tools.get_server_logs = makeTool("get_server_logs",
        { type: "object", properties: { serviceRef: { type: "string", minLength: 1 } }, required: ["serviceRef"], additionalProperties: false },
        "Read bounded redacted logs of the asker's own server.", async (toolInput, _signal) => {
          const ref = (toolInput as { serviceRef?: unknown } | null)?.serviceRef;
          if (typeof ref !== "string" || !ref) return "沒有這個服務，請使用清單中的 serviceRef。";
          if (!refs.has(ref)) return "沒有這個服務，請使用清單中的 serviceRef。";
          try {
            const logs = await deps.support.getServerLogs(actor, ref);
            accountReads.get_server_logs = "已讀取伺服器日誌（已遮蔽）。";
            return JSON.stringify(logs);
          } catch {
            return "目前無法讀取伺服器日誌。";
          }
        });
      tools.get_invoice = makeTool("get_invoice",
        { type: "object", properties: {}, additionalProperties: false },
        "Read the asker's latest invoice status. Never paste amounts, invoice numbers, or dates in a public reply.", async () => {
          try {
            const invoice = await deps.support.getInvoice(actor, WHMCS_LATEST_INVOICE_REF);
            accountReads.get_invoice = "已讀取最新帳單狀態。";
            return JSON.stringify(invoice);
          } catch {
            return "目前無法讀取帳單。";
          }
        });
    }
    const channelName = PUBLIC_CHANNEL_NAMES[message.channelId] ?? message.channelId;
    const contextLines = [
      `公開頻道：#${channelName}`,
      linked
        ? `發問者已綁定商店帳號。服務清單：${services.length
          ? services.map(service => `${service.displayName}（${service.serviceRef}，${service.status}）`).join("、")
          : "（無服務）"}`
        : "發問者未綁定商店帳號，無法讀取帳戶資料；需要帳戶資料的問題請引導綁定或開客服單。",
      recentContext ? `最近頻道上下文：\n${recentContext}` : ""
    ].filter(Boolean).join("\n");
    const agent = new ToolLoopAgent({
      model: deps.model,
      instructions: `${SYSTEM_PROMPT}\n${SHARED_INTENT_GUIDANCE}\n${PUBLIC_CHANNEL_ADDENDUM}\n\n${contextLines}`,
      tools,
      temperature: 0.2,
      maxRetries: 0,
      stopWhen: [stepCountIs(10)],
      providerOptions: { openai: { store: false } },
      toolCallConcurrency: 1
    });
    const result = await agent.generate({
      messages: [{ role: "user", content: prompt }],
      abortSignal: controller.signal
    });
    let reply = scrubSecrets(result.text).trim();
    const requestedHandoff = /(?:^|\n)STAFF_HANDOFF$/.test(reply);
    if (requestedHandoff) reply = reply.replace(/(?:^|\n)STAFF_HANDOFF$/, "").trimEnd();
    const socialReply = /(?:^|\n)SOCIAL_REPLY$/.test(reply);
    if (socialReply) reply = reply.replace(/(?:^|\n)SOCIAL_REPLY$/, "").trimEnd();
    const ticketGuide = /(?:^|\n)TICKET_GUIDE$/.test(reply);
    if (ticketGuide) reply = reply.replace(/(?:^|\n)TICKET_GUIDE$/, "").trimEnd();
    // [P1] 轉回 [source:line-line] 供引用守門驗證（與客服單 runner 相同）。
    reply = renderPassageIds(reply, labelsById);
    if (!reply || reply.toUpperCase() === "NO_REPLY") return { kind: "none", text: "" };
    const clarification = extractHandoffClarification(reply);
    const handoff: AgentHandoff = {
      question: prompt,
      checks: buildChecks(attempted, linked, evidence),
      ...(clarification.questions.length ? { questions: clarification.questions.join("\n") } : {})
    };
    if (requestedHandoff) return { kind: "handoff", text: "", handoff };
    if (socialReply) return { kind: "social", text: reply };
    // 路由指引是店主定好的政策（知識庫未完整記載時仍以此為準），不經引用守門。
    if (ticketGuide) return { kind: "guide", text: reply };
    // 閒聊回覆若無引用、無佐證，屬於對話性質，不經引用守門（否則閒聊永遠發不出去）。
    // 一旦帶引用或查過知識庫，就視為事實性回答，一律走守門。
    const hasCitation = /\[P\d+\]|\[[^\]]+:\d+-\d+\]/.test(reply);
    if (casual && !hasCitation && !evidence.length) return { kind: "social", text: reply };
    // 事實性回答：引用守門（與客服單相同標準），未過就轉人工。
    const gate = await evaluateCitationGate(
      { question: prompt, draft: reply, evidence, accountReads, scrub: scrubSecrets },
      deps.verifyDraft, controller.signal);
    if (!gate.grounded) return { kind: "handoff", text: "", handoff };
    return { kind: "answer", text: reply };
  } finally {
    clearTimeout(timer);
  }
}

export function createPublicChannelAgent(deps: PublicChannelAgentDependencies): {
  receive: (message: PublicChannelMessage) => Promise<PublicChannelOutcome>;
  postAnswer: (channelId: string, text: string) => Promise<void>;
  dispose: () => void;
} {
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;
  const staff = discordStaffRoleMembers(deps.guildMembers, deps.staffRoleIds);
  const lastCasualReplyAt = new Map<string, number>();
  const relayedMessages = new Set<string>();
  let disposed = false;

  async function fetchRecentContext(channel: PublicChannel, beforeId: string): Promise<string> {
    let recent: Map<string, PublicRecentMessage>;
    try {
      recent = await channel.messages.fetch({ limit: 5, before: beforeId });
    } catch {
      return "";
    }
    return [...recent.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .filter(msg => !msg.author.bot && msg.content.trim())
      .slice(-3)
      .map(msg => msg.content.trim().slice(0, 300))
      .join("\n");
  }

  // 發送前再確認：客服是否已在頻道內回覆（避免與真人重複回答）。
  async function staffAlreadyHelping(message: PublicChannelMessage): Promise<boolean> {
    let recent: Map<string, PublicRecentMessage>;
    try {
      recent = await message.channel.messages.fetch({ limit: 10, after: message.id });
    } catch {
      return false;
    }
    for (const msg of [...recent.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      if (msg.id === message.id || msg.author.bot) continue;
      if (await staff.has(msg.author.id)) return true;
    }
    return false;
  }

  async function openRelay(message: PublicChannelMessage, handoff: AgentHandoff): Promise<boolean> {
    if (!deps.escalate || relayedMessages.has(message.id)) return false;
    relayedMessages.add(message.id);
    const channelName = PUBLIC_CHANNEL_NAMES[message.channelId] ?? message.channelId;
    await deps.escalate(
      { guildId: deps.guildId, channelId: message.channelId, messageId: message.id },
      {
        ...handoff,
        question: `公開頻道 #${channelName} 的問題：\n${handoff.question}\n\n訊息連結：https://discord.com/channels/${deps.guildId}/${message.channelId}/${message.id}`
      });
    return true;
  }

  async function receive(message: PublicChannelMessage): Promise<PublicChannelOutcome> {
    if (disposed) return "ignored";
    if (message.guildId !== deps.guildId) return "ignored";
    if (!deps.channelIds.has(message.channelId)) return "ignored";
    if (message.channel.type !== ChannelType.GuildText) return "ignored";
    if (message.author.bot || message.webhookId) return "ignored";
    const content = message.content.trim();
    if (!content || content.length > 4000) return "ignored";
    // 客服人員的訊息不回：他們正在處理時，代理不搶話。
    if (await staff.has(message.author.id)) return "ignored";
    const hosting = isHostingQuestion(content);
    if (!hosting) {
      // 閒聊機率閘：10% 且同一頻道 30 分鐘內最多一次。
      if (random() >= PUBLIC_CASUAL_REPLY_PROBABILITY) return "silent";
      const last = lastCasualReplyAt.get(message.channelId);
      if (last !== undefined && now() - last < PUBLIC_CASUAL_COOLDOWN_MS) return "silent";
    }
    const actor: ActorContext = { actor: { discordUserId: message.author.id }, correlationId: message.id };
    let linked = false;
    let services: { serviceRef: string; displayName: string; status: string }[] = [];
    try {
      const listed = await deps.support.listMyServices(actor);
      linked = true;
      services = listed.map(service => ({
        serviceRef: service.serviceRef, displayName: service.displayName, status: service.status
      }));
    } catch (error) {
      // 未綁定或上游查詢失敗：只用知識庫回答，不因此開 relay。
      if (!(error instanceof IdentityNotLinkedError)) {
        console.warn(`公開頻道：查詢發問者服務失敗（${message.author.id}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const recentContext = await fetchRecentContext(message.channel, message.id);
    let reply: PublicReply;
    try {
      reply = await runPublicReply({ message, linked, services, recentContext, actor, casual: !hosting }, deps);
    } catch (error) {
      if (error instanceof TurnTimeout) {
        if (hosting && (await openRelay(message, {
          question: content,
          checks: "60 秒內未能完成回答。"
        }))) return "relayed";
        return "silent";
      }
      throw error;
    }
    if (reply.kind === "none") return "silent";
    if (reply.kind === "handoff") {
      if (hosting && reply.handoff && (await openRelay(message, reply.handoff))) return "relayed";
      return "silent";
    }
    if (await staffAlreadyHelping(message)) return "silent";
    const clean = truncatePublicReply(stripPublicMentions(reply.text));
    if (!clean) return "silent";
    await deps.sendMessage(message.channelId, clean);
    if (!hosting) lastCasualReplyAt.set(message.channelId, now());
    return "replied";
  }

  async function postAnswer(channelId: string, text: string): Promise<void> {
    // relay 回答後貼回公開頻道：同樣去提及、截斷，由 sendMessage 帶 allowedMentions。
    const clean = truncatePublicReply(stripPublicMentions(text));
    if (!clean) return;
    await deps.sendMessage(channelId, clean);
  }

  return {
    receive,
    postAnswer,
    dispose() { disposed = true; }
  };
}

// 啟動時檢查：機器人能否在該頻道看訊息、發訊息、讀歷史。
// 回傳 false 表示該頻道不可用（啟動時記錄，不讓整個代理掛掉）。
export function canUsePublicChannel(channel: TextChannel, botMember: GuildMember): boolean {
  const permissions = channel.permissionsFor(botMember);
  if (!permissions) return false;
  return permissions.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory
  ]);
}
