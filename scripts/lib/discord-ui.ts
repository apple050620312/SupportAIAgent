/**
 * Discord 介面：Components V2 卡片與 /ai 斜線指令定義。
 * V2 訊息不能使用 content 或 embeds，所有文字都放在 Text Display；一則訊息的文字總長上限 4000。
 */
import {
  ActionRowBuilder, ButtonBuilder, ComponentType, ContainerBuilder, InteractionContextType, MessageFlags, SlashCommandBuilder,
  TextDisplayBuilder, type ButtonStyle
} from "discord.js";

export const V2 = MessageFlags.IsComponentsV2;
export const EPHEMERAL_V2 = MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral;
/** 單則訊息可用的文字量（保留空間給標題與註記）。 */
export const MESSAGE_TEXT_LIMIT = 3_600;

export const ACCENT = {
  preview: 0x5865f2, ask: 0xfee75c, handoff: 0xed4245, approval: 0xe67e22, learned: 0x57f287, pending: 0xfee75c, info: 0x99aab5
} as const;

export function button(id: string, label: string, style: ButtonStyle, disabled = false): ButtonBuilder {
  return new ButtonBuilder().setCustomId(id).setLabel(label.slice(0, 80)).setStyle(style).setDisabled(disabled);
}

export function row(...buttons: ButtonBuilder[]): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);
}

export function quote(text: string): string { return text.split("\n").map(line => `> ${line}`).join("\n"); }

/** 依長度上限切段，盡量在換行處切，不切斷代理對（surrogate pair）。 */
export function chunkText(text: string, limit = MESSAGE_TEXT_LIMIT): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let end = remaining.lastIndexOf("\n", limit);
    if (end < limit / 2) end = limit;
    if (/[\uD800-\uDBFF]/u.test(remaining[end - 1] ?? "")) end--;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end).replace(/^\n/u, "");
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export interface CardSpec {
  readonly accent?: number;
  /** 第一則的標題列（可含提及）。 */
  readonly header?: string;
  readonly body?: string;
  /** 最後一則底部的小字註記。 */
  readonly note?: string;
  /** 放在最後一則的按鈕列。 */
  readonly rows?: readonly ActionRowBuilder<ButtonBuilder>[];
}

/** 組成一或多張卡片（容器）；內文太長時分成多則訊息，按鈕只放在最後一則。 */
export function cards(spec: CardSpec): ContainerBuilder[] {
  const note = spec.note ? `-# ${spec.note.replace(/\n/gu, " ").slice(0, 900)}` : "";
  const room = MESSAGE_TEXT_LIMIT - (spec.header?.length ?? 0) - note.length;
  const parts = spec.body ? chunkText(spec.body, Math.max(1_000, room)) : [""];
  return parts.map((part, index) => {
    const container = new ContainerBuilder();
    if (spec.accent !== undefined) container.setAccentColor(spec.accent);
    const texts = [index === 0 ? spec.header : undefined, part, index === parts.length - 1 ? note : undefined]
      .filter((value): value is string => !!value);
    container.addTextDisplayComponents(...texts.map(text => new TextDisplayBuilder().setContent(text)));
    if (index === parts.length - 1 && spec.rows?.length) container.addActionRowComponents(...spec.rows);
    return container;
  });
}

/** 不加外框的純文字（給客戶看的回覆，看起來像一般聊天訊息）。 */
/** 一般訊息內文的上限（2000 字）。給客戶的回覆用一般訊息，Discord 才會顯示連結預覽（Components V2 訊息不會產生預覽）。 */
export const CONTENT_LIMIT = 1_990;
export function contentChunks(text: string): string[] { return chunkText(text, CONTENT_LIMIT); }

export function plainTexts(text: string): TextDisplayBuilder[][] {
  return chunkText(text).map(chunk => [new TextDisplayBuilder().setContent(chunk)]);
}

// ── 既有訊息的改寫 ─────────────────────────────────────────

/** Discord API 的元件 JSON（只用到共通欄位）。 */
export interface ComponentJson {
  type: ComponentType;
  custom_id?: string;
  disabled?: boolean;
  content?: string;
  components?: ComponentJson[];
  accessory?: ComponentJson;
  [key: string]: unknown;
}

type Encodable = { toJSON(): unknown };

/**
 * 改寫訊息上的按鈕：replace 回傳新按鈕、null 移除，未提供時一律停用。
 * note 會加在第一個容器（沒有容器時加在最後）。按鈕全被移除的按鈕列會一併移除。
 */
export function settle(components: readonly Encodable[], options: { note?: string; replace?: (button: ComponentJson) => ComponentJson | null } = {}): ComponentJson[] {
  const swap = (button: ComponentJson): ComponentJson | null => options.replace ? options.replace(button) : { ...button, disabled: true };
  const walk = (node: ComponentJson): ComponentJson | null => {
    if (node.type === ComponentType.Button) return swap(node);
    const next: ComponentJson = { ...node };
    if (node.accessory?.type === ComponentType.Button) {
      const accessory = swap(node.accessory);
      // 區塊一定要有附件；按鈕被移除時改為停用。
      next.accessory = accessory ?? { ...node.accessory, disabled: true };
    }
    if (node.components) {
      next.components = node.components.map(walk).filter((child): child is ComponentJson => child !== null);
      if (node.type === ComponentType.ActionRow && !next.components.length) return null;
    }
    return next;
  };
  const result = components.map(component => walk(component.toJSON() as ComponentJson)).filter((item): item is ComponentJson => item !== null);
  if (options.note) {
    const text: ComponentJson = { type: ComponentType.TextDisplay, content: `-# ${options.note.replace(/\n/gu, " ").slice(0, 300)}` };
    const container = result.find(item => item.type === ComponentType.Container);
    if (container) container.components = [...container.components ?? [], text];
    else result.push(text);
  }
  return result;
}

/** 取出訊息中所有文字（V2 訊息的 content 是空的，文字在 Text Display 裡）。 */
export function messageText(message: { content: string; components: readonly Encodable[] }): string {
  if (message.content.trim()) return message.content;
  const texts: string[] = [];
  const walk = (node: ComponentJson) => {
    if (node.type === ComponentType.TextDisplay && typeof node.content === "string") texts.push(node.content);
    node.components?.forEach(walk);
  };
  for (const component of message.components) walk(component.toJSON() as ComponentJson);
  return texts.join("\n");
}

// ── /ai 斜線指令 ───────────────────────────────────────────

export const KNOWLEDGE_SOURCES: Readonly<Record<string, string>> = {
  history: "歷史客服單", staff_answer: "真人回答", staff_correction: "客服修正", resolved_ticket: "結案客服單", owner: "擁有者"
};

/** 子指令與選項：基本名稱用英文（程式判斷用），繁中用戶端顯示清楚的中文名稱；說明一律繁中。 */
export const AI_COMMAND = new SlashCommandBuilder()
  .setName("ai").setDescription("AI 客服工具")
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(sub => sub.setName("stats").setNameLocalizations({ "zh-TW": "客服指標" })
    .setDescription("AI 客服指標（獨立結案率、評分、學習）")
    .addIntegerOption(option => option.setName("days").setNameLocalizations({ "zh-TW": "統計天數" })
      .setDescription("統計最近幾天（預設 7）").setMinValue(1).setMaxValue(90)))
  .addSubcommand(sub => sub.setName("pending").setNameLocalizations({ "zh-TW": "待批准知識" })
    .setDescription("列出待擁有者批准的知識"))
  .addSubcommand(sub => sub.setName("knowledge").setNameLocalizations({ "zh-TW": "查看知識" })
    .setDescription("列出最近生效的知識，可撤銷")
    .addStringOption(option => option.setName("source").setNameLocalizations({ "zh-TW": "知識來源" })
      .setDescription("依知識來源篩選")
      .addChoices(...Object.entries(KNOWLEDGE_SOURCES).map(([value, name]) => ({ name, value })))))
  .addSubcommand(sub => sub.setName("revoke").setNameLocalizations({ "zh-TW": "撤銷知識" })
    .setDescription("撤銷一筆生效中的知識")
    .addStringOption(option => option.setName("id").setNameLocalizations({ "zh-TW": "知識編號" }).setDescription("要撤銷的知識 ID").setRequired(true)))
  .addSubcommand(sub => sub.setName("teach").setNameLocalizations({ "zh-TW": "教ai新規則" })
    .setDescription("教 AI 記住一條規定或做法")
    .addStringOption(option => option.setName("content").setNameLocalizations({ "zh-TW": "要記住的內容" })
      .setDescription("要 AI 記住的內容").setRequired(true).setMaxLength(2_000)))
  .addSubcommand(sub => sub.setName("relay").setNameLocalizations({ "zh-TW": "請ai轉達" })
    .setDescription("在客服單裡使用：輸入你要說的話，AI 看過對話後整理成完整回覆發給客戶")
    .addStringOption(option => option.setName("content").setNameLocalizations({ "zh-TW": "要轉達的內容" })
      .setDescription("要告訴客戶的事，可以只寫重點").setRequired(true).setMaxLength(2_000)))
  .addSubcommand(sub => sub.setName("return").setNameLocalizations({ "zh-TW": "交還給ai" })
    .setDescription("真人接手後，把這張客服單交還給 AI"))
  // ── 管理員調試（2026-12-16 擁有者要求；結果只有自己看得到） ──
  .addSubcommand(sub => sub.setName("status").setNameLocalizations({ "zh-TW": "系統狀態" })
    .setDescription("代理版本、運作時間、模式、模型、客服單與提問數量、最近一小時的工具失敗"))
  .addSubcommand(sub => sub.setName("diagnose").setNameLocalizations({ "zh-TW": "客服單診斷" })
    .setDescription("在客服單裡使用：AI 對這張單的狀態、授權、等待中的提問與操作、最近的事件")
    .addChannelOption(option => option.setName("channel").setNameLocalizations({ "zh-TW": "客服單頻道" })
      .setDescription("要診斷的客服單（預設是目前的頻道）")))
  .addSubcommand(sub => sub.setName("force").setNameLocalizations({ "zh-TW": "強制動作" })
    .setDescription("在客服單裡使用：請 AI 重新回覆、立即結單判斷、重設授權或取消卡住的等待")
    .addStringOption(option => option.setName("action").setNameLocalizations({ "zh-TW": "動作" }).setDescription("要執行的動作").setRequired(true)
      .addChoices({ name: "重新回覆", value: "retry" }, { name: "立即結單判斷", value: "judge_close" },
        { name: "重設授權方式", value: "reset_permission" }, { name: "取消等待中的提問與操作", value: "cancel_pending" })))
  .addSubcommand(sub => sub.setName("orders").setNameLocalizations({ "zh-TW": "訂單審核" })
    .setDescription("列出待審訂單、重審一張訂單（唯讀試算）或立即巡查訂單")
    .addStringOption(option => option.setName("action").setNameLocalizations({ "zh-TW": "動作" }).setDescription("要執行的動作").setRequired(true)
      .addChoices({ name: "列出待審訂單", value: "pending" }, { name: "試算審核一張訂單（不接受、不寄信）", value: "review" }, { name: "立即巡查訂單", value: "sweep" }))
    .addStringOption(option => option.setName("order_id").setNameLocalizations({ "zh-TW": "訂單編號" }).setDescription("試算審核時填 WHMCS 訂單 ID").setMaxLength(16)))
  .addSubcommand(sub => sub.setName("sweep").setNameLocalizations({ "zh-TW": "立即巡查" })
    .setDescription("不等排程，立刻跑一次巡查")
    .addStringOption(option => option.setName("target").setNameLocalizations({ "zh-TW": "巡查項目" }).setDescription("要巡查的項目").setRequired(true)
      .addChoices({ name: "結單巡查", value: "close" }, { name: "提問提醒與真人閒置", value: "reminders" })))
  .addSubcommand(sub => sub.setName("search").setNameLocalizations({ "zh-TW": "搜尋知識庫" })
    .setDescription("用和 AI 相同的檢索（含向量）搜尋知識庫，看 AI 會拿到哪些資料")
    .addStringOption(option => option.setName("query").setNameLocalizations({ "zh-TW": "關鍵字" }).setDescription("要搜尋的內容").setRequired(true).setMaxLength(300)))
  .addSubcommand(sub => sub.setName("ask").setNameLocalizations({ "zh-TW": "詢問ai" })
    .setDescription("直接問 AI 一個問題，看它會怎麼回答（不碰任何客戶帳戶，不會送給客戶）")
    .addStringOption(option => option.setName("question").setNameLocalizations({ "zh-TW": "問題" }).setDescription("要問 AI 的問題").setRequired(true).setMaxLength(1_000)));
