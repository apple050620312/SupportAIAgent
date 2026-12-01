import { resolve } from "node:path";
import { isCanonicalDiscordSnowflake } from "@support-ai-agent/contracts";
import { TicketContextTokens } from "@support-ai-agent/trusted-context";
import { WhmcsCustomerIdentityResolver, VerifiedWhmcsCustomerResolver, WhmcsHostingServiceProvider } from "@support-ai-agent/whmcs";
import { PterodactylGameServerProvider } from "@support-ai-agent/pterodactyl";
import { createOpenClawTicketRunner, DEFAULT_HUMAN_IDLE_MS } from "@support-ai-agent/ticket-bridge";
import { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import { FileTeachingCorpus, PublishedKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/file-teaching-corpus.js";
import { OpenAIEmbeddings } from "../../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { FileWorkflowJournal } from "../../apps/support-core/dist/src/adapters/teaching-files.js";
import type { ProposalRecord } from "../../apps/support-core/dist/src/services/teaching-service.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";
import { supportKnowledgeRoot } from "./knowledge-setup.js";

export const OBSERVER_BOT_ID = "1527630462590128128";
export const TICKET_BOT_ID = "1265674106771083407";

export class TicketSupportSetupError extends Error {
  constructor(message: string) { super(message); this.name = "TicketSupportSetupError"; }
}
function value(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const result = environment[name];
  if (!result?.trim() || result.startsWith("REPLACE_")) throw new TicketSupportSetupError(`${name} is required`);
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
    throw new TicketSupportSetupError("SUPPORT_CORE_PORT must be an unprivileged local port");
  }
  return Number(port);
}

function knowledgePath(environment: Environment): string {
  try { return supportKnowledgeRoot(environment); }
  catch { throw new TicketSupportSetupError("SUPPORT_KNOWLEDGE_ROOT must be an absolute folder path"); }
}

/** Both shadow launchers read the same published knowledge used by the review workflow. */
export async function loadTicketKnowledge(root: string, environment: Environment): Promise<SupportKnowledgeService> {
  const corpus = new FileTeachingCorpus(root, resolve(environment.KB_INDEX_PATH || ".kb-index/passages.json"),
    environment.EMBEDDING_PROVIDER === "openai" ? new OpenAIEmbeddings(environment) : undefined);
  const provider = new PublishedKnowledgeProvider(corpus, new FileWorkflowJournal<ProposalRecord>(root, "teaching"));
  try {
    if (!(await (await provider.current()).lexical.stats()).articles) throw new Error();
  } catch {
    throw new TicketSupportSetupError("Support knowledge is unavailable; run knowledge:check before starting the bot");
  }
  return new SupportKnowledgeService(provider);
}

function prepareProviders(environment: Environment, fetchImpl: typeof fetch, shadow: boolean) {
  const whmcsConfig = { baseUrl: value(environment, "WHMCS_BASE_URL"),
    apiIdentifier: value(environment, "WHMCS_API_IDENTIFIER"), apiSecret: value(environment, "WHMCS_API_SECRET") };
  const identities = new VerifiedWhmcsCustomerResolver(new WhmcsCustomerIdentityResolver(whmcsConfig, fetchImpl), whmcsConfig, fetchImpl);
  // Protect the write-capable Panel keys even if a mutation is wired into this mode later.
  const getOnly: typeof fetch = (url, init) => {
    if (init?.method !== "GET") throw new TicketSupportSetupError("Shadow Pterodactyl transport requires GET");
    return fetchImpl(url, init);
  };
  const pterodactyl = new PterodactylGameServerProvider({ baseUrl: value(environment, "PTERODACTYL_BASE_URL"),
    applicationApiKey: value(environment, "PTERODACTYL_APPLICATION_API_KEY"),
    clientApiKey: value(environment, "PTERODACTYL_CLIENT_API_KEY"), externalIdStrategy: "whmcs-service-id" }, shadow ? getOnly : fetchImpl);
  const support = new HostingSupportService({ identityResolver: identities,
    hostingServices: new WhmcsHostingServiceProvider(whmcsConfig, identities, fetchImpl),
    gameServers: pterodactyl, ...(!shadow ? { gameServerFiles: pterodactyl, gameServerMutations: pterodactyl } : {}) });
  return { support, tokens: new TicketContextTokens(value(environment, "TICKET_CONTEXT_KEY")), whmcsBaseUrl: whmcsConfig.baseUrl };
}

export function shadowAutoAdmissionEnabled(environment: Readonly<Record<string, string | undefined>>): boolean {
  const flag = environment.SHADOW_AUTO_ADMIT ?? "true";
  if (flag !== "true" && flag !== "false") {
    throw new TicketSupportSetupError("SHADOW_AUTO_ADMIT must be true or false");
  }
  return flag === "true";
}

/** Configure the independent Discord observer without consulting the ticket bot. */
export function prepareTicketObserver(environment: Environment, fetchImpl: typeof fetch = fetch) {
  if (environment.TICKET_SUPPORT_ACK !== "I_HAVE_AUTHORIZATION" ||
      environment.GETCLIENTID_REVIEW_ACK !== "I_HAVE_REVIEWED_IDENTITY_CONTRACT" ||
      environment.PTERODACTYL_EXTERNAL_ID_ACK !== "WHMCS_SERVICE_ID") {
    throw new TicketSupportSetupError("Set the existing ticket support, identity and external ID acknowledgements");
  }
  const guildId = value(environment, "TEST_TICKET_GUILD_ID");
  const channelIds = ids(environment, "SHADOW_TICKET_CHANNEL_IDS");
  const categoryIds = ids(environment, "SHADOW_AUTO_ADMIT_CATEGORY_IDS");
  const staffRoleIds = ids(environment, "TICKET_STAFF_ROLE_IDS");
  if (!categoryIds.length || !staffRoleIds.length || staffRoleIds.includes(guildId) ||
      ![guildId, ...channelIds, ...categoryIds, ...staffRoleIds].every(isCanonicalDiscordSnowflake)) {
    throw new TicketSupportSetupError("Set canonical guild, ticket category and staff role IDs. Exclude @everyone from staff roles");
  }
  const port = corePort(environment);
  const knowledgeRoot = knowledgePath(environment);
  const autoAdmit = shadowAutoAdmissionEnabled(environment);
  try {
    return {
      guildId, port, knowledgeRoot, autoAdmit, channelIds: new Set(channelIds),
      categoryIds: new Set(categoryIds), staffRoleIds: new Set(staffRoleIds),
      ...prepareProviders(environment, fetchImpl, true)
    };
  } catch (error) {
    if (error instanceof TicketSupportSetupError) throw error;
    throw new TicketSupportSetupError("Invalid provider or context key configuration");
  }
}

/** Validate every configuration before loading the baseline (which starts a live bot). */
export function prepareTicketSupport(environment: Readonly<Record<string, string | undefined>>, fetchImpl: typeof fetch = fetch, shadow = false) {
  if (environment.TICKET_SUPPORT_ACK !== "I_HAVE_AUTHORIZATION" ||
      environment.TICKET_BASELINE_REVIEW_ACK !== "I_HAVE_REVIEWED_BASELINE_CONFIGURATION" ||
      environment.GETCLIENTID_REVIEW_ACK !== "I_HAVE_REVIEWED_IDENTITY_CONTRACT" ||
      environment.PTERODACTYL_EXTERNAL_ID_ACK !== "WHMCS_SERVICE_ID") {
    throw new TicketSupportSetupError("Review the baseline, identity and external mapping; set all four authorization acknowledgements");
  }
  const root = value(environment, "TICKET_BOT_ROOT");
  const knowledgeRoot = knowledgePath(environment);
  const guildId = value(environment, "TEST_TICKET_GUILD_ID");
  const allowlist = environment.SHADOW_TICKET_CHANNEL_IDS?.trim();
  const channelIds = shadow ? (allowlist ? allowlist.split(",").map(id => id.trim()) : [])
    : [value(environment, "TEST_TICKET_CHANNEL_ID")];
  const categoryList = shadow ? environment.SHADOW_AUTO_ADMIT_CATEGORY_IDS?.trim() : undefined;
  const autoAdmitCategoryIds = categoryList ? categoryList.split(",").map(id => id.trim()) : [];
  const staffList = environment.TICKET_STAFF_USER_IDS?.trim();
  const staffRoleList = environment.TICKET_STAFF_ROLE_IDS?.trim();
  const staff = staffList ? staffList.split(",").map(id => id.trim()) : [];
  const staffRoleIds = staffRoleList ? staffRoleList.split(",").map(id => id.trim()) : [];
  if (!staff.length && !staffRoleIds.length) {
    throw new TicketSupportSetupError("Set TICKET_STAFF_USER_IDS or TICKET_STAFF_ROLE_IDS");
  }
  if (staffRoleIds.includes(guildId)) {
    throw new TicketSupportSetupError("TICKET_STAFF_ROLE_IDS must exclude @everyone");
  }
  const auditChannelId = environment.TICKET_AUDIT_CHANNEL_ID;
  if (auditChannelId && (!isCanonicalDiscordSnowflake(auditChannelId) ||
      channelIds.includes(auditChannelId) || environment.TICKET_AUDIT_REVIEW_ACK !== "I_HAVE_REVIEWED_STAFF_ONLY_CHANNEL")) {
    throw new TicketSupportSetupError("Audit requires a separate canonical channel ID and staff-only review acknowledgement");
  }
  if (![guildId, ...channelIds, ...autoAdmitCategoryIds, ...staff, ...staffRoleIds].every(isCanonicalDiscordSnowflake)) {
    throw new TicketSupportSetupError("Ticket, category and staff IDs must be canonical snowflake strings");
  }
  const port = corePort(environment);
  const humanIdleMs = environment.TICKET_HUMAN_IDLE_MS ?? String(DEFAULT_HUMAN_IDLE_MS);
  if (!/^[0-9]+$/.test(humanIdleMs) || !Number.isSafeInteger(Number(humanIdleMs)) ||
      Number(humanIdleMs) < 5_000 || Number(humanIdleMs) > 86_400_000) {
    throw new TicketSupportSetupError("TICKET_HUMAN_IDLE_MS must be an integer from 5000 to 86400000");
  }
  try {
    const { support, tokens } = prepareProviders(environment, fetchImpl, shadow);
    const runner = shadow ? undefined : createOpenClawTicketRunner(value(environment, "OPENCLAW_BASE_URL"), value(environment, "OPENCLAW_GATEWAY_TOKEN"), fetchImpl);
    return {
      root, knowledgeRoot, guildId, channelIds: new Set(channelIds), autoAdmitCategoryIds: new Set(autoAdmitCategoryIds),
      auditChannelId, staff: new Set(staff), staffRoleIds: new Set(staffRoleIds),
      port, humanIdleMs: Number(humanIdleMs), support, tokens, runner
    };
  } catch (error: unknown) {
    if (error instanceof TicketSupportSetupError) throw error;
    throw new TicketSupportSetupError("Invalid provider, context key or OpenClaw configuration");
  }
}
