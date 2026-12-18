import {
  ButtonStyle, ChannelType, ComponentType, Events, LabelBuilder, MessageFlags, ModalBuilder, OverwriteType, PermissionFlagsBits, SectionBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
  type ButtonInteraction, type ChatInputCommandInteraction, type Client, type Guild, type GuildMember, type Interaction, type Message, type ModalSubmitInteraction,
  type PartialMessage, type TextChannel, type ThreadChannel, type Typing
} from "discord.js";
import type { HealthAlert } from "./health-alerts.js";
import { actionLabel, isAllowedImageUrl, modelPrices, permissionLabel, usageCost, type StaffChannel, type TicketCoordinator, type TicketDelivery } from "@support-ai-agent/agent";
import { PERMISSION_MODES, type ActionRecord, type AgentStore, type DeliveryMode, type KnowledgeEntry, type OrderReviewRecord, type PermissionMode, type RelayRecord, type StaffNoticeKind, type TicketRecord } from "@support-ai-agent/store";
import type { OrderButtonActions, OrderNotifier } from "./order-review.js";
import { isProgressMessage, ProgressBoard } from "./tool-progress.js";
import {
  ACCENT, AI_COMMAND, EPHEMERAL_V2, KNOWLEDGE_SOURCES, V2, button, cards, contentChunks, messageText, quote, row, settle, type ComponentJson
} from "./discord-ui.js";

export { chunkText } from "./discord-ui.js";

export const OPENER_TITLE = /^(?:🎫．一般客服|💰．帳務支援|🔔．售後服務) - \S/u;
export const CLOSED_TITLE = "🔒．客服單已關閉";
const PREVIEW_THREAD_NAME = "AI 測試模式預覽";

export interface DiscordAgentConfig {
  readonly guildId: string;
  readonly categoryIds: ReadonlySet<string>;
  readonly staffRoleIds: ReadonlySet<string>;
  readonly managementChannelId: string;
  /** 管理群分頻道；沒設定的類別發到 managementChannelId。 */
  readonly staffChannels?: Partial<Record<StaffChannelKind, string>>;
  readonly adminRoleId: string;
  readonly ownerUserId: string;
  readonly ticketBotId: string;
  readonly mode: DeliveryMode;
  /** 正式模式只開放這些分類；空集合表示全部分類。 */
  readonly liveCategoryIds: ReadonlySet<string>;
  /** WHMCS 後台服務頁網址，用於辨識開單訊息中的服務。 */
  readonly whmcsServicePage: URL | null;
  /** 需要人工審核的訂單要提及的身分組（每張訂單一次）。 */
  readonly orderMentionRoleId?: string;
  /** 免責聲明裡顯示的模型名稱。 */
  readonly modelLabel?: string;
}

/** 管理群訊息類別：新知識、詢問真人、操作核准、轉述紀錄、操作紀錄。 */
export type StaffChannelKind = "knowledge" | "ask" | "approval" | "relayLog" | "actionLog" | "order";

/** 詢問真人與操作核准的訊息最多保留這麼久；處理完會更早刪除。 */
const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const NOTICE_SWEEP_MS = 60_000;

/** 免責聲明（沿用 Coffee-Host/PteroAI 的文字）與授權方式說明。 */
export function disclaimerText(modelLabel: string): string {
  return [
    `本除錯與維護服務由 **人工智慧 (AI)** 自動生成並執行 (模型: \`${modelLabel}\`)。儘管 AI 經過專業訓練，但在複雜環境下仍可能出現不可預期的誤判或錯誤操作。`,
    "**__在繼續之前，我們強烈建議您對伺服器進行完整備份。\n\n超大咖託管 (Coffee Host) 不對因 AI 自動操作而衍生的任何結果 (包含但不限於資料遺失、檔案損壞、設定錯誤或服務中斷) 承擔責任。__**",
    "繼續使用本服務，即代表您已閱讀並同意自行承擔上述風險。",
    "請選擇 AI 可以對你的伺服器做什麼：",
    "🔍 **唯讀**：AI 只能查看日誌、檔案與設定，不會做任何修改。\n✋ **每次詢問**：每個修改前，AI 會用白話說明要做什麼並徵求你同意。\n🤖 **交給 AI 審核**：不再逐一詢問，由審核 AI 判斷操作是否安全合理後直接執行。",
    "之後想調整，直接在對話中明確告訴 AI 即可（例如「之後改東西前先問我」）。"
  ].join("\n\n");
}

export interface OpeningInfo {
  readonly customerId: string;
  readonly categoryLabel: string | null;
  readonly serviceRef: string | null;
  /** 開單訊息帶的服務名稱（去掉服務編號），用來判斷知識適用的服務範圍。 */
  readonly serviceLabel: string | null;
}

interface EmbedLike { readonly title: string | null; readonly url: string | null }
interface OpenerMessage {
  readonly author: { readonly id: string; readonly bot: boolean };
  readonly webhookId: string | null;
  readonly embeds: readonly EmbedLike[];
  readonly mentions: { readonly users: { keys(): IterableIterator<string> } };
  readonly content?: string;
}

/** 解析客服單 bot 的開單訊息：唯一被提及的使用者即開單客戶。 */
export function parseOpening(message: OpenerMessage, ticketBotId: string, servicePage: URL | null): OpeningInfo | null {
  if (message.author.id !== ticketBotId || !message.author.bot || message.webhookId !== null) return null;
  const title = message.embeds[0]?.title ?? "";
  if (!OPENER_TITLE.test(title)) return null;
  // 開單訊息的內文提及客戶。開單機器人不再發提及通知（allowedMentions 為空）時 mentions 會是空的，改從內文的 <@ID> 取得。
  let users = [...message.mentions.users.keys()];
  if (!users.length) users = [...new Set([...(message.content ?? "").matchAll(/<@!?(\d{17,20})>/gu)].map(match => match[1]!))];
  if (users.length !== 1 || !/^\d{17,20}$/u.test(users[0]!)) return null;
  const product = message.embeds[1];
  const id = /^#([1-9][0-9]{0,15}) - /u.exec(product?.title ?? "")?.[1];
  let serviceRef: string | null = null;
  if (id && servicePage && product?.url) {
    try {
      const url = new URL(product.url);
      if (url.origin === servicePage.origin && url.pathname === servicePage.pathname && url.searchParams.get("id") === id) serviceRef = `whmcs-service:${id}`;
    } catch { serviceRef = null; }
  }
  const serviceLabel = id ? (product?.title ?? "").replace(/^#\d+\s*-\s*/u, "").trim().slice(0, 200) || null : null;
  return { customerId: users[0]!, categoryLabel: title.replace(/^[^\s．]+．\s*/u, ""), serviceRef, serviceLabel };
}

export function isClosedNotice(message: OpenerMessage, ticketBotId: string): boolean {
  return message.author.id === ticketBotId && message.embeds[0]?.title === CLOSED_TITLE;
}

/** 開單機器人的「客服單已重新開啟」通知（標題可能帶前綴，例如「✅．」）。 */
export function isReopenedNotice(message: OpenerMessage, ticketBotId: string): boolean {
  return message.author.id === ticketBotId && (message.embeds[0]?.title ?? "").includes("客服單已重新開啟");
}

export { actionLabel };

/** /ai 調試指令（2026-12-16 擁有者要求）由主程式提供的功能；回傳給管理員看的文字。 */
export interface AdminTools {
  status(): Promise<string>;
  searchKnowledge(query: string): Promise<string>;
  askAi(question: string): Promise<string>;
  orders?(action: "pending" | "review" | "sweep", orderId: string | null): Promise<string>;
  sweep(target: "close" | "reminders"): Promise<string>;
}

/** 卡片文字上限（TextDisplay 最多 4000 字）。 */
function clip(text: string, max = 3_800): string { return text.length > max ? `${text.slice(0, max - 1)}…` : text; }

const STATE_LABELS: Record<string, string> = { AI_ACTIVE: "AI 處理中", WAITING_STAFF: "等真人回答", WAITING_APPROVAL: "等客服核准", HUMAN: "真人接手", CLOSED: "已關閉" };

const noMentions = { parse: [] as [] };

/** 提問卡片的按鈕：回答（由 AI 轉達）或直接接手。 */
function relayRow(relay: RelayRecord) {
  return row(button(`ag:ans:${relay.id}`, "回答", ButtonStyle.Primary),
    ...(relay.channelId.startsWith("public:") ? [] : [button(`ag:take:${relay.channelId}`, "直接接手", ButtonStyle.Secondary)]));
}

/** 回答或修正時選擇是否讓 AI 記住。 */
function scopeLabel(): LabelBuilder {
  return new LabelBuilder().setLabel("AI 要記住這個答案嗎？").setRadioGroupComponent({
    type: ComponentType.RadioGroup, custom_id: "scope", required: true, options: [
      { value: "general", label: "記住（以後同樣問題直接用）", default: true },
      { value: "once", label: "只適用這次（個案例外，不要記住）" }
    ] });
}

function readScope(interaction: ModalSubmitInteraction): "general" | "once" {
  try { return interaction.fields.getRadioGroup("scope") === "once" ? "once" : "general"; } catch { return "general"; }
}

/** 訊息附的圖片網址（只取 Discord CDN 上的圖片附件）。 */
export function imageUrls(message: Pick<Message, "attachments">): string[] {
  return [...message.attachments.values()]
    .filter(attachment => attachment.contentType?.startsWith("image/") && isAllowedImageUrl(attachment.url))
    .map(attachment => attachment.url);
}
const SOURCE_LABELS: Readonly<Record<string, string>> = KNOWLEDGE_SOURCES;

/** Discord 與客服單協調器之間的介接層。 */
/** AI 回覆下方的建議追問按鈕（最多 3 個，按鈕文字就是要送出的問題）。 */
export function suggestionRow(questions: readonly string[]) {
  return row(...questions.slice(0, 3).map((question, index) => button(`ag:sq:${index}`, question, ButtonStyle.Secondary).setEmoji("💬")));
}

export class DiscordAgentAdapter {
  #coordinator: TicketCoordinator | undefined;
  #staffCache: { at: number; ids: Set<string> } | undefined;
  readonly #threadLocks = new Map<string, Promise<ThreadChannel>>();
  readonly #pendingAdmissions = new Set<string>();

  constructor(private readonly client: Client, private readonly config: DiscordAgentConfig, private readonly store: AgentStore,
    private readonly log: (event: Record<string, unknown>) => void = event => console.log(JSON.stringify(event)),
    private readonly teach?: (text: string, userId: string) => Promise<KnowledgeEntry | null>) {}

  #managementGuildId: string | null = null;
  #publicRelay: ((relay: RelayRecord, answer: string) => Promise<void>) | undefined;
  #orderActions: OrderButtonActions | undefined;
  #admin: AdminTools | undefined;

  /** /ai 調試指令需要的主程式功能（系統狀態、知識庫、詢問 AI、訂單與巡查）。 */
  setAdminTools(tools: AdminTools): void { this.#admin = tools; }

  /** 訂單審核卡上的按鈕（接受訂單、寄更新帳戶資訊信）由訂單審核巡查處理。 */
  setOrderActions(actions: OrderButtonActions): void { this.#orderActions = actions; }

  /** WHMCS 後台的客戶資料頁面。 */
  #clientPage(clientId: string): string | null {
    return this.config.whmcsServicePage && /^\d+$/u.test(clientId) ? new URL(`clientssummary.php?userid=${clientId}`, this.config.whmcsServicePage).href : null;
  }

  /** WHMCS 後台的訂單頁面。 */
  #orderPage(orderId: string): string | null {
    return this.config.whmcsServicePage ? new URL(`orders.php?action=view&id=${encodeURIComponent(orderId)}`, this.config.whmcsServicePage).href : null;
  }

  /** 訂單審核的管理頻道通知。 */
  orderNotifier(): OrderNotifier {
    const issueLabel: Record<string, string> = { profile: "帳號資料", product: "需要人工開通的產品", payment: "付款或金額", account: "帳戶狀態",
      duplicate: "疑似同一人多個帳號", other: "其他" };
    // 客戶自己填的欄位：去掉 markdown 與提及符號，避免排版亂掉或夾帶連結、提及。
    const plain = (value: string | null | undefined, max = 120) => value ? value.replace(/[`*_~|<>@#[\]()\\]/gu, "").replace(/\s+/gu, " ").trim().slice(0, max) : "";
    const yesNo = (value: boolean | null | undefined, yes: string, no: string) => value === true ? yes : value === false ? no : "未知";
    const describe = (review: OrderReviewRecord) => {
      const page = this.#orderPage(review.orderId);
      const client = this.#clientPage(review.clientId);
      const c = review.summary.customer;
      const customer = c ? [
        `### 👤 客戶`,
        `**姓名：**${plain(c.name) || "（未填）"}${c.company ? `（${plain(c.company)}）` : ""}`,
        `**地址：**${[plain(c.address), plain(c.region), plain(c.country, 10)].filter(Boolean).join("，") || "（未填）"}`,
        `**帳戶：**#${review.clientId}${client ? `（[客戶資料](<${client}>)）` : ""} ・ ${plain(c.status, 20) || "未知"}${c.createdDate ? ` ・ ${plain(c.createdDate, 20)} 註冊` : ""}`,
        `-# Email ${yesNo(c.emailVerified, "已驗證", "未驗證")} ・ 電話${c.hasPhone ? "已填" : "未填"} ・ 同 IP 其他帳號 ${c.sameIpOtherClients} 個`
      ] : [];
      return [
        `### 🧾 訂單 ${review.number ? `#${review.number}` : review.orderId}${page ? ` [WHMCS 後台](<${page}>)` : ""}`,
        ...review.summary.items.map(item => `- ${plain(item, 200)}`),
        `**金額：**${review.summary.amount ?? "未知"} ・ **付款：**${review.summary.paymentStatus ?? "未知"}${c?.paymentMethod ? `（${plain(c.paymentMethod, 40)}）` : ""}${c?.promoCode ? ` ・ **優惠碼：**${plain(c.promoCode, 40)}` : ""}`,
        ...customer,
        `### ${review.verdict === "accept" ? "✅" : "⚠️"} 審核${review.issue ? `：${issueLabel[review.issue] ?? review.issue}` : ""}`,
        ...review.reasons.map(reason => `- ${reason}`),
        review.emailSentAt ? `📧 已寄出「更新帳戶資訊」信 <t:${Math.floor(review.emailSentAt / 1000)}:R>` : ""
      ].filter(Boolean).join("\n");
    };
    return {
      postReview: async (review, options) => {
        await this.#dropOrderNotices(review.orderId);
        // 需要人工審核的訂單提及客服身分組，每張訂單只提及一次（之後的提醒與重審不再提及；換了身分組才會再提及一次）。
        const ref = `order:${review.orderId}`;
        const ping = review.verdict === "manual" && !!this.config.orderMentionRoleId
          && !this.store.eventsFor(ref).some(event => event.type === "order_pinged" && event.data?.roleId === this.config.orderMentionRoleId);
        const suggestAccept = review.verdict === "accept";
        const header = `${options.reminder ? "⏰ " : ""}${suggestAccept ? "🤖 **AI 建議接受這張訂單**" : "🙋 **訂單需要人工審核**"}${options.reminder ? "（還沒有人處理）" : ""}`;
        const buttons = [button(`ag:ord:acc:${review.orderId}`, "接受訂單並開通", suggestAccept ? ButtonStyle.Success : ButtonStyle.Secondary)];
        if (options.emailButton) buttons.push(button(`ag:ord:mail:${review.orderId}`, "寄送更新帳戶資訊信", ButtonStyle.Primary));
        await this.#post("order", { accent: suggestAccept ? ACCENT.learned : ACCENT.approval, header, body: describe(review),
          note: review.mode === "suggest" ? "建議模式：AI 只提供建議，由客服決定。在 WHMCS 後台接受或取消也可以，處理後這則會自動消失。" : "在 WHMCS 後台接受或取消後，這則會自動消失。",
          rows: [row(...buttons)] }, { kind: "order", refId: review.orderId }, ping ? this.config.orderMentionRoleId : undefined);
        if (ping) this.store.logEvent("order_pinged", ref, { orderId: review.orderId, roleId: this.config.orderMentionRoleId });
      },
      activity: async (review, header, detail) => {
        await this.#post("actionLog", { accent: header.startsWith("❌") ? ACCENT.handoff : ACCENT.info, header, body: [describe(review), detail ?? ""].filter(Boolean).join("\n") });
      },
      clear: (orderId) => this.#dropOrderNotices(orderId),
      autoAccepted: async (review) => {
        // 自動接受的紀錄發到操作紀錄頻道；訂單審核頻道只放還要人處理的訂單，全部處理完就是空的。
        await this.#post("actionLog", { accent: ACCENT.info, header: "✅ **AI 已自動接受訂單並開通**", body: describe(review) });
      }
    };
  }

  #lastChannelSweep = 0;

  /**
   * 詢問真人與訂單審核頻道只放還要人處理的事：每 10 分鐘把頻道裡 bot 發的、已經沒有在追蹤的訊息刪掉
   * （舊版留下的卡片、刪除失敗的卡片），讓事情都處理完時頻道是空的。客服自己的訊息不動；
   * 剛發出 2 分鐘內的不動（追蹤紀錄可能還沒寫入）。
   */
  async #sweepStaffChannels(): Promise<void> {
    if (Date.now() - this.#lastChannelSweep < 10 * 60_000) return;
    this.#lastChannelSweep = Date.now();
    const kinds: StaffChannelKind[] = this.#orderActions ? ["ask", "order"] : ["ask"];
    const ids = new Set<string>();
    for (const kind of kinds) {
      const channel = await this.#staffChannel(kind);
      // 沒有專用頻道時（發到總管理頻道）不清，避免刪到其他紀錄。
      if (channel.id === this.config.managementChannelId || ids.has(channel.id)) continue;
      ids.add(channel.id);
      const tracked = new Set(this.store.staffNotices().map(notice => notice.messageId));
      const messages = await channel.messages.fetch({ limit: 100 });
      for (const message of messages.values()) {
        if (message.author.id !== this.client.user?.id || tracked.has(message.id) || Date.now() - message.createdTimestamp < 2 * 60_000) continue;
        await message.delete().catch(() => undefined);
      }
    }
  }

  async #dropOrderNotices(orderId: string): Promise<void> {
    for (const notice of this.store.staffNotices()) {
      if (notice.kind !== "order" || notice.refId !== orderId) continue;
      const channel = await this.#textChannel(notice.channelId).catch(() => null);
      await channel?.messages.delete(notice.messageId).catch(() => undefined);
      this.store.removeStaffNotice(notice.messageId);
    }
  }

  bind(coordinator: TicketCoordinator): void { this.#coordinator = coordinator; }

  /** 公開頻道提問的回答由公開頻道代理處理。 */
  setPublicRelayHandler(handler: (relay: RelayRecord, answer: string) => Promise<void>): void { this.#publicRelay = handler; }

  get #agent(): TicketCoordinator {
    if (!this.#coordinator) throw new Error("客服單協調器尚未綁定");
    return this.#coordinator;
  }

  #guild(): Guild {
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!guild?.available) throw new Error("無法存取客服 Discord 伺服器");
    return guild;
  }

  /** 每張客服單目前掛著建議追問按鈕的訊息（AI 又回覆或客戶自己打字時收掉）。 */
  readonly #suggestionMessages = new Map<string, string>();

  async #textChannel(id: string): Promise<TextChannel> {
    const channel = await this.client.channels.fetch(id);
    if (channel?.type !== ChannelType.GuildText) throw new Error("無法存取文字頻道");
    return channel;
  }

  modeFor(categoryId: string | null): DeliveryMode {
    if (this.config.mode !== "live") return "test";
    return !this.config.liveCategoryIds.size || (categoryId !== null && this.config.liveCategoryIds.has(categoryId)) ? "live" : "test";
  }

  // ── 身分 ──────────────────────────────────────────────────

  async #member(userId: string): Promise<GuildMember | null> {
    try { return await this.#guild().members.fetch({ user: userId }); }
    catch { return null; }
  }

  #isStaffMember(member: Pick<GuildMember, "roles"> | null | undefined): boolean {
    if (!member) return false;
    return member.roles.cache.has(this.config.adminRoleId) || [...this.config.staffRoleIds].some(id => member.roles.cache.has(id));
  }

  async isStaff(userId: string): Promise<boolean> {
    if (userId === this.config.ownerUserId) return true;
    return this.#isStaffMember(await this.#member(userId));
  }

  async #staffMemberIds(): Promise<Set<string>> {
    if (this.#staffCache && Date.now() - this.#staffCache.at < 10 * 60_000) return this.#staffCache.ids;
    const members = await this.#guild().members.fetch();
    const ids = new Set([...members.values()].filter(member => !member.user.bot && this.#isStaffMember(member)).map(member => member.id));
    this.#staffCache = { at: Date.now(), ids };
    return ids;
  }

  // ── 投遞（給協調器） ──────────────────────────────────────

  delivery(): TicketDelivery {
    return {
      sendToCustomer: async (ticket, text, options, sources) => {
        const channel = await this.#textChannel(ticket.channelId);
        // AI 又說話了：上一組建議追問已經過時，先收掉。
        await this.#clearSuggestions(ticket.channelId);
        let first: string | undefined;
        const ids: string[] = [];
        const chunks = contentChunks(text);
        const suggestions = options?.suggestions ?? [];
        // 給客戶的回覆用一般訊息內文（不是 Components V2），Discord 才會產生連結預覽。
        for (const [index, content] of chunks.entries()) {
          // 客服單內可以提及人：只通知這張單的客戶與在單裡發言過的人、客服與管理員身分組，每則最多 5 人，
          // 避免客戶用話術誘導 AI 大量提及其他人（@everyone／@here 已在代理端移除）。
          // 第一則可以用回覆（reply）客戶的訊息送出並通知他（repliedUser）；原訊息不見了就照常送出。
          const reply = !first && options?.replyTo ? { reply: { messageReference: options.replyTo, failIfNotExists: false } } : {};
          // 建議追問附在最後一段下方（一般按鈕列；回覆本身維持一般訊息內文，連結預覽才會出現）。
          const offer = index === chunks.length - 1 && suggestions.length ? { components: [suggestionRow(suggestions)] } : {};
          const sent = await channel.send({ content, ...reply, ...offer,
            allowedMentions: { ...await this.#ticketMentions(ticket, content), repliedUser: !first && options?.ping === true } });
          if (offer.components) this.#suggestionMessages.set(ticket.channelId, sent.id);
          first ??= sent.id;
          ids.push(sent.id);
        }
        // 記下回覆在回應哪些客戶訊息；客戶之後把它們刪掉，AI 的回覆也跟著刪（見 reply-cleanup.ts）。
        this.store.linkReplies(ticket.channelId, ids, sources ?? []);
        return first!;
      },
      postPreview: async (ticket, preview) => {
        const thread = await this.#previewThread(ticket);
        const header = { reply: "🧪 **AI 將發送給客戶**", notice: "🧪 **AI 將發送給客戶（並向內部提問）**",
          action: "🧪 **AI 將請求操作，並發送給客戶**" }[preview.kind];
        let last: Message | undefined;
        for (const container of cards({ accent: ACCENT.preview, header, body: quote(preview.text), ...(preview.note ? { note: preview.note } : {}),
          rows: [row(button("ag:fb:good", "👍 好", ButtonStyle.Success), button("ag:fb:bad", "👎 不好", ButtonStyle.Danger))] })) {
          last = await thread.send({ components: [container], flags: V2, allowedMentions: noMentions });
        }
        return last!.id;
      },
      postActionConfirmation: async (ticket, action) => {
        const buttons = row(button(`ag:act:yes:${action.id}`, "確認執行", ButtonStyle.Primary), button(`ag:act:no:${action.id}`, "取消", ButtonStyle.Secondary));
        if (ticket.mode === "live") {
          const channel = await this.#textChannel(ticket.channelId);
          await channel.send({ components: cards({ accent: ACCENT.approval, header: `<@${ticket.customerId}> 請確認是否要**${actionLabel(action.kind)}**？`, rows: [buttons] }),
            flags: V2, allowedMentions: { users: [ticket.customerId] } });
        } else {
          const thread = await this.#previewThread(ticket);
          await thread.send({ components: cards({ accent: ACCENT.preview, header: `🧪 客戶會看到確認按鈕：**${actionLabel(action.kind)}**`,
            note: "測試模式由客服代按，只模擬不執行", rows: [buttons] }), flags: V2, allowedMentions: noMentions });
        }
      },
      postAccessRequest: async ticket => {
        const buttons = row(
          button(`ag:perm:read_only:${ticket.channelId}`, "🔍 唯讀", ButtonStyle.Secondary),
          button(`ag:perm:ask:${ticket.channelId}`, "✋ 每次詢問", ButtonStyle.Primary),
          button(`ag:perm:auto:${ticket.channelId}`, "🤖 交給 AI 審核", ButtonStyle.Success),
          button(`ag:perm:declined:${ticket.channelId}`, "✖️ 我不同意", ButtonStyle.Danger));
        const body = disclaimerText(this.config.modelLabel ?? "AI");
        if (ticket.mode === "live") {
          const channel = await this.#textChannel(ticket.channelId);
          await channel.send({ components: cards({ accent: ACCENT.approval, header: `<@${ticket.customerId}> ⚠️｜免責聲明與使用警告`, body, rows: [buttons] }),
            flags: V2, allowedMentions: { users: [ticket.customerId] } });
        } else {
          const thread = await this.#previewThread(ticket);
          await thread.send({ components: cards({ accent: ACCENT.preview, header: "🧪 客戶會看到：⚠️｜免責聲明與使用警告", body,
            note: "測試模式由客服代客戶選擇", rows: [buttons] }), flags: V2, allowedMentions: noMentions });
        }
      },
      showTyping: async ticket => { await (await this.#textChannel(ticket.channelId)).sendTyping(); },
      mentionables: ticket => this.#mentionList(ticket),
      react: async (ticket, messageId, emoji, op) => {
        const message = await (await this.#textChannel(ticket.channelId)).messages.fetch(messageId);
        if (op === "add") await message.react(emoji);
        else await message.reactions.resolve(emoji)?.users.remove(this.client.user!.id);
      },
      // 結單透過開單機器人（Coffee-Host/ticket 的 events/aiTicketBridge.js）：送出指令訊息，由它貼出請求或關閉，並刪除指令訊息。
      requestClose: async (ticket, reason) => { await this.#ticketBotCommand(ticket, "close-request", reason); },
      forceClose: async (ticket, reason) => { await this.#ticketBotCommand(ticket, "close", reason); },
      // 工具進度：-# 小字，連續呼叫編輯在同一則（正式模式在客服單，測試模式在審閱討論串）。
      // 客戶刪掉這輪回應的訊息時，進度訊息也跟著刪（同回覆的 reply_links）。
      toolProgress: (ticket, sources) => {
        const target = ticket.mode === "live" ? this.#textChannel(ticket.channelId) : this.#previewThread(ticket);
        const board = new ProgressBoard({
          send: async content => {
            const sent = await (await target).send({ content, allowedMentions: noMentions, flags: MessageFlags.SuppressEmbeds });
            if (ticket.mode === "live") this.store.linkReplies(ticket.channelId, [sent.id], sources);
            return sent.id;
          },
          edit: async (id, content) => { await (await target).messages.edit(id, { content, allowedMentions: noMentions }); },
          remove: async id => { await (await target).messages.delete(id); }
        });
        return { push: event => board.push(event), finish: discard => board.finish(discard) };
      },
      closeRequestOpen: async (ticket, since) => {
        const channel = await this.#textChannel(ticket.channelId);
        const recent = await channel.messages.fetch({ limit: 100 });
        return recent.some(message => message.author.id === this.config.ticketBotId && message.createdTimestamp >= since - 60_000
          && message.components.some(row => "components" in row
            && row.components.some(component => "customId" in component && component.customId?.startsWith("ticket-close-confirm") === true)));
      }
    };
  }

  /**
   * AI 在這張客服單可以提及的人：客戶、在單裡發言過的人、回答過這張單提問的客服，以及被加進這個頻道的成員
   * （開單機器人用頻道權限加人）。身分組只限客服與管理員。
   */
  async #mentionTargets(ticket: TicketRecord): Promise<{ users: Map<string, string>; roles: Map<string, string> }> {
    const users = new Map<string, string>([[ticket.customerId, "客戶"]]);
    for (const message of this.store.transcript(ticket.channelId, 200)) {
      if (message.authorId && !users.has(message.authorId)) users.set(message.authorId, message.role === "staff" ? "真人客服" : "這張單的成員");
    }
    for (const relay of this.store.answeredRelays(ticket.channelId)) {
      if (relay.answeredBy && !users.has(relay.answeredBy)) users.set(relay.answeredBy, "回答過這張單提問的真人客服");
    }
    const channel = await this.#textChannel(ticket.channelId).catch(() => null);
    for (const overwrite of channel?.permissionOverwrites.cache.values() ?? []) {
      if (overwrite.type === OverwriteType.Member && overwrite.id !== this.client.user?.id && !users.has(overwrite.id)
        && overwrite.allow.has(PermissionFlagsBits.ViewChannel)) users.set(overwrite.id, "被加進這張單的成員");
    }
    const guild = this.#guild();
    const roles = new Map<string, string>();
    for (const id of [this.config.adminRoleId, ...this.config.staffRoleIds]) {
      const role = guild.roles.cache.get(id);
      if (role) roles.set(id, `${role.name}（${id === this.config.adminRoleId ? "管理員" : "客服"}身分組）`);
    }
    // 真人客服在這張單提過的身分組（客服單裡的發言、回答 AI 的提問、請 AI 轉達），例如「要催促就提及 VPS 團隊」
    // （客服單 1578433394482880673：AI 照做時被擋成空括號）。@everyone 與受管理的身分組（機器人、加成）不算。
    const staffTexts = [...this.store.transcript(ticket.channelId, 200).filter(message => message.role === "staff").map(message => message.content),
      ...this.store.answeredRelays(ticket.channelId, 20).map(relay => relay.answer ?? ""),
      ...this.store.eventsFor(ticket.channelId).filter(event => event.type === "staff_relayed").map(event => typeof event.data?.text === "string" ? event.data.text : "")];
    for (const text of staffTexts) {
      for (const match of text.matchAll(/<@&(\d{17,20})>/gu)) {
        const role = guild.roles.cache.get(match[1]!);
        if (role && role.id !== guild.id && !role.managed && !roles.has(role.id)) roles.set(role.id, `${role.name}（真人客服在這張單提過的身分組）`);
      }
    }
    return { users, roles };
  }

  /** 給代理看的可提及清單：每人附 Discord 顯示名稱，讓客戶用名字稱呼某人時對得上。 */
  async #mentionList(ticket: TicketRecord): Promise<string> {
    const { users, roles } = await this.#mentionTargets(ticket);
    const guild = this.#guild();
    const lines: string[] = [];
    for (const [id, role] of [...users].slice(0, 15)) {
      const member = guild.members.cache.get(id) ?? await this.#member(id);
      if (member?.user.bot) continue;
      lines.push(`- <@${id}> ${member?.displayName ?? "（已離開伺服器）"}：${role}`);
    }
    for (const [id, label] of roles) lines.push(`- <@&${id}> ${label}`);
    return lines.join("\n");
  }

  /** 實際發出通知的對象：只限可提及清單裡的人與身分組，每則最多 5 人、2 個身分組；被擋下的寫進 log 方便排查。 */
  async #ticketMentions(ticket: TicketRecord, text: string): Promise<{ users: string[]; roles: string[] }> {
    const { users: allowedUsers, roles: allowedRoles } = await this.#mentionTargets(ticket);
    const wantedUsers = [...new Set([...text.matchAll(/<@!?(\d{17,20})>/gu)].map(match => match[1]!))];
    const wantedRoles = [...new Set([...text.matchAll(/<@&(\d{17,20})>/gu)].map(match => match[1]!))];
    const users = wantedUsers.filter(id => allowedUsers.has(id)).slice(0, 5);
    const roles = wantedRoles.filter(id => allowedRoles.has(id)).slice(0, 2);
    if (users.length < wantedUsers.length || roles.length < wantedRoles.length) {
      this.log({ event: "mention_blocked", channelId: ticket.channelId,
        users: wantedUsers.filter(id => !users.includes(id)), roles: wantedRoles.filter(id => !roles.includes(id)) });
    }
    return { users, roles };
  }

  /** 開單機器人只聽 AI 客服送出的 [ai-ticket] 指令（純文字、不提及任何人），處理後會刪除。 */
  async #ticketBotCommand(ticket: TicketRecord, action: "close-request" | "close", reason: string): Promise<void> {
    const channel = await this.#textChannel(ticket.channelId);
    const clean = reason.replace(/\s+/gu, " ").trim().slice(0, 100);
    await channel.send({ content: `[ai-ticket] ${action}${clean ? ` ${clean}` : ""}`, allowedMentions: noMentions });
  }

  /**
   * 把客服加進私人討論串而不通知任何人：先發一則暫時訊息，再把它編輯成逐一提及每位客服。
   * 編輯訊息加入的提及不會發送通知，但被提及的人會加入討論串。身分組提及在私人討論串會漏人，所以逐一提及成員。
   */
  async #inviteStaff(thread: ThreadChannel): Promise<void> {
    const staff = [...await this.#staffMemberIds().catch(() => new Set<string>())];
    // 每則訊息最多 2000 字、提及上限 100 人；分批處理。
    for (let index = 0; index < staff.length; index += 50) {
      const batch = staff.slice(index, index + 50);
      try {
        const placeholder = await thread.send({ content: "正在初始化討論串…", allowedMentions: noMentions });
        await placeholder.edit({ content: batch.map(id => `<@${id}>`).join(" "), allowedMentions: { users: batch } });
      } catch (error) {
        console.error(JSON.stringify({ event: "preview_thread_invite_failed", threadId: thread.id, error: error instanceof Error ? error.message : String(error) }));
      }
    }
  }

  /** 每張客服單一個私人預覽討論串；客戶看不到。 */
  #previewThread(ticket: TicketRecord): Promise<ThreadChannel> {
    const existing = this.#threadLocks.get(ticket.channelId);
    if (existing) return existing;
    const work = (async () => {
      const channel = await this.#textChannel(ticket.channelId);
      const known = this.store.getTicket(ticket.channelId)?.reviewThreadId;
      if (known) {
        const thread = await this.client.channels.fetch(known).catch(() => null);
        if (thread?.isThread() && thread.parentId === channel.id) {
          if (thread.archived) await thread.setArchived(false).catch(() => undefined);
          return thread;
        }
      }
      const customer = await this.#member(ticket.customerId);
      const permissions = customer ? channel.permissionsFor(customer) : null;
      if (permissions?.has(PermissionFlagsBits.ManageThreads) || permissions?.has(PermissionFlagsBits.Administrator)) {
        throw new Error("客服單客戶可以看到私人討論串，不能貼預覽");
      }
      const thread = await channel.threads.create({ name: PREVIEW_THREAD_NAME, type: ChannelType.PrivateThread, invitable: false });
      this.store.updateTicket(ticket.channelId, { reviewThreadId: thread.id });
      await this.#inviteStaff(thread);
      return thread;
    })();
    this.#threadLocks.set(ticket.channelId, work);
    work.catch(() => this.#threadLocks.delete(ticket.channelId));
    return work;
  }

  // ── 管理頻道（給協調器） ──────────────────────────────────

  async #management(): Promise<TextChannel> { return this.#textChannel(this.config.managementChannelId); }

  async #staffChannel(kind: StaffChannelKind): Promise<TextChannel> {
    // 訂單審核頻道沒設定時發到核准頻道。
    const channels = this.config.staffChannels;
    return this.#textChannel(channels?.[kind] ?? (kind === "order" ? channels?.approval : undefined) ?? this.config.managementChannelId);
  }

  /**
   * 發到管理群的某一類頻道；notice 表示這是有時效的訊息，處理完或過期後由 #sweepNotices 刪除。回傳最後一則訊息 ID。
   * 管理群一律不提及任何人或身分組（擁有者 2026-12-10 指示）。
   */
  /** 服務異常警示與恢復通知（操作紀錄頻道）：異常時提及訂單審核用的身分組，恢復時不提及。 */
  async healthAlert(alert: HealthAlert): Promise<void> {
    const at = (ms: number) => `<t:${Math.floor(ms / 1000)}:f>`;
    if (alert.kind === "down") {
      await this.#post("actionLog", { accent: ACCENT.handoff, header: `⚠️ **服務異常：${alert.label}**`,
        body: [`從 ${at(alert.since)} 起失敗 ${alert.failures} 次${alert.detail ? `（${alert.detail}）` : ""}。`,
          "AI 碰到這個服務時會改請客戶稍候或問真人；恢復後會在這裡通知。"].join("\n") }, undefined, this.config.orderMentionRoleId);
    } else {
      await this.#post("actionLog", { accent: ACCENT.info, header: `✅ **已恢復：${alert.label}**`,
        body: `${at(alert.since)} 起的異常已經 10 分鐘沒有再發生（期間共失敗 ${alert.failures} 次）。` });
    }
  }

  async #post(kind: StaffChannelKind, spec: Parameters<typeof cards>[0], notice?: { kind: StaffNoticeKind; refId: string }, mentionRole?: string): Promise<string> {
    const channel = await this.#staffChannel(kind);
    // 要提及身分組時放在第一張卡的開頭，只通知這個身分組。
    const containers = cards(mentionRole ? { ...spec, header: `<@&${mentionRole}> ${spec.header ?? ""}` } : spec);
    let last: Message | undefined;
    for (const [index, container] of containers.entries()) {
      last = await channel.send({ components: [container], flags: V2,
        allowedMentions: mentionRole && index === 0 ? { parse: [], roles: [mentionRole] } : noMentions });
      if (notice) this.store.addStaffNotice({ messageId: last.id, channelId: channel.id, kind: notice.kind, refId: notice.refId });
    }
    return last!.id;
  }

  /** 刪掉已處理（問題已回答或取消、操作已決定）或過期的即時訊息，避免管理群無限堆積。 */
  async #sweepNotices(): Promise<void> {
    const now = Date.now();
    for (const notice of this.store.staffNotices()) {
      let obsolete = now - notice.createdAt > NOTICE_MAX_AGE_MS;
      if (!obsolete && notice.kind === "follow_up") {
        // 跟進提醒：客服單有新訊息（有人跟進）、正在請求結單或已結單就刪除。
        const [ticketChannelId = "", messageId = ""] = notice.refId.split(":");
        const ticket = this.store.getTicket(ticketChannelId);
        // 已經改成問真人（有開著的提問）也刪掉舊的提醒卡。
        obsolete = !ticket || ticket.state === "CLOSED" || ticket.closeRequestedAt !== null || this.store.openRelays(ticketChannelId).length > 0 ||
          this.store.transcript(ticketChannelId, 1).at(-1)?.id !== messageId;
      } else if (!obsolete && notice.kind === "order") {
        // 訂單審核卡：訂單已有結果（接受、取消、標為詐騙）就刪除。
        obsolete = this.store.getOrderReview(notice.refId)?.outcome !== null;
      } else if (!obsolete && notice.kind === "action") {
        const action = this.store.getAction(notice.refId);
        obsolete = !action || !["pending_customer", "pending_staff", "pending_review"].includes(action.status);
      } else if (!obsolete) {
        const relay = this.store.getRelay(notice.refId);
        obsolete = !relay || relay.status !== "open" || this.store.getTicket(relay.channelId)?.state === "CLOSED";
      }
      if (!obsolete) continue;
      const channel = await this.#textChannel(notice.channelId).catch(() => null);
      const deleted = channel ? await channel.messages.delete(notice.messageId).then(() => true, (error: { code?: number }) => error.code === 10008) : false;
      // 訊息已不存在（10008）或已刪除才移除紀錄；暫時失敗下一輪再試。
      if (deleted || !channel) this.store.removeStaffNotice(notice.messageId);
    }
    await this.#sweepStaffChannels().catch(error => this.#fail("sweep_staff_channels", error));
  }

  /** 同一個問題只保留最新一則提醒。 */
  /** 刪掉同一張客服單（或同一則公開頻道提問）在詢問真人頻道的舊訊息：每張單在那裡只保留一則。 */
  async #dropQuestionNotices(relayChannelId: string): Promise<void> {
    for (const notice of this.store.staffNotices()) {
      if (notice.kind === "action" || this.store.getRelay(notice.refId)?.channelId !== relayChannelId) continue;
      const channel = await this.#textChannel(notice.channelId).catch(() => null);
      await channel?.messages.delete(notice.messageId).catch(() => undefined);
      this.store.removeStaffNotice(notice.messageId);
    }
  }

  /** 詢問真人頻道的提問卡：一張客服單只有一則，提問、補充與提醒都換成最新的一則（內容含完整問題與補充資料）。 */
  async #postQuestion(ticket: TicketRecord, relay: RelayRecord, header: string): Promise<string> {
    await this.#dropQuestionNotices(relay.channelId);
    const supplements = relay.supplements.length ? `\n**補充資料：**\n${relay.supplements.map(text => `- ${text.slice(0, 500)}`).join("\n")}` : "";
    const where = ` · <#${ticket.channelId}>${ticket.mode === "test" ? "（測試模式）" : ""}`;
    return this.#post("ask", { accent: relay.urgent ? ACCENT.handoff : ACCENT.ask, header: `${header}${where}`,
      body: `**問題：**${relay.question.slice(0, 1_500)}${supplements}\n**對話摘錄：**\n${quote(relay.context)}`,
      note: "按「回答」由 AI 整理後回覆客戶；需要親自和客戶談就按「直接接手」，處理完用 /ai 交還給ai。", rows: [relayRow(relay)] },
      { kind: "relay", refId: relay.id });
  }

  staffChannel(): StaffChannel {
    const where = (ticket: TicketRecord, test = "（測試模式）") => ` · <#${ticket.channelId}>${ticket.mode === "test" ? test : ""}`;
    return {
      askStaff: (ticket, relay) => this.#postQuestion(ticket, relay, relay.urgent ? "🚨 **緊急：AI 需要協助**" : "❓ **AI 需要協助**"),
      supplementQuestion: async (ticket, relay) => {
        await this.#postQuestion(ticket, relay, `📎 **${relay.urgent ? "緊急提問" : "提問"}有新的補充資料**`);
      },
      remindQuestion: async (ticket, relay, waitedMinutes) => {
        const waited = waitedMinutes >= 2 * 24 * 60 ? `${Math.floor(waitedMinutes / (24 * 60))} 天`
          : waitedMinutes >= 120 ? `${Math.floor(waitedMinutes / 60)} 小時` : `${waitedMinutes} 分鐘`;
        await this.#postQuestion(ticket, relay, `⏰ **${relay.urgent ? "緊急提問" : "提問"}已等待 ${waited}，客戶還在等**`);
      },
      relayReplied: async (ticket, relay, reply) => {
        await this.#post("relayLog", { accent: ACCENT.info, header: `🤖 **AI 已依 <@${relay.answeredBy ?? ""}> 的回答${reply.delivered ? "回覆客戶" : "產生回覆（測試模式，未送出）"}**${where(ticket, "")}`,
          body: quote(reply.text), note: "轉述有誤就按「修正」：AI 會向客戶更正。",
          rows: [row(button(`ag:fix:${ticket.channelId}:${reply.messageId}`, "修正", ButtonStyle.Secondary))] });
      },
      requestApproval: async (ticket, action) => {
        const params = Object.entries(action.params).map(([key, value]) => `${key}: ${String(value).slice(0, 300)}`).join("\n");
        await this.#post("approval", { accent: ACCENT.approval, header: `⚠️ **操作需要核准**${where(ticket, "（測試模式，只模擬）")}`,
          body: `**操作：**${actionLabel(action.kind)}（${action.serviceRef}）\n${params ? `**參數：**\n\`\`\`\n${params}\n\`\`\`\n` : ""}**原因：**${action.reason}`,
          rows: [row(button(`ag:act:yes:${action.id}`, "核准並執行", ButtonStyle.Danger), button(`ag:act:no:${action.id}`, "拒絕", ButtonStyle.Secondary))] }, { kind: "action", refId: action.id });
      },
      autoReturned: async (ticket, waitedMinutes) => {
        await this.#post("relayLog", { accent: ACCENT.info, header: `🔄 **客戶等了 ${waitedMinutes} 分鐘沒有客服回覆，AI 已接回處理**${where(ticket, "")}`,
          note: "要繼續親自處理就直接在客服單發言，AI 會再次停手。" });
      },
      followUpNeeded: async (ticket, idleHours, reason, messageId) => {
        await this.#post("ask", { accent: ACCENT.handoff, header: `⏰ **答應客戶會再回覆，但已經 ${idleHours} 小時沒有進度**${where(ticket, "")}`,
          body: reason ? `**目前狀況：**${reason.slice(0, 300)}` : "",
          note: "請到客服單跟進客戶（在客服單發言 AI 會停手，處理完可用 /ai 交還給ai）。客服單有新訊息或結單後，這則提醒會自動消失。" },
        { kind: "follow_up", refId: `${ticket.channelId}:${messageId}` });
      },
      permissionChanged: async (ticket, from, to, said) => {
        // 放寬（例如每次詢問 → 交給 AI 審核）用醒目的顏色。
        const rank: Record<string, number> = { declined: 0, read_only: 1, ask: 2, auto: 3 };
        const looser = (rank[to] ?? 0) > (rank[from] ?? 0);
        await this.#post("actionLog", { accent: looser ? ACCENT.approval : ACCENT.info, header: `🔐 **授權方式變更**${where(ticket, "")}`,
          body: `${permissionLabel(from)} → **${permissionLabel(to)}**\n${said ? `**依據客戶原話：**\n${quote(said.slice(0, 500))}` : "-# 客戶用按鈕變更"}` });
      },
      ticketForceClosed: async (ticket, reason) => {
        await this.#post("actionLog", { accent: ACCENT.info, header: `🔒 **AI 已直接關閉客服單**${where(ticket, "")}`, body: `**原因：**${reason}` });
      },
      actionFinished: async (ticket, action, who) => {
        const params = Object.entries(action.params).map(([key, value]) => `${key}: ${String(value).slice(0, 300)}`).join("\n");
        const outcome = action.status === "executed" ? "✅ 已執行" : action.status === "failed" ? "❌ 執行失敗" : "🧪 測試模式模擬";
        await this.#post("actionLog", { accent: action.status === "failed" ? ACCENT.handoff : ACCENT.info,
          header: `${outcome}：**${actionLabel(action.kind)}**${where(ticket, "")}`,
          body: `**服務：**${action.serviceRef}\n**同意者：**${who}${action.decidedBy ? `（<@${action.decidedBy}>）` : ""}\n${params ? `**參數：**\n\`\`\`\n${params}\n\`\`\`\n` : ""}**原因：**${action.reason}\n**結果：**\n${quote((action.result ?? "").slice(0, 1_200) || "（無）")}` });
      }
    };
  }

  /** 新知識通知：一般知識可撤銷，敏感知識由擁有者批准。 */
  async notifyLearned(entry: KnowledgeEntry): Promise<string | undefined> {
    const pending = entry.status === "pending_owner";
    const channel = await this.#staffChannel("knowledge");
    const sent = await channel.send({
      components: cards({
        accent: pending ? ACCENT.pending : ACCENT.learned,
        header: pending ? "📚 **學到新知識，待擁有者批准**（涉及價格或政策）" : "📚 **學到新知識（已生效）**",
        body: `**${entry.kind === "case" ? "經驗" : "規定"}：${entry.title}**\n${quote(entry.body.slice(0, 1_500))}`,
        note: `來源：${SOURCE_LABELS[entry.source] ?? entry.source} · ID ${entry.id}`,
        rows: [this.#knowledgeRow(entry)]
      }),
      flags: V2, allowedMentions: noMentions
    });
    return sent.id;
  }

  /** 依知識目前狀態給對應的按鈕。 */
  #knowledgeRow(entry: KnowledgeEntry) {
    switch (entry.status) {
      case "pending_owner": return row(button(`ag:kn:approve:${entry.id}`, "批准", ButtonStyle.Success), button(`ag:kn:reject:${entry.id}`, "拒絕", ButtonStyle.Secondary));
      case "active": return row(button(`ag:kn:revoke:${entry.id}`, "撤銷", ButtonStyle.Danger));
      case "revoked": return row(button(`ag:kn:restore:${entry.id}`, "恢復", ButtonStyle.Secondary));
      case "rejected": return row(button(`ag:kn:done:${entry.id}`, "已拒絕", ButtonStyle.Secondary, true));
    }
  }

  /** 在客服 Discord 伺服器註冊 /ai 指令（伺服器指令立即生效）。 */
  /** 管理頻道可能在另一個 Discord 伺服器；兩邊都註冊 /ai。 */
  async registerCommands(): Promise<void> {
    // 清掉舊版（PteroAI）留下的全域指令（/ai、/vector）：現在只用伺服器指令（2026-12-16 擁有者要求）。
    const global = await this.client.application?.commands.fetch().catch(() => null);
    if (global?.size) {
      await this.client.application!.commands.set([]);
      this.log({ event: "global_commands_cleared", names: [...global.values()].map(command => command.name) });
    }
    await this.#guild().commands.set([AI_COMMAND.toJSON()]);
    const management = await this.#management();
    this.#managementGuildId = management.guildId;
    if (management.guildId !== this.config.guildId) await management.guild.commands.set([AI_COMMAND.toJSON()]);
  }

  // ── 事件 ──────────────────────────────────────────────────

  attach(): () => void {
    const onMessage = (message: Message) => { void this.onMessage(message).catch(error => this.#fail("message", error)); };
    const onInteraction = (interaction: Interaction) => { void this.onInteraction(interaction).catch(error => this.#fail("interaction", error)); };
    const onChannelDelete = (channel: { id: string }) => { void this.#agent.closeTicket(channel.id).catch(error => this.#fail("channel_delete", error)); };
    const onTyping = (typing: Typing) => { void this.#onTyping(typing).catch(error => this.#fail("typing", error)); };
    const onMessageUpdate = (_old: Message | PartialMessage, message: Message | PartialMessage) => {
      if (!message.partial) void this.onMessage(message, true).catch(error => this.#fail("message_update", error));
    };
    this.client.on(Events.MessageCreate, onMessage);
    this.client.on(Events.MessageUpdate, onMessageUpdate);
    this.client.on(Events.InteractionCreate, onInteraction);
    this.client.on(Events.ChannelDelete, onChannelDelete);
    this.client.on(Events.TypingStart, onTyping);
    const sweep = setInterval(() => { void this.#sweepNotices().catch(error => this.#fail("sweep_notices", error)); }, NOTICE_SWEEP_MS);
    sweep.unref();
    return () => {
      clearInterval(sweep);
      this.client.off(Events.MessageCreate, onMessage);
      this.client.off(Events.MessageUpdate, onMessageUpdate);
      this.client.off(Events.InteractionCreate, onInteraction);
      this.client.off(Events.ChannelDelete, onChannelDelete);
      this.client.off(Events.TypingStart, onTyping);
    };
  }

  /** 有人在客服單打字：客戶打字時 AI 等他打完再回；真人客服打字時 AI 暫停回覆。 */
  async #onTyping(typing: Typing): Promise<void> {
    const user = typing.user;
    if (!typing.inGuild() || user.bot || user.id === this.client.user?.id) return;
    const ticket = this.store.getTicket(typing.channel.id);
    if (!ticket || ticket.state === "CLOSED") return;
    if (ticket.customerId === user.id) { this.#agent.customerTyping(typing.channel.id, typing.startedTimestamp); return; }
    if (!await this.isStaff(user.id)) return;
    this.#agent.staffTyping(typing.channel.id, typing.startedTimestamp);
  }

  #fail(stage: string, error: unknown): void {
    this.log({ event: "discord_agent_error", stage, error: error instanceof Error ? error.message : String(error) });
  }

  #channelDirectory: { at: number; text: string } | null = null;

  /** 伺服器上所有人都看得到的頻道（排除客服單分類），給代理寫 <#頻道ID>；10 分鐘更新一次。 */
  channelDirectory(): string | undefined {
    if (this.#channelDirectory && Date.now() - this.#channelDirectory.at < 10 * 60_000) return this.#channelDirectory.text || undefined;
    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (!guild) return undefined;
    const everyone = guild.roles.everyone;
    const listed = [...guild.channels.cache.values()].flatMap(channel => {
      if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement && channel.type !== ChannelType.GuildForum) return [];
      if (channel.parentId && this.config.categoryIds.has(channel.parentId)) return [];
      if (!channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)) return [];
      return [channel];
    }).sort((left, right) => (left.parent?.position ?? -1) - (right.parent?.position ?? -1) || left.position - right.position).slice(0, 80);
    const text = listed.map(channel => `- ${channel.parent ? `${channel.parent.name} / ` : ""}#${channel.name}：<#${channel.id}>`).join("\n");
    this.#channelDirectory = { at: Date.now(), text };
    return text || undefined;
  }

  #isTicketChannel(channel: unknown): channel is TextChannel {
    const text = channel as TextChannel | null;
    return text?.type === ChannelType.GuildText && text.guildId === this.config.guildId && !!text.parentId && this.config.categoryIds.has(text.parentId);
  }

  /** AI 的管理群頻道（新知識、詢問真人、操作核准、轉述紀錄、操作紀錄）只放 AI 的訊息；真人發言一律刪除，避免淹沒待處理事項。 */
  #isAgentChannel(channelId: string): boolean {
    return Object.values(this.config.staffChannels ?? {}).includes(channelId);
  }

  async onMessage(message: Message, edited = false): Promise<void> {
    if (!edited && !message.author.bot && !message.system && this.#isAgentChannel(message.channelId)) {
      await message.delete().catch(error => this.#fail("delete_staff_message", error));
      return;
    }
    if (!message.inGuild() || message.guildId !== this.config.guildId || !this.#isTicketChannel(message.channel)) return;
    const channel = message.channel;
    if (message.author.id === this.client.user?.id) return;
    if (message.author.bot) {
      if (edited) return;
      const opening = parseOpening(message, this.config.ticketBotId, this.config.whmcsServicePage);
      if (opening) {
        // 剛開的新單：附上問候摘要（顯示名稱取自快取，取不到時問候不具名）。
        const displayName = channel.guild.members.cache.get(opening.customerId)?.displayName;
        this.#admit(channel, opening, { greet: displayName ? { displayName } : {} });
        return;
      }
      if (isClosedNotice(message, this.config.ticketBotId)) await this.#agent.closeTicket(channel.id);
      else if (isReopenedNotice(message, this.config.ticketBotId)) await this.#agent.reopenTicket(channel.id);
      return;
    }
    const images = imageUrls(message);
    if (edited || message.webhookId || (!message.content.trim() && !images.length)) return;
    let ticket = this.store.getTicket(channel.id);
    if (!ticket) {
      await this.admitFromHistory(channel);
      ticket = this.store.getTicket(channel.id);
      if (!ticket || this.store.hasMessage(message.id)) return;
    }
    const content = message.content;
    if (message.author.id === ticket.customerId) {
      void this.#clearSuggestions(channel.id);
      this.#agent.customerMessage({ channelId: channel.id, messageId: message.id, authorId: message.author.id, content, createdAt: message.createdTimestamp, images });
      return;
    }
    if (!await this.isStaff(message.author.id)) return;
    this.#agent.staffMessage({ channelId: channel.id, messageId: message.id, authorId: message.author.id, content, createdAt: message.createdTimestamp, images });
  }

  // ── /ai 斜線指令 ──────────────────────────────────────────

  /** 模型花費（依 MODEL_PRICES／OpenAI 官方單價估算）：總額、每張客服單平均、依用途拆分、最貴的客服單。 */
  #costLines(since: number): string[] {
    const rows = this.store.usageRows(since);
    if (!rows.length) return ["💰 模型花費：還沒有用量紀錄"];
    const prices = modelPrices(process.env);
    const labels: Record<string, string> = { agent: "AI 回覆", grounding: "依據檢查", reviewer: "審核模型", close_judge: "結單判斷", notice: "通知撰寫", learning: "學習",
      image: "看圖", hygiene: "知識整理", order_review: "訂單審核", public: "公開頻道", embedding: "嵌入向量", other: "其他" };
    let total = 0, input = 0, cached = 0, output = 0, unpriced = 0;
    const byPurpose = new Map<string, number>(), byTicket = new Map<string, number>();
    for (const row of rows) {
      input += row.input; cached += row.cached; output += row.output;
      const cost = usageCost(prices, row);
      if (cost === null) { unpriced += row.input + row.output; continue; }
      total += cost;
      byPurpose.set(row.purpose, (byPurpose.get(row.purpose) ?? 0) + cost);
      if (row.channelId && /^\d{17,20}$/u.test(row.channelId)) byTicket.set(row.channelId, (byTicket.get(row.channelId) ?? 0) + cost);
    }
    const usd = (value: number) => `US$${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`;
    const ticketTotal = [...byTicket.values()].reduce((sum, value) => sum + value, 0);
    const top = [...byTicket].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, value]) => `<#${id}> ${usd(value)}`).join("、");
    return [
      `💰 模型花費（依 OpenAI 官方單價估算，實際以帳單為準）：${usd(total)}；客服單 ${byTicket.size} 張，平均每張 ${byTicket.size ? usd(ticketTotal / byTicket.size) : "—"}`,
      `└ token：輸入 ${input.toLocaleString("en-US")}（快取 ${input ? Math.round(cached / input * 100) : 0}%）、輸出 ${output.toLocaleString("en-US")}${unpriced ? `；沒有單價的 ${unpriced.toLocaleString("en-US")}` : ""}`,
      `└ 依用途：${[...byPurpose].sort((a, b) => b[1] - a[1]).map(([purpose, value]) => `${labels[purpose] ?? purpose} ${usd(value)}`).join("、")}`,
      ...(top ? [`└ 最貴的客服單：${top}`] : [])
    ];
  }

  async #slashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.guildId !== this.config.guildId && interaction.guildId !== this.#managementGuildId) return;
    const reply = (spec: Parameters<typeof cards>[0]) =>
      interaction.reply({ components: cards(spec), flags: EPHEMERAL_V2, allowedMentions: noMentions }).then(() => undefined);
    if (!await this.isStaff(interaction.user.id)) return reply({ body: "這個指令只限客服人員。" });
    const sub = interaction.options.getSubcommand();
    switch (sub) {
      case "stats": {
        const days = interaction.options.getInteger("days") ?? 7;
        const metrics = this.store.metrics(Date.now() - days * 86_400_000);
        const rate = (part: number, whole: number) => whole ? `${Math.round(part / whole * 100)}%` : "—";
        const usage = this.store.toolUsage(Date.now() - days * 86_400_000);
        const orders = this.store.orderReviewStats(Date.now() - days * 86_400_000);
        const decided = orders.agree.acceptAccepted + orders.agree.acceptRejected + orders.agree.manualAccepted + orders.agree.manualRejected;
        const orderLines = orders.reviewed ? [
          `訂單審核：${orders.reviewed} 張，AI 建議接受 ${orders.suggestedAccept}、轉人工 ${orders.manual}、自動接受 ${orders.autoAccepted}、寄更新資料信 ${orders.emailsSent}`,
          `└ 建議模式一致率 ${rate(orders.agree.acceptAccepted + orders.agree.manualRejected, decided)}（已有結果 ${decided} 張）：AI 說接受、客服也接受 ${orders.agree.acceptAccepted}；**AI 說接受、客服卻取消 ${orders.agree.acceptRejected}**；AI 說人工、客服直接接受 ${orders.agree.manualAccepted}`
        ] : [];
        const costLines = this.#costLines(Date.now() - days * 86_400_000);
        const service = this.store.serviceStats(Date.now() - days * 86_400_000);
        const duration = (ms: number | null) => ms === null ? "—" : ms < 90_000 ? `${Math.round(ms / 1000)} 秒` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} 分鐘` : `${(ms / 3_600_000).toFixed(1)} 小時`;
        const serviceLines = [
          `速度：第一次回覆中位數 ${duration(service.firstReplyMedianMs)}（最慢 ${duration(service.firstReplyMaxMs)}）、開單到結單中位數 ${duration(service.resolutionMedianMs)}、AI 每輪中位數 ${duration(service.turnMedianMs)}；客戶打斷 AI ${service.interruptions} 次`,
          `問真人：回答等待中位數 ${duration(service.staffWaitMedianMs)}（最久 ${duration(service.staffWaitMaxMs)}，共回答 ${service.staffAnswers} 則），目前還沒回答 ${service.openRelays} 則；審核模型核准 ${service.reviewApproved}/${service.reviewed}（${rate(service.reviewApproved, service.reviewed)}）`
        ];
        const topTools = usage.tools.slice(0, 8).map(tool => `\`${tool.name}\` ${tool.calls}${tool.failures ? `（失敗 ${rate(tool.failures, tool.calls)}）` : ""}`).join("、");
        return reply({ accent: ACCENT.info, header: `📊 **最近 ${days} 天**`, body: [
          `客服單：開 ${metrics.ticketsOpened}、結 ${metrics.ticketsClosed}，其中沒有真人接手 ${metrics.closedWithoutHuman}（${rate(metrics.closedWithoutHuman, metrics.ticketsClosed)}，目標 80%）`,
          `└ AI 完全自己處理 ${metrics.closedAiOnly}（${rate(metrics.closedAiOnly, metrics.ticketsClosed)}）、AI 問過真人後處理 ${metrics.closedStaffAssisted}（${rate(metrics.closedStaffAssisted, metrics.ticketsClosed)}）、真人接手 ${metrics.closedHumanTakeover}（${rate(metrics.closedHumanTakeover, metrics.ticketsClosed)}）`,
          `AI 回覆 ${metrics.replies}、問真人 ${metrics.askStaff}、轉人工 ${metrics.handoffs}`,
          `工具：${usage.turns} 輪，平均每輪 ${usage.turns ? (usage.calls / usage.turns).toFixed(1) : "—"} 次；完全沒查 ${rate(usage.noTool, usage.turns)}、有查帳戶或伺服器 ${rate(usage.accountTurns, usage.turns)}`,
          ...(topTools ? [`└ ${topTools}`] : []),
          ...orderLines,
          ...serviceLines,
          ...costLines,
          `測試模式評分：👍 ${metrics.feedbackGood}、👎 ${metrics.feedbackBad}（好評率 ${rate(metrics.feedbackGood, metrics.feedbackGood + metrics.feedbackBad)}）`,
          `學到 ${metrics.learned} 筆知識，撤銷 ${metrics.revoked} 筆；目前生效 ${this.store.activeKnowledge().length} 筆`
        ].join("\n") });
      }
      case "pending": return this.#knowledgeList(interaction, "pending_owner", null);
      case "knowledge": return this.#knowledgeList(interaction, "active", interaction.options.getString("source"));
      case "revoke": {
        const id = interaction.options.getString("id", true).trim().replace(/`/gu, "");
        const entry = this.store.decideKnowledge(id, ["active"], "revoked", interaction.user.id);
        if (entry) this.store.logEvent("knowledge_revoked", null, { knowledgeId: id });
        return reply({ body: entry ? `已撤銷：**${entry.title}**` : "找不到這筆生效中的知識。" });
      }
      case "teach": {
        if (!this.teach) return reply({ body: "目前沒有啟用學習。" });
        await interaction.deferReply({ flags: EPHEMERAL_V2 });
        const entry = await this.teach(interaction.options.getString("content", true).trim(), interaction.user.id).catch(() => null);
        await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ accent: ACCENT.learned,
          body: entry ? `已記住：**${entry.title}**（${entry.status === "active" ? "已生效" : "待擁有者批准"}）` : "沒有整理出可以記住的內容。" }) });
        return;
      }
      case "status": case "search": case "ask": case "orders": case "sweep": {
        if (!this.#admin) return reply({ body: "調試功能還沒接上。" });
        await interaction.deferReply({ flags: EPHEMERAL_V2 });
        const admin = this.#admin;
        const text = await (async () => {
          switch (sub) {
            case "status": return admin.status();
            case "search": return admin.searchKnowledge(interaction.options.getString("query", true));
            case "ask": return admin.askAi(interaction.options.getString("question", true));
            case "sweep": return admin.sweep(interaction.options.getString("target", true) as "close" | "reminders");
            default: {
              if (!admin.orders) return "訂單審核沒有啟用。";
              const action = interaction.options.getString("action", true) as "pending" | "review" | "sweep";
              const orderId = interaction.options.getString("order_id")?.trim() ?? null;
              if (action === "review" && !/^[1-9][0-9]{0,15}$/u.test(orderId ?? "")) return "試算審核需要填 WHMCS 訂單 ID（數字）。";
              return admin.orders(action, orderId);
            }
          }
        })().catch((error: unknown) => `⚠️ 執行失敗：${error instanceof Error ? error.message.slice(0, 300) : "未知錯誤"}`);
        const titles: Record<string, string> = { status: "🩺 **系統狀態**", search: "🔍 **知識庫搜尋結果**", ask: "💬 **AI 的回答**（沒有送給任何客戶）", orders: "🧾 **訂單審核**", sweep: "🧹 **立即巡查**" };
        await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ accent: ACCENT.info, header: titles[sub]!, body: clip(text) }), allowedMentions: noMentions });
        return;
      }
      case "diagnose": {
        const channelId = interaction.options.getChannel("channel")?.id ?? interaction.channelId;
        return reply({ accent: ACCENT.info, header: `🩺 **客服單診斷** <#${channelId}>`, body: clip(this.#diagnose(channelId)) });
      }
      case "force": {
        const ticket = this.store.getTicket(interaction.channelId);
        if (!ticket) return reply({ body: "請在 AI 管理的客服單頻道裡使用這個指令。" });
        const action = interaction.options.getString("action", true);
        await interaction.deferReply({ flags: EPHEMERAL_V2 });
        const staffId = interaction.user.id;
        const text = await (action === "retry" ? this.#agent.adminRetry(ticket.channelId, staffId)
          : action === "judge_close" ? this.#agent.adminJudgeClose(ticket.channelId, staffId)
          : action === "reset_permission" ? this.#agent.adminResetPermission(ticket.channelId, staffId)
          : this.#agent.adminCancelPending(ticket.channelId, staffId))
          .catch((error: unknown) => `⚠️ 執行失敗：${error instanceof Error ? error.message.slice(0, 300) : "未知錯誤"}`);
        this.log({ event: "admin_force", channelId: ticket.channelId, action, staffId });
        await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ accent: ACCENT.info, header: "🛠️ **強制動作**", body: clip(text) }), allowedMentions: noMentions });
        return;
      }
      case "relay": {
        const ticket = this.store.getTicket(interaction.channelId);
        if (!ticket) return reply({ body: "請在 AI 管理的客服單頻道裡使用這個指令。" });
        await interaction.deferReply({ flags: EPHEMERAL_V2 });
        const text = await this.#agent.adminRelay(ticket.channelId, interaction.user.id, interaction.options.getString("content", true))
          .catch((error: unknown) => `⚠️ 執行失敗：${error instanceof Error ? error.message.slice(0, 300) : "未知錯誤"}`);
        this.log({ event: "admin_relay", channelId: ticket.channelId, staffId: interaction.user.id });
        await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ accent: ACCENT.info, header: "📨 **請 AI 轉達**", body: clip(text) }), allowedMentions: noMentions });
        return;
      }
      case "return": {
        const ticket = this.store.getTicket(interaction.channelId);
        if (!ticket) return reply({ body: "請在客服單頻道使用這個指令。" });
        const returned = await this.#agent.returnToAi(ticket.channelId, interaction.user.id);
        return reply({ body: returned ? "🤖 已交還 AI，AI 會接手回覆。" : "這張客服單目前不是真人接手狀態。" });
      }
    }
  }

  /** 客服單診斷：AI 對這張單知道的一切（不含客戶個資以外的機密）。 */
  #diagnose(channelId: string): string {
    const ticket = this.store.getTicket(channelId);
    if (!ticket) return "這個頻道不是 AI 管理的客服單。";
    const at = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;
    const relays = this.store.openRelays(channelId);
    const actions = this.store.pendingActions(channelId);
    const events = this.store.eventsFor(channelId).slice(-12);
    const detail = (data: Record<string, unknown> | null): string => {
      if (!data) return "";
      if (Array.isArray(data.tools)) return `：${(data.tools as string[]).join("、") || "沒有查資料"}→ ${typeof data.decision === "string" ? data.decision : ""}`;
      if (typeof data.reason === "string") return `：${data.close === true ? "可結單" : data.close === false ? "先不結" : ""}${data.followUp === true ? "（欠回覆）" : ""} ${data.reason.slice(0, 80)}`;
      if (typeof data.kind === "string") return `：${actionLabel(data.kind)}`;
      return "";
    };
    return [
      `狀態：**${STATE_LABELS[ticket.state] ?? ticket.state}**（${ticket.mode === "live" ? "正式" : "測試"}模式）・授權：${permissionLabel(ticket.permissionMode)}`,
      `分類：${ticket.categoryLabel ?? "—"}・服務：${ticket.serviceLabel ?? ticket.serviceRef ?? "未選定"}`,
      `開單：${at(ticket.createdAt)}・最後更新：${at(ticket.updatedAt)}`,
      ticket.closeRequestedAt ? `結單請求：${at(ticket.closeRequestedAt)} 送出，已提醒 ${ticket.closeReminders} 次` : "",
      `### 等待中的提問（${relays.length}）`,
      ...(relays.length ? relays.map(relay => `- ${at(relay.createdAt)} 已提醒 ${relay.reminders} 次：${relay.question.replace(/\s+/gu, " ").slice(0, 120)}`) : ["- 沒有"]),
      `### 等待中的操作（${actions.length}）`,
      ...(actions.length ? actions.map(action => `- ${actionLabel(action.kind)}（${action.status}，${at(action.createdAt)}）`) : ["- 沒有"]),
      "### 最近的事件",
      ...(events.length ? events.map(event => `- ${at(event.at)} \`${event.type}\`${detail(event.data)}`) : ["- 沒有"])
    ].filter(Boolean).join("\n");
  }

  /** 知識清單：每筆一個區塊，旁邊是對應狀態的按鈕。 */
  async #knowledgeList(interaction: ChatInputCommandInteraction, status: "active" | "pending_owner", source: string | null): Promise<void> {
    const all = this.store.listKnowledge(status, 500).filter(entry => !source || entry.source === source);
    const shown = all.slice(0, 8);
    const container = cards({ accent: status === "pending_owner" ? ACCENT.pending : ACCENT.info,
      header: status === "pending_owner" ? `📋 **待批准知識**（共 ${all.length} 筆，顯示最新 ${shown.length} 筆）`
        : `📚 **最近生效的知識**${source ? `（${SOURCE_LABELS[source] ?? source}）` : ""}（顯示 ${shown.length} 筆）`,
      ...(shown.length ? {} : { body: status === "pending_owner" ? "沒有待批准的知識。" : "沒有符合的生效知識。" }),
      ...(status === "pending_owner" && all.length > shown.length ? { note: "數量多時，可在主機上執行 pnpm review:knowledge 開啟批次審核網頁。" } : {}) })[0]!;
    for (const entry of shown) {
      const text = `**${entry.title}**\n${entry.body.replace(/\s+/gu, " ").slice(0, 280)}\n-# ${SOURCE_LABELS[entry.source] ?? entry.source} · ${new Date(entry.createdAt).toISOString().slice(0, 10)} · ${entry.id}`;
      if (status === "active") {
        container.addSectionComponents(new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text))
          .setButtonAccessory(button(`ag:kn:revoke:${entry.id}`, "撤銷", ButtonStyle.Danger)));
      } else {
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(text)).addActionRowComponents(this.#knowledgeRow(entry));
      }
    }
    await interaction.reply({ components: [container], flags: EPHEMERAL_V2, allowedMentions: noMentions });
  }

  #admit(channel: TextChannel, opening: OpeningInfo, options: { greet?: { displayName?: string } } = {}): TicketRecord {
    const ticket = this.#agent.openTicket({ channelId: channel.id, guildId: channel.guildId, customerId: opening.customerId,
      categoryId: channel.parentId, categoryLabel: opening.categoryLabel, mode: this.modeFor(channel.parentId), serviceRef: opening.serviceRef,
        serviceLabel: opening.serviceLabel }, options);
    this.log({ event: "ticket_admitted", channelId: channel.id, mode: ticket.mode });
    return ticket;
  }

  /** 從頻道歷史找出開單者並匯入對話；用於啟動掃描與重啟後補登。 */
  async admitFromHistory(channel: TextChannel): Promise<TicketRecord | null> {
    if (this.store.getTicket(channel.id) || this.#pendingAdmissions.has(channel.id)) return this.store.getTicket(channel.id);
    this.#pendingAdmissions.add(channel.id);
    try {
      const fetched = await channel.messages.fetch({ limit: 100 });
      const messages = [...fetched.values()].sort((left, right) => left.createdTimestamp - right.createdTimestamp);
      if (messages.some(message => isClosedNotice(message, this.config.ticketBotId))) return null;
      let opening: OpeningInfo | null = await this.#findOpening(channel, messages);
      if (!opening) {
        // 沒有開單訊息時，以第一位可在頻道發言、不是客服的使用者為客戶。
        for (const message of messages) {
          if (message.author.bot || message.webhookId) continue;
          const allow = channel.permissionOverwrites.cache.get(message.author.id)?.allow;
          if (!allow?.has(PermissionFlagsBits.SendMessages) || await this.isStaff(message.author.id)) continue;
          opening = { customerId: message.author.id, categoryLabel: channel.parent?.name ?? null, serviceRef: null, serviceLabel: null };
          break;
        }
      }
      if (!opening) return null;
      const ticket = this.#admit(channel, opening);
      const staffCache = new Map<string, boolean>();
      for (const message of messages) {
        const text = messageText(message);
        const attached = imageUrls(message);
        if (message.webhookId || (!text.trim() && !attached.length)) continue;
        let role: "customer" | "staff" | "agent" | null = null;
        // 工具進度（只有 -# 小字）不是回覆內容，不放進逐字稿。
        if (message.author.id === this.client.user?.id) { if (isProgressMessage(text)) continue; role = "agent"; }
        else if (message.author.bot) continue;
        else if (message.author.id === ticket.customerId) role = "customer";
        else {
          if (!staffCache.has(message.author.id)) staffCache.set(message.author.id, await this.isStaff(message.author.id));
          if (staffCache.get(message.author.id)) role = "staff";
        }
        if (role) this.store.appendMessage({ id: message.id, channelId: channel.id, role, authorId: role === "agent" ? null : message.author.id,
          content: text.slice(0, 4_000) || "（傳了圖片）", createdAt: message.createdTimestamp, delivered: true,
          ...(role !== "agent" && attached.length ? { images: attached } : {}) });
        // 補登時的圖片網址是剛取得的，趁還沒過期寫成文字說明。
        if (role && role !== "agent" && attached.length) void this.#agent.noteImages(channel.id, message.id);
      }
      // 歷史中真人客服已經回覆過：維持真人接手，避免 AI 插話。
      if (messages.some(message => staffCache.get(message.author.id))) this.store.updateTicket(channel.id, { state: "HUMAN" });
      return this.store.getTicket(channel.id);
    } finally {
      this.#pendingAdmissions.delete(channel.id);
    }
  }

  /** 找開單訊息：先看已取得的訊息，再看頻道最早的訊息（長的客服單開單訊息不在最近 100 則裡）。 */
  async #findOpening(channel: TextChannel, recent: readonly Message[]): Promise<OpeningInfo | null> {
    const parse = (message: Message) => parseOpening(message, this.config.ticketBotId, this.config.whmcsServicePage);
    for (const message of recent) {
      const opening = parse(message);
      if (opening) return opening;
    }
    const oldest = await channel.messages.fetch({ after: "0", limit: 20 }).catch(() => null);
    for (const message of [...oldest?.values() ?? []].sort((left, right) => left.createdTimestamp - right.createdTimestamp)) {
      const opening = parse(message);
      if (opening) return opening;
    }
    return null;
  }

  /** 補上客服單缺少的分類、服務名稱與服務（早期補登的客服單沒有這些欄位，或當時沒找到開單訊息）。 */
  async #backfillOpening(channel: TextChannel, ticket: TicketRecord): Promise<void> {
    if (ticket.categoryLabel && ticket.serviceLabel && ticket.serviceRef) return;
    const opening = await this.#findOpening(channel, []);
    if (opening && opening.customerId !== ticket.customerId) return;
    const categoryLabel = ticket.categoryLabel ?? opening?.categoryLabel ?? channel.parent?.name ?? null;
    const serviceLabel = ticket.serviceLabel ?? opening?.serviceLabel ?? null;
    const serviceRef = ticket.serviceRef ?? opening?.serviceRef ?? null;
    if (categoryLabel !== ticket.categoryLabel || serviceLabel !== ticket.serviceLabel || serviceRef !== ticket.serviceRef) {
      this.store.updateTicket(ticket.channelId, { categoryLabel, serviceLabel, serviceRef });
    }
  }

  /** 啟動時掃描客服分類：補登客服單，並恢復重啟前未回應的訊息。 */
  async scan(): Promise<void> {
    const channels = await this.#guild().channels.fetch();
    const open = new Set<string>();
    for (const channel of channels.values()) {
      if (!this.#isTicketChannel(channel)) continue;
      open.add(channel.id);
      const ticket = this.store.getTicket(channel.id) ?? await this.admitFromHistory(channel).catch(() => null);
      if (!ticket) continue;
      if (ticket.state !== "CLOSED") await this.#backfillOpening(channel, ticket).catch(error => this.#fail("backfill_opening", error));
      // 模式在開單時記下；設定改了（例如測試模式改成正式模式）後，開著的客服單跟著新設定（分類以頻道目前所在的為準）。
      const mode = this.modeFor(channel.parentId);
      if (ticket.mode !== mode && ticket.state !== "CLOSED") {
        // 測試模式下的授權選擇與操作可能是客服代按的，不能當成客戶在正式模式的同意：清除授權、讓等待中的操作失效。
        this.store.updateTicket(channel.id, mode === "live" ? { mode, permissionMode: null } : { mode });
        if (mode === "live") this.store.expireActions(channel.id);
      }
      this.#agent.resume(channel.id);
    }
    for (const ticket of this.store.listTickets(["AI_ACTIVE", "WAITING_STAFF", "WAITING_APPROVAL", "HUMAN"])) {
      if (!open.has(ticket.channelId)) await this.#agent.closeTicket(ticket.channelId);
    }
    // 還在等回答、但詢問真人頻道裡沒有對應訊息的提問（例如分頻道之前發到舊頻道的）：重新貼出，避免客服單卡住。
    const posted = new Set(this.store.staffNotices().filter(notice => notice.kind === "relay").map(notice => notice.refId));
    for (const relay of this.store.allOpenRelays()) {
      const ticket = this.store.getTicket(relay.channelId);
      if (!ticket || ticket.state === "CLOSED" || posted.has(relay.id)) continue;
      const messageId = await this.staffChannel().askStaff(ticket, relay).catch(error => { this.#fail("repost_question", error); return undefined; });
      if (messageId) this.store.setRelayMessage(relay.id, messageId);
    }
  }

  // ── 按鈕與彈窗 ────────────────────────────────────────────

  async onInteraction(interaction: Interaction): Promise<void> {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === AI_COMMAND.name) await this.#slashCommand(interaction);
      return;
    }
    if (!interaction.isButton() && !interaction.isModalSubmit()) return;
    if (!interaction.customId.startsWith("ag:") || !interaction.inGuild() || interaction.user.bot) return;
    const [, kind, arg1, arg2] = interaction.customId.split(":");
    if (interaction.isButton()) {
      switch (kind) {
        case "fb": return this.#feedbackButton(interaction, arg1 === "good");
        case "act": return this.#actionButton(interaction, arg1 === "yes", arg2 ?? "");
        case "perm": return this.#permissionButton(interaction, arg1 ?? "", arg2 ?? "");
        case "ans": return this.#answerButton(interaction, arg1 ?? "");
        case "take": return this.#takeOverButton(interaction, arg1 ?? "");
        case "fix": return this.#fixButton(interaction, arg1 ?? "", arg2 ?? "");
        case "ret": return this.#returnButton(interaction, arg1 ?? "");
        case "kn": return this.#knowledgeButton(interaction, arg1 ?? "", arg2 ?? "");
        case "ord": return this.#orderButton(interaction, arg1 ?? "", arg2 ?? "");
        case "sq": return this.#suggestionButton(interaction);
      }
      return;
    }
    if (kind === "fbm") return this.#feedbackModal(interaction, arg1 ?? "");
    if (kind === "ansm") return this.#answerModal(interaction, arg1 ?? "");
    if (kind === "fixm") return this.#fixModal(interaction, arg1 ?? "", arg2 ?? "");
  }

  /** 收掉這張單目前掛著的建議追問按鈕（客戶自己打字或 AI 又回覆時，建議就過時了）。 */
  async #clearSuggestions(channelId: string): Promise<void> {
    const messageId = this.#suggestionMessages.get(channelId);
    if (!messageId) return;
    this.#suggestionMessages.delete(channelId);
    const channel = await this.#textChannel(channelId).catch(() => null);
    await channel?.messages.edit(messageId, { components: [] }).catch(() => undefined);
  }

  /** 客戶按了建議追問：把問題貼到客服單（就像客戶自己問的），交給 AI 照一般流程回答。 */
  async #suggestionButton(interaction: ButtonInteraction): Promise<void> {
    const ticket = this.store.getTicket(interaction.channelId);
    if (!ticket || ticket.state === "CLOSED") return this.#ephemeral(interaction, "這張客服單已經關閉。");
    if (interaction.user.id !== ticket.customerId) return this.#ephemeral(interaction, "這些建議問題只有開這張客服單的客戶可以使用，有問題可以直接在這裡留言。");
    const component = interaction.component;
    const question = ("label" in component && typeof component.label === "string" ? component.label : "").trim();
    // 只有 AI 最新一則回覆上的建議有效；之後已經有新訊息（例如重新啟動後沒收掉的舊按鈕）就視為過期。
    const latest = this.store.transcript(ticket.channelId, 5).filter(message => message.role !== "system").at(-1);
    if (!question || latest?.id !== interaction.message.id) {
      await interaction.update({ components: [] }).catch(() => undefined);
      return this.#ephemeral(interaction, "這組建議已經過期了，有其他問題請直接在這裡打字告訴我。");
    }
    this.#suggestionMessages.delete(ticket.channelId);
    await interaction.update({ components: [] }).catch(() => undefined);
    const channel = await this.#textChannel(ticket.channelId);
    const posted = await channel.send({ content: `💬 <@${ticket.customerId}>：${question}`, allowedMentions: noMentions });
    this.store.logEvent("suggestion_used", ticket.channelId, { messageId: interaction.message.id });
    this.#agent.customerMessage({ channelId: ticket.channelId, messageId: posted.id, authorId: ticket.customerId, content: question, createdAt: posted.createdTimestamp });
  }

  async #ephemeral(interaction: ButtonInteraction | ModalSubmitInteraction, content: string): Promise<void> {
    const payload = { components: cards({ body: content }), flags: EPHEMERAL_V2, allowedMentions: noMentions };
    await (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => undefined);
  }

  async #requireStaff(interaction: ButtonInteraction | ModalSubmitInteraction): Promise<boolean> {
    if (await this.isStaff(interaction.user.id)) return true;
    await this.#ephemeral(interaction, "這個動作只限客服人員。");
    return false;
  }

  /** 停用訊息上的所有按鈕並加上處理結果。 */
  async #disable(interaction: ButtonInteraction, note: string): Promise<void> {
    const components = settle(interaction.message.components, { note });
    await (interaction.deferred || interaction.replied ? interaction.editReply({ components }) : interaction.update({ components })).catch(() => undefined);
  }

  async #feedbackButton(interaction: ButtonInteraction, good: boolean): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const channelId = interaction.channel?.isThread() ? interaction.channel.parentId : null;
    if (!channelId) return this.#ephemeral(interaction, "找不到對應的客服單。");
    if (good) {
      const ok = this.#agent.feedback({ channelId, messageId: interaction.message.id, rating: "good", reason: null, correction: null, staffId: interaction.user.id });
      if (!ok) return this.#ephemeral(interaction, "這則已經評過了。");
      return this.#disable(interaction, `👍 ${interaction.user.username} 評為好`);
    }
    const modal = new ModalBuilder().setCustomId(`ag:fbm:${interaction.message.id}`).setTitle("這則回覆哪裡不好？").addLabelComponents(
      new LabelBuilder().setLabel("原因（選填）").setTextInputComponent(new TextInputBuilder().setCustomId("reason")
        .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(300)),
      new LabelBuilder().setLabel("正確的回覆（選填，AI 會學習）").setTextInputComponent(new TextInputBuilder().setCustomId("correction")
        .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(3_000)));
    await interaction.showModal(modal);
  }

  async #feedbackModal(interaction: ModalSubmitInteraction, messageId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const channelId = interaction.channel?.isThread() ? interaction.channel.parentId : null;
    if (!channelId) return this.#ephemeral(interaction, "找不到對應的客服單。");
    const reason = interaction.fields.getTextInputValue("reason").trim() || null;
    const correction = interaction.fields.getTextInputValue("correction").trim() || null;
    const ok = this.#agent.feedback({ channelId, messageId, rating: "bad", reason, correction, staffId: interaction.user.id });
    if (!ok) return this.#ephemeral(interaction, "這則已經評過了。");
    await this.#ephemeral(interaction, correction ? "已記錄，AI 會從你的正確回覆學習。" : "已記錄。");
    if (interaction.channel?.isThread()) {
      const message = await interaction.channel.messages.fetch(messageId).catch(() => null);
      if (message) await message.edit({ components: settle(message.components, { note: `👎 ${interaction.user.username}${reason ? `：${reason}` : ""}` }) }).catch(() => undefined);
    }
  }

  async #orderButton(interaction: ButtonInteraction, what: string, orderId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    if (!this.#orderActions) return this.#ephemeral(interaction, "訂單審核目前沒有啟用。");
    await interaction.deferUpdate().catch(() => undefined);
    try {
      if (what === "acc") {
        // 成功時審核卡會被刪掉，所以只回覆按的人。
        await this.#ephemeral(interaction, await this.#orderActions.accept(orderId, interaction.user.id));
      } else if (what === "mail") {
        await this.#ephemeral(interaction, await this.#orderActions.sendProfileEmail(orderId, interaction.user.id));
      }
    } catch (error) {
      await this.#ephemeral(interaction, `處理失敗：${error instanceof Error ? error.message.slice(0, 300) : "未知錯誤"}`);
    }
  }

  async #actionButton(interaction: ButtonInteraction, approve: boolean, actionId: string): Promise<void> {
    const action = this.store.getAction(actionId);
    const ticket = action ? this.store.getTicket(action.channelId) : null;
    if (!action || !ticket) return this.#ephemeral(interaction, "找不到這個操作。");
    const actor = interaction.user.id === ticket.customerId ? { kind: "customer" as const, id: interaction.user.id }
      : await this.isStaff(interaction.user.id) ? { kind: "staff" as const, id: interaction.user.id } : null;
    if (!actor) return this.#ephemeral(interaction, "只有客服單的客戶或客服人員可以操作。");
    await interaction.deferUpdate().catch(() => undefined);
    const result = await this.#agent.actionDecision(actionId, approve, actor);
    if (!result.ok) return this.#ephemeral(interaction, result.message);
    await this.#disable(interaction, `${approve ? "✅ 已確認" : "❌ 已取消"}（${interaction.user.username}）`);
  }

  async #permissionButton(interaction: ButtonInteraction, mode: string, channelId: string): Promise<void> {
    const ticket = this.store.getTicket(channelId);
    if (!ticket || !(PERMISSION_MODES as readonly string[]).includes(mode)) return this.#ephemeral(interaction, "找不到這張客服單。");
    const actor = interaction.user.id === ticket.customerId ? { kind: "customer" as const, id: interaction.user.id }
      : await this.isStaff(interaction.user.id) ? { kind: "staff" as const, id: interaction.user.id } : null;
    if (!actor) return this.#ephemeral(interaction, "只有客服單的客戶可以選擇。");
    await interaction.deferUpdate().catch(() => undefined);
    const result = await this.#agent.setPermission(channelId, mode as PermissionMode, actor);
    if (!result.ok) return this.#ephemeral(interaction, result.message);
    await this.#disable(interaction, `已選擇：${permissionLabel(mode as PermissionMode)}（${interaction.user.username}）`);
  }

  async #answerButton(interaction: ButtonInteraction, relayId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const relay = this.store.getRelay(relayId);
    if (!relay || relay.status !== "open") return this.#ephemeral(interaction, "這個問題已經回答過或已取消。");
    const modal = new ModalBuilder().setCustomId(`ag:ansm:${relayId}`).setTitle("回答 AI 的問題").addLabelComponents(
      new LabelBuilder().setLabel(relay.question.replace(/\s+/gu, " ").slice(0, 45)).setDescription("AI 會理解你的回答，整理後回覆客戶")
        .setTextInputComponent(new TextInputBuilder().setCustomId("answer").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(3_000)),
      scopeLabel());
    await interaction.showModal(modal);
  }

  async #takeOverButton(interaction: ButtonInteraction, channelId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    await interaction.deferUpdate().catch(() => undefined);
    const taken = await this.#agent.takeOver(channelId, interaction.user.id);
    if (!taken) return this.#ephemeral(interaction, "這張客服單已經由真人接手或已關閉。");
    await this.#disable(interaction, `🙋 ${interaction.user.username} 已直接接手`);
    await this.#ephemeral(interaction, `已接手，AI 會停止回覆。請到 <#${channelId}> 和客戶對話，處理完用 /ai 交還給ai。`);
  }

  async #fixButton(interaction: ButtonInteraction, channelId: string, messageId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const original = this.store.transcript(channelId, 200).find(message => message.id === messageId);
    if (!original) return this.#ephemeral(interaction, "找不到這則回覆。");
    const modal = new ModalBuilder().setCustomId(`ag:fixm:${channelId}:${messageId}`).setTitle("修正 AI 的回覆").addLabelComponents(
      new LabelBuilder().setLabel("正確內容").setDescription("寫出哪裡錯、正確的說法；AI 會向客戶更正")
        .setTextInputComponent(new TextInputBuilder().setCustomId("correction").setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(2_000)),
      scopeLabel());
    await interaction.showModal(modal);
  }

  async #fixModal(interaction: ModalSubmitInteraction, channelId: string, messageId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const correction = interaction.fields.getTextInputValue("correction").trim();
    const learn = readScope(interaction) === "general";
    await interaction.deferReply({ flags: EPHEMERAL_V2 }).catch(() => undefined);
    const ok = await this.#agent.correctReply({ channelId, messageId, correction, staffId: interaction.user.id, learn });
    await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ body: ok ? "已交給 AI 向客戶更正。" : "找不到這則回覆或客服單已關閉。" }) }).catch(() => undefined);
    if (ok && interaction.message) {
      await interaction.message.edit({ components: settle(interaction.message.components, { note: `✏️ ${interaction.user.username} 已修正：${correction.replace(/\n/gu, " ").slice(0, 250)}` }) })
        .catch(() => undefined);
    }
  }

  async #answerModal(interaction: ModalSubmitInteraction, relayId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    const answer = interaction.fields.getTextInputValue("answer").trim();
    const scope = readScope(interaction);
    await interaction.deferReply({ flags: EPHEMERAL_V2 }).catch(() => undefined);
    let relay: RelayRecord | null;
    if (this.store.getRelay(relayId)?.channelId.startsWith("public:")) {
      relay = this.store.answerRelay(relayId, answer, interaction.user.id, scope);
      if (relay) await this.#publicRelay?.(relay, answer).catch(error => this.#fail("public_relay", error));
    } else {
      relay = await this.#agent.relayAnswered(relayId, answer, interaction.user.id, scope);
    }
    await interaction.editReply({ flags: MessageFlags.IsComponentsV2, components: cards({ body: relay ? "已交給 AI 回覆客戶。" : "這個問題已經回答過或已取消。" }) }).catch(() => undefined);
    if (relay && interaction.message) {
      await interaction.message.edit({ components: settle(interaction.message.components, { note: `✅ ${interaction.user.username} 已回答：${answer.replace(/\n/gu, " ").slice(0, 250)}` }) })
        .catch(() => undefined);
    }
  }

  async #returnButton(interaction: ButtonInteraction, channelId: string): Promise<void> {
    if (!await this.#requireStaff(interaction)) return;
    await interaction.deferUpdate().catch(() => undefined);
    const returned = await this.#agent.returnToAi(channelId, interaction.user.id);
    if (!returned) return this.#ephemeral(interaction, "這張客服單目前不是真人接手狀態。");
    await this.#disable(interaction, `🤖 ${interaction.user.username} 已交還 AI`);
  }

  async #knowledgeButton(interaction: ButtonInteraction, verb: string, id: string): Promise<void> {
    // 敏感知識（價格、退款、政策）的恢復等同重新批准，同樣只限擁有者。
    const ownerOnly = verb === "approve" || verb === "reject" || (verb === "restore" && this.store.getKnowledge(id)?.sensitive === true);
    if (ownerOnly ? interaction.user.id !== this.config.ownerUserId : !await this.isStaff(interaction.user.id)) {
      return this.#ephemeral(interaction, ownerOnly ? "只有擁有者可以批准、拒絕或恢復涉及價格、退款、政策的知識。" : "這個動作只限客服人員。");
    }
    const transitions: Readonly<Record<string, [KnowledgeEntry["status"][], KnowledgeEntry["status"], string]>> = {
      revoke: [["active"], "revoked", "已撤銷"], restore: [["revoked"], "active", "已恢復"],
      approve: [["pending_owner"], "active", "已批准並生效"], reject: [["pending_owner"], "rejected", "已拒絕"]
    };
    const transition = transitions[verb];
    if (!transition) return;
    // 批准與拒絕走審核流程：新版本批准時會一併下架舊版。
    const entry = verb === "approve" || verb === "reject"
      ? this.store.reviewKnowledge(id, verb, interaction.user.id)
      : this.store.decideKnowledge(id, transition[0], transition[1], interaction.user.id);
    if (!entry) return this.#ephemeral(interaction, "這筆知識的狀態已經改變。");
    if (transition[1] === "revoked") this.store.logEvent("knowledge_revoked", null, { knowledgeId: id });
    // 只改這筆知識的按鈕（清單訊息裡其他條目不動），換成新狀態對應的按鈕。
    const replacement = this.#knowledgeRow(entry).components.map(item => item.toJSON() as unknown as ComponentJson);
    const mine = (custom: string | undefined) => !!custom && custom.startsWith("ag:kn:") && custom.endsWith(`:${id}`);
    let placed = false;
    const components = settle(interaction.message.components, { replace: item => {
      if (!mine(item.custom_id)) return item;
      if (placed) return null;
      placed = true;
      return replacement[0] ?? null;
    } });
    await interaction.update({ components }).catch(() => undefined);
    await this.#ephemeral(interaction, `${transition[2]}：**${entry.title}**`);
  }
}

export type { ActionRecord };
