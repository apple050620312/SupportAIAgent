import {
  ButtonStyle, ComponentType, MessageFlags, TextInputStyle,
  type APIActionRowComponent, type APIButtonComponent, type APIModalInteractionResponseCallbackData,
  type ButtonInteraction, type Interaction, type ModalSubmitInteraction
} from "discord.js";
import type { ShadowVerdict } from "@support-ai-agent/ticket-bridge";
import { createShadowVerdictRecorder, hasDraftVerdict } from "./shadow-verdict-log.js";

/** 草稿審閱按鈕（接受／修改／拒絕）；自訂 ID 帶草稿 ID，與 kb: 按鈕不衝突。 */
export function draftAcceptCustomId(id: string): string { return `draft:accept:${id}`; }
export function draftEditCustomId(id: string): string { return `draft:edit:${id}`; }
export function draftRejectCustomId(id: string): string { return `draft:reject:${id}`; }
export function draftEditModalCustomId(id: string): string { return `draft:edit-modal:${id}`; }
export const DRAFT_EDIT_INPUT_ID = "replacement";

const DRAFT_UUID = "[0-9a-f-]{36}";
const buttonMatch = new RegExp(`^draft:(accept|edit|reject):(${DRAFT_UUID})$`, "u");
const modalMatch = new RegExp(`^draft:edit-modal:(${DRAFT_UUID})$`, "u");
const draftHeader = /^(?:草稿|Draft) [0-9a-f-]{36}\n/u;
const CONFIRMATION_PREFIX = "✅ ";

export function draftVerdictButtons(draftId: string, disabled = false): APIActionRowComponent<APIButtonComponent>[] {
  const button = (style: ButtonStyle.Success | ButtonStyle.Primary | ButtonStyle.Danger, label: string, custom_id: string): APIButtonComponent =>
    ({ type: ComponentType.Button, style, label, custom_id, disabled });
  return [{
    type: ComponentType.ActionRow,
    components: [
      button(ButtonStyle.Success, "接受", draftAcceptCustomId(draftId)),
      button(ButtonStyle.Primary, "修改", draftEditCustomId(draftId)),
      button(ButtonStyle.Danger, "拒絕", draftRejectCustomId(draftId))
    ]
  }];
}

export function draftEditModal(draftId: string): APIModalInteractionResponseCallbackData {
  return {
    custom_id: draftEditModalCustomId(draftId), title: "修改草稿", components: [{
      type: ComponentType.Label, label: "修改後的回覆", component: {
        type: ComponentType.TextInput, custom_id: DRAFT_EDIT_INPUT_ID, style: TextInputStyle.Paragraph,
        required: true, min_length: 1, max_length: 4_000
      }
    }]
  };
}

/** 去掉草稿結尾的內部轉介標記（不發給顧客）。 */
export function stripHandoffMarker(text: string): string {
  let stripped = text.trimEnd();
  stripped = stripped.replace(/(?:\n|^)需要人工客服協助。$/, "").trimEnd();
  stripped = stripped.replace(/(?:\n|^)STAFF_HANDOFF$/, "").trimEnd();
  return stripped;
}

export interface VerdictThreadMessage {
  readonly id: string;
  readonly author: { readonly id: string };
  readonly content: string;
}
interface VerdictThreadMessages {
  fetch(options: { limit: number; before?: string; cache: false }): Promise<{
    readonly size: number; values(): IterableIterator<VerdictThreadMessage>;
  }>;
}
export interface VerdictThread {
  readonly id: string;
  readonly type: number;
  readonly guildId: string | null;
  readonly parentId: string | null;
  readonly messages: VerdictThreadMessages;
  send(content: string): Promise<unknown>;
}

/** 從審閱討論串的歷史訊息找出指定草稿（重啟後仍有效，補稿建立的草稿亦然），回傳首則訊息 ID 與完整內文。 */
export async function resolveDraftBody(thread: VerdictThread, draftId: string, botId: string):
Promise<{ messageId: string; body: string } | undefined> {
  const headerPrefix = `草稿 ${draftId}\n`;
  const legacyPrefix = `Draft ${draftId}\n`;
  const collected: VerdictThreadMessage[] = [];
  let before: string | undefined;
  let header: VerdictThreadMessage | undefined;
  for (let page = 0; page < 10; page++) {
    const fetched = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}), cache: false });
    const messages = [...fetched.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
    if (!messages.length) break;
    collected.push(...messages);
    header ??= messages.find(message => message.author.id === botId &&
      (message.content.startsWith(headerPrefix) || message.content.startsWith(legacyPrefix)));
    before = messages[0]!.id;
    if (header && BigInt(messages[0]!.id) <= BigInt(header.id)) break;
    if (fetched.size < 100) break;
  }
  if (!header) return undefined;
  collected.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  const start = collected.findIndex(message => message.id === header.id);
  const split = header.content.indexOf("\n\n");
  const chunks = [split === -1 ? "" : header.content.slice(split + 2)];
  for (const message of collected.slice(start + 1)) {
    if (message.author.id !== botId) break;
    if (message.content.startsWith(CONFIRMATION_PREFIX)) break;
    if (draftHeader.test(message.content)) break;
    chunks.push(message.content);
  }
  return { messageId: header.id, body: chunks.join("") };
}

interface TicketChannelSend {
  readonly type: number;
  send(options: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
}

/** 把審閱通過的回覆發到客服單頻道（去提及，過長時分段）。 */
export async function sendToTicketChannel(fetchChannel: (id: string) => Promise<unknown>, parentId: string, text: string): Promise<void> {
  const channel = await fetchChannel(parentId) as TicketChannelSend | null;
  if (!channel || channel.type !== 0 || typeof channel.send !== "function") throw new Error("無法存取客服單頻道");
  let remaining = text;
  while (remaining) {
    let end = Math.min(remaining.length, 1800);
    if (end < remaining.length && /[\uD800-\uDBFF]/.test(remaining[end - 1] ?? "")) end--;
    await channel.send({ content: remaining.slice(0, end), allowedMentions: { parse: [] } });
    remaining = remaining.slice(end);
  }
}

export interface DraftVerdictDependencies {
  readonly guildId: string;
  readonly staffRoleIds: ReadonlySet<string>;
  /** 裁決紀錄目錄（.ticket-shadow），重啟後仍可查詢。 */
  readonly root: string;
  readonly fetchChannel: (id: string) => Promise<unknown>;
  readonly botId: string;
}

const inFlight = new Map<string, Promise<void>>();

function logVerdict(channelId: string, draftId: string, outcome: ShadowVerdict | "failed", staffId: string, error?: string): void {
  const line = JSON.stringify({ event: "shadow_verdict", channelId, draftId, outcome, staffId, ...(error ? { error } : {}) });
  try {
    if (error) console.error(line);
    else console.log(line);
  } catch { /* 日誌寫入失敗時仍繼續處理裁決。 */ }
}

function memberRoleIds(interaction: Interaction): string[] {
  const member = (interaction as { member?: unknown }).member;
  if (!member || typeof member !== "object" || !("roles" in member)) return [];
  const roles: unknown = member.roles;
  if (roles && typeof roles === "object" && "cache" in roles) {
    return [...((roles as { cache: ReadonlyMap<string, unknown> }).cache.keys())];
  }
  return Array.isArray(roles) ? roles.filter((id): id is string => typeof id === "string") : [];
}

type VerdictInteraction = ButtonInteraction | ModalSubmitInteraction;

async function ephemeral(interaction: VerdictInteraction, content: string): Promise<void> {
  try {
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content, flags: [MessageFlags.Ephemeral] });
    } else {
      await interaction.reply({ content, flags: [MessageFlags.Ephemeral] });
    }
  } catch { /* 回覆失敗時不影響裁決本身。 */ }
}

async function disableButtons(interaction: VerdictInteraction, draftId: string): Promise<void> {
  try {
    await interaction.editReply({ components: draftVerdictButtons(draftId, true) });
  } catch { /* 按鈕停用失敗時不影響已發送的裁決。 */ }
}

export async function handleDraftVerdictInteraction(interaction: VerdictInteraction, deps: DraftVerdictDependencies): Promise<void> {
  if (!interaction.inGuild() || interaction.guildId !== deps.guildId || interaction.user.bot) return;
  if (interaction.isButton()) {
    const action = buttonMatch.exec(interaction.customId);
    if (!action) return;
    const draftId = action[2]!;
    if (action[1] === "edit") {
      // 修改先開 modal（必須是首次回覆，不可先 defer）。
      if (!memberRoleIds(interaction).some(id => deps.staffRoleIds.has(id))) {
        await ephemeral(interaction, "此動作僅供客服人員使用。");
        return;
      }
      await interaction.showModal(draftEditModal(draftId));
      return;
    }
    await settleVerdict(interaction, deps, draftId, action[1] === "accept" ? "accept" : "reject", null);
    return;
  }
  if (interaction.isModalSubmit()) {
    const action = modalMatch.exec(interaction.customId);
    if (!action) return;
    const draftId = action[1]!;
    const replacement = interaction.fields.getTextInputValue(DRAFT_EDIT_INPUT_ID).trim();
    await settleVerdict(interaction, deps, draftId, "edit-modal", replacement);
  }
}

/** 接受／拒絕／修改提交的共用流程：驗證身分、找草稿、發送、記錄、停用按鈕。 */
async function settleVerdict(interaction: VerdictInteraction, deps: DraftVerdictDependencies, draftId: string,
  kind: "accept" | "reject" | "edit-modal", replacement: string | null): Promise<void> {
  try {
    await interaction.deferUpdate();
    if (!memberRoleIds(interaction).some(id => deps.staffRoleIds.has(id))) {
      await ephemeral(interaction, "此動作僅供客服人員使用。");
      return;
    }
    if (kind === "edit-modal" && !replacement) {
      await ephemeral(interaction, "請輸入修改後的回覆內容。");
      return;
    }
    const previous = inFlight.get(draftId);
    if (previous) await previous.catch(() => undefined);
    const threadChannelId = interaction.channelId;
    if (!threadChannelId) {
      await ephemeral(interaction, "找不到這份草稿。");
      return;
    }
    const task = (async () => {
      const thread = await deps.fetchChannel(threadChannelId) as VerdictThread | null;
      if (!thread || thread.type !== 12 || thread.guildId !== deps.guildId || !thread.parentId) {
        await ephemeral(interaction, "找不到這份草稿。");
        return;
      }
      const draft = await resolveDraftBody(thread, draftId, deps.botId);
      if (!draft) {
        await ephemeral(interaction, "找不到這份草稿。");
        return;
      }
      if (await hasDraftVerdict(deps.root, draftId)) {
        await disableButtons(interaction, draftId);
        await ephemeral(interaction, "這份草稿已經審閱過了。");
        return;
      }
      const channelId = thread.parentId;
      const staffId = interaction.user.id;
      if (kind === "reject") {
        await createShadowVerdictRecorder(deps.root)({
          timestamp: new Date().toISOString(), channelId, verdict: "rejected", staffId, draftId
        });
        logVerdict(channelId, draftId, "rejected", staffId);
        await disableButtons(interaction, draftId);
        await thread.send(`${CONFIRMATION_PREFIX}已拒絕此草稿。`).catch(() => undefined);
        return;
      }
      const text = kind === "accept" ? stripHandoffMarker(draft.body) : replacement!;
      if (!text) {
        await ephemeral(interaction, "這份草稿沒有可發送的內容。");
        return;
      }
      try {
        await sendToTicketChannel(deps.fetchChannel, channelId, text);
      } catch (error) {
        logVerdict(channelId, draftId, "failed", staffId, error instanceof Error ? error.message : "發送失敗");
        await ephemeral(interaction, "發送失敗，請稍後再試。");
        return;
      }
      const verdict: ShadowVerdict = kind === "accept" ? "accepted-as-is" : "accepted-with-edits";
      await createShadowVerdictRecorder(deps.root)({
        timestamp: new Date().toISOString(), channelId, verdict, staffId, draftId
      });
      logVerdict(channelId, draftId, verdict, staffId);
      await disableButtons(interaction, draftId);
      await thread.send(`${CONFIRMATION_PREFIX}${kind === "accept" ? "已發送給顧客。" : "已發送修改後的回覆給顧客。"}`).catch(() => undefined);
    })();
    inFlight.set(draftId, task);
    try { await task; }
    finally { if (inFlight.get(draftId) === task) inFlight.delete(draftId); }
  } catch (error) {
    logVerdict("", draftId, "failed", interaction.user.id, error instanceof Error ? error.message : "裁決處理失敗");
    await ephemeral(interaction, "暫時無法完成，請稍後再試。");
  }
}

/** 在客服單觀察器的 Discord 客戶端掛上草稿審閱按鈕處理；回傳取消掛接的函式。 */
export function attachDraftVerdictHandler(client: {
  on(event: "interactionCreate", listener: (interaction: Interaction) => void): unknown;
  off(event: "interactionCreate", listener: (interaction: Interaction) => void): unknown;
}, deps: DraftVerdictDependencies): () => void {
  const listener = (interaction: Interaction) => {
    if (interaction.isButton() || interaction.isModalSubmit()) {
      void handleDraftVerdictInteraction(interaction, deps).catch(() => undefined);
    }
  };
  client.on("interactionCreate", listener);
  return () => { client.off("interactionCreate", listener); };
}
