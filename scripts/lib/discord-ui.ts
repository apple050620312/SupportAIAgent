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

export const AI_COMMAND = new SlashCommandBuilder()
  .setName("ai").setDescription("AI customer support").setDescriptionLocalizations({ "zh-TW": "AI 客服" })
  .setContexts(InteractionContextType.Guild)
  .addSubcommand(sub => sub.setName("stats").setNameLocalizations({ "zh-TW": "狀態" })
    .setDescription("AI support metrics").setDescriptionLocalizations({ "zh-TW": "AI 客服指標（獨立結案率、評分、學習）" })
    .addIntegerOption(option => option.setName("days").setNameLocalizations({ "zh-TW": "天數" })
      .setDescription("Days to include").setDescriptionLocalizations({ "zh-TW": "統計最近幾天（預設 7）" }).setMinValue(1).setMaxValue(90)))
  .addSubcommand(sub => sub.setName("pending").setNameLocalizations({ "zh-TW": "待批准" })
    .setDescription("Knowledge awaiting owner approval").setDescriptionLocalizations({ "zh-TW": "列出待擁有者批准的知識" }))
  .addSubcommand(sub => sub.setName("knowledge").setNameLocalizations({ "zh-TW": "知識" })
    .setDescription("Recently active knowledge").setDescriptionLocalizations({ "zh-TW": "列出最近生效的知識，可撤銷" })
    .addStringOption(option => option.setName("source").setNameLocalizations({ "zh-TW": "來源" })
      .setDescription("Filter by source").setDescriptionLocalizations({ "zh-TW": "依來源篩選" })
      .addChoices(...Object.entries(KNOWLEDGE_SOURCES).map(([value, name]) => ({ name, value })))))
  .addSubcommand(sub => sub.setName("revoke").setNameLocalizations({ "zh-TW": "撤銷" })
    .setDescription("Revoke a knowledge entry").setDescriptionLocalizations({ "zh-TW": "撤銷一筆生效中的知識" })
    .addStringOption(option => option.setName("id").setDescription("Knowledge ID").setDescriptionLocalizations({ "zh-TW": "知識 ID" }).setRequired(true)))
  .addSubcommand(sub => sub.setName("teach").setNameLocalizations({ "zh-TW": "教" })
    .setDescription("Teach the AI a rule").setDescriptionLocalizations({ "zh-TW": "教 AI 記住一條規定或做法" })
    .addStringOption(option => option.setName("content").setNameLocalizations({ "zh-TW": "內容" })
      .setDescription("What the AI should remember").setDescriptionLocalizations({ "zh-TW": "要 AI 記住的內容" }).setRequired(true).setMaxLength(2_000)))
  .addSubcommand(sub => sub.setName("return").setNameLocalizations({ "zh-TW": "交還" })
    .setDescription("Hand this ticket back to the AI").setDescriptionLocalizations({ "zh-TW": "把這張客服單交還給 AI" }));
