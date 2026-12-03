import { resolve } from "node:path";
import { isCanonicalDiscordSnowflake } from "@support-ai-agent/contracts";
import { TicketContextTokens } from "@support-ai-agent/trusted-context";
import {
  VerifiedWhmcsCustomerResolver, WhmcsCustomerIdentityResolver, WhmcsHostingServiceProvider,
  WhmcsInvoicePermissionError, WhmcsInvoiceProvider
} from "@support-ai-agent/whmcs";
import { PterodactylGameServerProvider } from "@support-ai-agent/pterodactyl";
import { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import { FileTeachingCorpus, PublishedKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/file-teaching-corpus.js";
import { OpenAIEmbeddings } from "../../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { FileWorkflowJournal } from "../../apps/support-core/dist/src/adapters/teaching-files.js";
import { InvoicePermissionDeniedError } from "../../apps/support-core/dist/src/domain/errors.js";
import type { ProposalRecord } from "../../apps/support-core/dist/src/services/teaching-service.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { supportKnowledgeRoot } from "./knowledge-setup.js";

export const OBSERVER_BOT_ID = "1527630462590128128";
export const TICKET_BOT_ID = "1484835764184547368";

export class TicketSupportSetupError extends Error {
  constructor(message: string) { super(message); this.name = "TicketSupportSetupError"; }
}
function value(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const result = environment[name];
  if (!result?.trim() || result.startsWith("REPLACE_")) throw new TicketSupportSetupError(`必須設定 ${name}`);
  return result;
}
type Environment = Readonly<Record<string, string | undefined>>;
function ids(environment: Environment, name: string): string[] {
  const raw = environment[name]?.trim();
  return raw ? raw.split(",").map(id => id.trim()) : [];
}

function corePort(environment: Environment): number {
  const port = environment.SUPPORT_CORE_PORT ?? "3001";
  if (!/^[0-9]{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
    throw new TicketSupportSetupError("SUPPORT_CORE_PORT 必須是介於 1024 與 65535 的本機連接埠");
  }
  return Number(port);
}

function knowledgePath(environment: Environment): string {
  try { return supportKnowledgeRoot(environment); }
  catch { throw new TicketSupportSetupError("SUPPORT_KNOWLEDGE_ROOT 必須是絕對目錄路徑"); }
}

/** 客服單使用與審閱流程相同的已發佈知識。 */
export async function loadTicketKnowledge(root: string, environment: Environment): Promise<SupportKnowledgeService> {
  const corpus = new FileTeachingCorpus(root, resolve(environment.KB_INDEX_PATH || ".kb-index/passages.json"),
    environment.EMBEDDING_PROVIDER === "openai" ? new OpenAIEmbeddings(environment) : undefined);
  const provider = new PublishedKnowledgeProvider(corpus, new FileWorkflowJournal<ProposalRecord>(root, "teaching"));
  try {
    if (!(await (await provider.current()).lexical.stats()).articles) throw new Error();
  } catch {
    throw new TicketSupportSetupError("客服知識庫無法使用。啟動 bot 前請先執行 pnpm knowledge:check。");
  }
  return new SupportKnowledgeService(provider);
}

function prepareProviders(environment: Environment, fetchImpl: typeof fetch) {
  const whmcsConfig = { baseUrl: value(environment, "WHMCS_BASE_URL"),
    apiIdentifier: value(environment, "WHMCS_API_IDENTIFIER"), apiSecret: value(environment, "WHMCS_API_SECRET") };
  const identities = new VerifiedWhmcsCustomerResolver(new WhmcsCustomerIdentityResolver(whmcsConfig, fetchImpl), whmcsConfig, fetchImpl);
  // 將具備寫入權限的 Panel 金鑰限制在唯讀請求。
  const getOnly: typeof fetch = (url, init) => {
    if (init?.method !== "GET") throw new TicketSupportSetupError("草稿模式的 Pterodactyl 介面只接受 GET 請求");
    return fetchImpl(url, init);
  };
  const pterodactyl = new PterodactylGameServerProvider({ baseUrl: value(environment, "PTERODACTYL_BASE_URL"),
    applicationApiKey: value(environment, "PTERODACTYL_APPLICATION_API_KEY"),
    clientApiKey: value(environment, "PTERODACTYL_CLIENT_API_KEY"), externalIdStrategy: "whmcs-service-id" }, getOnly);
  const invoices = new WhmcsInvoiceProvider(whmcsConfig, identities, fetchImpl);
  const support = new HostingSupportService({ identityResolver: identities,
    hostingServices: new WhmcsHostingServiceProvider(whmcsConfig, identities, fetchImpl),
    invoices: {
      async find(ref, actor) {
        try { return await invoices.find(ref, actor); }
        catch (error: unknown) {
          if (error instanceof WhmcsInvoicePermissionError) throw new InvoicePermissionDeniedError();
          throw error;
        }
      }
    },
    gameServerFiles: pterodactyl,
    logs: pterodactyl,
    gameServers: pterodactyl });
  return { support, tokens: new TicketContextTokens(value(environment, "TICKET_CONTEXT_KEY")), whmcsBaseUrl: whmcsConfig.baseUrl };
}

export function shadowAutoAdmissionEnabled(environment: Readonly<Record<string, string | undefined>>): boolean {
  const flag = environment.SHADOW_AUTO_ADMIT ?? "true";
  if (flag !== "true" && flag !== "false") {
    throw new TicketSupportSetupError("SHADOW_AUTO_ADMIT 必須設為 true 或 false");
  }
  return flag === "true";
}

/** 以管理 bot 的設定建立獨立的客服單觀察器。 */
export function prepareTicketObserver(environment: Environment, fetchImpl: typeof fetch = fetch) {
  if (environment.TICKET_SUPPORT_ACK !== "I_HAVE_AUTHORIZATION" ||
      environment.GETCLIENTID_REVIEW_ACK !== "I_HAVE_REVIEWED_IDENTITY_CONTRACT" ||
      environment.PTERODACTYL_EXTERNAL_ID_ACK !== "WHMCS_SERVICE_ID") {
    throw new TicketSupportSetupError("請填寫客服單授權、身分契約與外部 ID 對應的確認設定");
  }
  const guildId = value(environment, "TEST_TICKET_GUILD_ID");
  const channelIds = ids(environment, "SHADOW_TICKET_CHANNEL_IDS");
  const categoryIds = ids(environment, "SHADOW_AUTO_ADMIT_CATEGORY_IDS");
  const staffRoleIds = ids(environment, "TICKET_STAFF_ROLE_IDS");
  // 公開頻道代理：未設定時停用；設定時不得與客服單分類重疊。
  const publicChannelIds = ids(environment, "PUBLIC_CHANNEL_IDS");
  if (publicChannelIds.some(id => categoryIds.includes(id))) {
    throw new TicketSupportSetupError("公開頻道不得與客服單分類重疊");
  }
  if (!categoryIds.length || !staffRoleIds.length || staffRoleIds.includes(guildId) ||
      ![guildId, ...channelIds, ...categoryIds, ...staffRoleIds, ...publicChannelIds].every(isCanonicalDiscordSnowflake)) {
    throw new TicketSupportSetupError("請設定符合 Discord snowflake 格式的伺服器、客服分類與客服身分組 ID，並從客服身分組排除 @everyone");
  }
  const port = corePort(environment);
  const knowledgeRoot = knowledgePath(environment);
  const autoAdmit = shadowAutoAdmissionEnabled(environment);
  try {
    return {
      guildId, port, knowledgeRoot, autoAdmit, channelIds: new Set(channelIds),
      categoryIds: new Set(categoryIds), staffRoleIds: new Set(staffRoleIds),
      publicChannelIds: new Set(publicChannelIds),
      ...prepareProviders(environment, fetchImpl)
    };
  } catch (error) {
    if (error instanceof TicketSupportSetupError) throw error;
    throw new TicketSupportSetupError("供應商或客服單簽章金鑰設定無效");
  }
}

/** 載入原版客服單 bot 前，先驗證草稿模式的所有設定。 */
export function prepareTicketSupport(environment: Environment, fetchImpl: typeof fetch = fetch) {
  if (environment.TICKET_SUPPORT_ACK !== "I_HAVE_AUTHORIZATION" ||
      environment.TICKET_BASELINE_REVIEW_ACK !== "I_HAVE_REVIEWED_BASELINE_CONFIGURATION" ||
      environment.GETCLIENTID_REVIEW_ACK !== "I_HAVE_REVIEWED_IDENTITY_CONTRACT" ||
      environment.PTERODACTYL_EXTERNAL_ID_ACK !== "WHMCS_SERVICE_ID") {
    throw new TicketSupportSetupError("請核對原版 bot、身分契約與外部 ID 對應，並填寫四項授權確認設定");
  }
  const root = value(environment, "TICKET_BOT_ROOT");
  const knowledgeRoot = knowledgePath(environment);
  const guildId = value(environment, "TEST_TICKET_GUILD_ID");
  const channelIds = ids(environment, "SHADOW_TICKET_CHANNEL_IDS");
  const autoAdmitCategoryIds = ids(environment, "SHADOW_AUTO_ADMIT_CATEGORY_IDS");
  const staff = ids(environment, "TICKET_STAFF_USER_IDS");
  const staffRoleIds = ids(environment, "TICKET_STAFF_ROLE_IDS");
  if (!staff.length && !staffRoleIds.length) {
    throw new TicketSupportSetupError("請設定 TICKET_STAFF_USER_IDS 或 TICKET_STAFF_ROLE_IDS");
  }
  if (staffRoleIds.includes(guildId)) {
    throw new TicketSupportSetupError("TICKET_STAFF_ROLE_IDS 必須排除 @everyone");
  }
  const auditChannelId = environment.TICKET_AUDIT_CHANNEL_ID;
  if (auditChannelId && (!isCanonicalDiscordSnowflake(auditChannelId) ||
      channelIds.includes(auditChannelId) || environment.TICKET_AUDIT_REVIEW_ACK !== "I_HAVE_REVIEWED_STAFF_ONLY_CHANNEL")) {
    throw new TicketSupportSetupError("稽核需要單獨的 Discord 頻道 ID，並確認該頻道僅供客服人員使用");
  }
  if (![guildId, ...channelIds, ...autoAdmitCategoryIds, ...staff, ...staffRoleIds].every(isCanonicalDiscordSnowflake)) {
    throw new TicketSupportSetupError("客服單、分類與客服人員 ID 必須符合 Discord snowflake 格式");
  }
  const port = corePort(environment);
  try {
    const { support, tokens } = prepareProviders(environment, fetchImpl);
    return {
      root, knowledgeRoot, guildId, channelIds: new Set(channelIds), autoAdmitCategoryIds: new Set(autoAdmitCategoryIds),
      auditChannelId, staff: new Set(staff), staffRoleIds: new Set(staffRoleIds),
      port, support, tokens
    };
  } catch (error: unknown) {
    if (error instanceof TicketSupportSetupError) throw error;
    throw new TicketSupportSetupError("供應商或客服單簽章金鑰設定無效");
  }
}
