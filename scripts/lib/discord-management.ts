import { ChannelType, Events, MessageFlags, MessageType,
  type ButtonInteraction, type Client, type Interaction, type Message, type ModalSubmitInteraction, type TextChannel
} from "discord.js";
import { type ManagementPolicy, TeachingError, type ManagementActor, type TeachingSource } from "../../apps/support-core/dist/src/domain/teaching-policy.js";
import type { ReviewedSection, SectionEdit } from "../../apps/support-core/dist/src/domain/teaching-section.js";
import type { AdminRelayService, RelayPolisher, RelayRecord, RelayTicket } from "../../apps/support-core/dist/src/services/relay-service.js";
import { isWorkflowId, type ProposalRecord, type TeachingProposal, type TeachingService } from "../../apps/support-core/dist/src/services/teaching-service.js";
import {
  ADMIN_ANSWER_INPUT_ID, adminAnswerModal, escalationPayload, managementNotice, proposalPayload, publicationNotice, relayDraftPayload,
  type ManagementPayload, type ProposalLinks
} from "./discord-management-payloads.js";
import { logShadowRelay } from "./shadow-relay-log.js";
import type { PublishShadowRelayDraft } from "./ticket-observer.js";

type ManagementChannel = Pick<TextChannel, "id" | "guildId" | "send">;
export type ProposeTeachingEdit = (text: string, sections: readonly ReviewedSection[]) => Promise<SectionEdit | null>;
export type JudgeRelayReusability = (input: Parameters<RelayPolisher>[0]) => Promise<string | null>;

function workflowNonce(id: string): { nonce: string; enforceNonce: true } {
  return { nonce: Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url"), enforceNonce: true };
}

const notices = {
  forbidden: "此動作僅供已授權的工作人員或擁有者使用。",
  ineligible: "這則教學或目的章節不符合知識庫更新條件。",
  invalid_edit: "請提出一項針對現有章節的明確修改。",
  stale: "文章已更新，請建立新提案。",
  conflict: "這筆記錄已有另一個決定或答案。",
  not_found: "找不到這筆記錄。"
};

function reason(error: unknown): string {
  return error instanceof TeachingError ? notices[error.code] : "暫時無法完成，請稍後再試。";
}

function privateNotice(text: string) {
  return { ...managementNotice(text), flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral] as const };
}

function editPayload(payload: ManagementPayload, message: Pick<Message, "attachments">) {
  if (!message.attachments.size) return payload;
  const { flags, components, allowedMentions } = payload;
  return { flags, components, allowedMentions };
}

export class DiscordManagementAdapter {
  #openingRelays = new Map<string, Promise<RelayRecord>>();
  #finishingRelays = new Map<string, Promise<string>>();

  constructor(
    private readonly policy: ManagementPolicy,
    private readonly adminRoleId: string,
    private readonly teaching: TeachingService,
    private readonly relay: AdminRelayService,
    private readonly proposeEdit: ProposeTeachingEdit,
    private readonly links: (proposal: TeachingProposal) => ProposalLinks = () => ({}),
    private readonly shadow?: { publishDraft: PublishShadowRelayDraft; judgeReusability: JudgeRelayReusability },
    // 公開頻道 relay 的回答貼回公開頻道（去提及）；未提供時公開 relay 無法完成。
    private readonly publicAnswer?: { postAnswer: (channelId: string, sourceMessageId: string, text: string) => Promise<void> }
  ) {}

  private inManagement(guildId: string | null, channelId: string): boolean {
    return guildId === this.policy.config.guildId && channelId === this.policy.config.channelId;
  }

  attach(client: Client, reportFailure: () => void = () => undefined): () => void {
    const onMessage = (message: Message) => { void this.handleMessage(message).catch(reportFailure); };
    const onInteraction = (interaction: Interaction) => { void this.handleInteraction(interaction).catch(reportFailure); };
    client.on(Events.MessageCreate, onMessage);
    client.on(Events.InteractionCreate, onInteraction);
    return () => {
      client.off(Events.MessageCreate, onMessage);
      client.off(Events.InteractionCreate, onInteraction);
    };
  }

  async handleMessage(message: Message): Promise<void> {
    if (!message.inGuild() || !this.inManagement(message.guildId, message.channelId) ||
        message.channel.type !== ChannelType.GuildText || message.author.bot || message.webhookId ||
        message.type !== MessageType.Default || message.reference || message.attachments.size || message.messageSnapshots.size) return;
    const text = message.content;
    const teach = /^教學[：:]/u.test(text);
    const revert = /^還原 ([0-9a-f-]{36})[：:]/u.exec(text)?.[1];
    const outcome = /^結果 ([0-9a-f-]{36})[：:]\s*([\s\S]+)$/u.exec(text);
    if (!teach && !revert && !outcome) return;
    const actor = { guildId: message.guildId, channelId: message.channelId, userId: message.author.id,
      roleIds: [...(message.member?.roles.cache.keys() ?? [])] };
    try { this.policy.assertStaff(actor); }
    catch { return; }

    try {
      if (outcome && isWorkflowId(outcome[1]!)) {
        await this.relay.recordOutcome(actor, outcome[1]!, outcome[2]!);
        await message.channel.send(managementNotice("已記錄工單結果。"));
        return;
      }
      const source: TeachingSource = { kind: "standing_policy", actor, messageId: message.id, text, at: message.createdAt.toISOString() };
      let record;
      if (revert) {
        record = await this.teaching.proposeRevert(source, revert);
      } else {
        const sections = await this.teaching.reviewed(source);
        const edit = await this.proposeEdit(text, sections);
        if (!edit) {
          await message.channel.send(managementNotice("找不到適合修改的已審核章節。"));
          return;
        }
        record = await this.teaching.propose(source, edit);
      }
      await this.postProposal(message.channel, record);
    } catch (error) {
      await message.channel.send(managementNotice(reason(error)));
    }
  }

  private async postProposal(channel: ManagementChannel, record: ProposalRecord): Promise<void> {
    if (record.binding) return;
    const { proposal } = record;
    const relay = proposal.source.relay;
    const links = this.links(proposal);
    const preview = await channel.send(relay
      ? { ...proposalPayload(record, links), ...workflowNonce(proposal.id) }
      : proposalPayload(record, links, true));
    const bound = await this.teaching.bind(proposal.id, {
      guildId: channel.guildId, channelId: channel.id, messageId: preview.id, version: proposal.version
    });
    if (!relay) {
      await preview.edit(editPayload(proposalPayload(bound, links), preview));
      return;
    }
    logShadowRelay(relay.ticketChannelId, "proposed", { relayId: relay.id, proposalId: proposal.id });
  }

  /** 主程式提供經驗證的客服單及問題。 */
  async postEscalation(channel: ManagementChannel, ticket: RelayTicket, question: string, checks?: string, questions?: string, sourceMessageId?: string): Promise<RelayRecord> {
    if (!this.inManagement(channel.guildId, channel.id)) throw new TeachingError("forbidden");
    if (checks === undefined) return this.sendEscalation(channel, ticket, question);
    const key = `${ticket.guildId}:${ticket.channelId}:${sourceMessageId ?? ""}`;
    const inFlight = this.#openingRelays.get(key);
    if (inFlight) return inFlight;
    const opening = this.sendEscalation(channel, ticket, question, checks, questions, sourceMessageId).finally(() => { this.#openingRelays.delete(key); });
    this.#openingRelays.set(key, opening);
    return opening;
  }

  private async sendEscalation(channel: ManagementChannel, ticket: RelayTicket, question: string, checks?: string, questions?: string, sourceMessageId?: string) {
    const record = await this.relay.open(ticket, question, checks, questions, sourceMessageId);
    if (record.messageId) return record;
    if (record.shadow) {
      const message = await channel.send({ ...escalationPayload(record, this.adminRoleId), ...workflowNonce(record.id) });
      const bound = await this.relay.bind(record.id, { guildId: channel.guildId, channelId: channel.id, messageId: message.id });
      logShadowRelay(ticket.channelId, "opened", { relayId: record.id });
      return bound;
    }
    const message = await channel.send(escalationPayload(record, this.adminRoleId, true));
    const bound = await this.relay.bind(record.id, { guildId: channel.guildId, channelId: channel.id, messageId: message.id });
    const enabled = escalationPayload(bound, this.adminRoleId);
    await message.edit({ ...enabled, allowedMentions: { parse: [] } });
    return bound;
  }

  async handleInteraction(interaction: Interaction): Promise<void> {
    if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId.startsWith("kb:") ||
        !interaction.inGuild() || !interaction.channelId || !this.inManagement(interaction.guildId, interaction.channelId) ||
        interaction.user.bot) return;
    const parts = /^kb:(ap|de|answer|an):(.+)$/u.exec(interaction.customId);
    if (!parts || !isWorkflowId(parts[2]!)) return;
    const [action, id] = [parts[1]!, parts[2]!];
    const member = interaction.member;
    const roleIds = "cache" in member.roles ? [...member.roles.cache.keys()] : member.roles;
    const actor = { guildId: interaction.guildId, channelId: interaction.channelId, userId: interaction.user.id, roleIds };
    try {
      this.policy.assertStaff(actor);
      if (interaction.isButton() && interaction.message.author.id === interaction.client.user.id) {
        await this.button(interaction, actor, action, id);
      } else if (interaction.isModalSubmit() && action === "an" && interaction.isFromMessage() &&
          interaction.message.author.id === interaction.client.user.id) {
        await this.answer(interaction, actor, id, interaction.message);
      }
    } catch (error) {
      const notice = privateNotice(reason(error));
      if (interaction.replied || interaction.deferred) await interaction.followUp(notice);
      else await interaction.reply(notice);
    }
  }

  private async button(interaction: ButtonInteraction, actor: ManagementActor, action: string, id: string): Promise<void> {
    if (action === "answer") {
      const record = await this.relay.questionForAnswer(actor, id, interaction.message.id);
      await interaction.showModal(adminAnswerModal(id, record.answer?.text));
      return;
    }
    if (action !== "ap" && action !== "de") return;
    this.policy.assertOwner(actor);
    await interaction.deferUpdate();
    const record = await this.teaching.decide(actor, id, interaction.message.id, action === "ap" ? "approve" : "decline");
    if (record.status === "applying") {
      await interaction.followUp(privateNotice("這筆提案正在發布。"));
      return;
    }
    const links = this.links(record.proposal);
    const relay = record.proposal.source.relay;
    if (record.status === "applied" && action === "ap" && relay) {
      logShadowRelay(relay.ticketChannelId, "learned", { relayId: relay.id, proposalId: record.proposal.id });
    }
    await interaction.editReply(editPayload(proposalPayload(record, links), interaction.message));
    if (record.status === "applied" && action === "ap") await interaction.followUp(publicationNotice(record, links.article));
  }

  private async answer(interaction: ModalSubmitInteraction, actor: ManagementActor, id: string, message: Message): Promise<void> {
    const answer = interaction.fields.getTextInputValue(ADMIN_ANSWER_INPUT_ID);
    await interaction.deferUpdate();
    const record = await this.relay.answer(actor, id, message.id, answer);
    if (record.shadow) {
      const channel = message.channel;
      if (channel.type !== ChannelType.GuildText || !this.inManagement(channel.guildId, channel.id)) throw new TeachingError("forbidden");
      let finishing = this.#finishingRelays.get(id);
      if (!finishing) {
        // 公開頻道 relay：回答貼回公開頻道，不進客服單草稿審閱流程。
        finishing = (record.sourceMessageId
          ? this.finishPublicAnswer(actor, record)
          : this.finishShadowAnswer(channel, actor, record)).finally(() => { this.#finishingRelays.delete(id); });
        this.#finishingRelays.set(id, finishing);
      }
      await interaction.followUp(privateNotice(await finishing));
    } else {
      await interaction.followUp(relayDraftPayload(record));
    }
    const preview = escalationPayload(record, this.adminRoleId, true);
    await interaction.editReply({ ...preview, allowedMentions: { parse: [] } });
  }

  // 公開頻道 relay 的完成流程：把潤飾後的回答貼回公開頻道（去提及），
  // 並記錄結果。知識庫教學提案不在此處做（公開 relay 只為取得回答）。
  private async finishPublicAnswer(actor: ManagementActor, original: RelayRecord): Promise<string> {
    const { id, ticket, sourceMessageId } = original;
    try {
      const record = await this.relay.questionForAnswer(actor, id, original.messageId!);
      const { answer, draft, messageId, outcome } = record;
      if (!this.publicAnswer || !answer || !draft || !messageId || !sourceMessageId) throw new TeachingError("conflict");
      if (outcome) return outcome.text;
      await this.publicAnswer.postAnswer(ticket.channelId, sourceMessageId, draft.text);
      const result = "已在公開頻道回覆。";
      await this.relay.recordOutcome(actor, id, result, "manual");
      return result;
    } catch (error) {
      logShadowRelay(ticket.channelId, "failed", { relayId: id, stage: "public" });
      throw error;
    }
  }

  private async finishShadowAnswer(channel: ManagementChannel, actor: ManagementActor, original: RelayRecord): Promise<string> {
    const { id, ticket } = original;
    let stage = "draft";
    try {
      const record = await this.relay.questionForAnswer(actor, id, original.messageId!);
      const { shadow, answer, draft, messageId } = record;
      if (!this.shadow || !shadow || !answer || !draft || !messageId) throw new TeachingError("conflict");
      if (shadow.outcome) return shadow.outcome.text;
      const { channelId } = ticket;
      if (!shadow.draftPublished) {
        logShadowRelay(channelId, "answered", { relayId: id });
        await this.shadow.publishDraft(ticket, id, draft.text);
        await this.relay.recordShadowProgress(actor, id, { draftPublished: true });
        logShadowRelay(channelId, "drafted", { relayId: id });
      }

      stage = "classify";
      let { standingPolicy } = shadow;
      if (standingPolicy === undefined) {
        const candidate = await this.shadow.judgeReusability({ question: record.question, answer: answer.text });
        const classified = await this.relay.recordShadowProgress(actor, id, { standingPolicy: candidate });
        standingPolicy = classified.shadow?.standingPolicy;
        if (standingPolicy === undefined) throw new TeachingError("conflict");
      }

      stage = "proposal";
      const intro = "已在客服單的私人審閱討論串新增草稿。";
      let outcome = `${intro}這則答覆僅適用於此客服單。`;
      if (standingPolicy !== null) {
        const source: TeachingSource = { kind: "standing_policy", actor, messageId, at: answer.at,
          text: `教學：${standingPolicy}`, relay: { id, ticketChannelId: channelId } };
        const existing = await this.teaching.proposalForSource(source);
        const edit = existing ? null : await this.proposeEdit(source.text, await this.teaching.reviewed(source));
        const proposal = existing ?? (edit ? await this.teaching.propose(source, edit) : undefined);
        if (proposal) {
          await this.postProposal(channel, proposal);
          outcome = `${intro}已建立知識庫教學提案，等待擁有者審核。`;
        } else {
          outcome = `${intro}通用教學需要合適的已審核章節，目前找不到可修改的章節。`;
        }
      }
      stage = "outcome";
      await this.relay.recordOutcome(actor, id, outcome, "shadow");
      return outcome;
    } catch (error) {
      logShadowRelay(ticket.channelId, "failed", { relayId: id, stage });
      throw error;
    }
  }
}
