import { resolve } from "node:path";
import { isCanonicalDiscordSnowflake } from "@support-ai-agent/contracts";
import type { DeliveryMode } from "@support-ai-agent/store";
import {
  VerifiedWhmcsCustomerResolver, WhmcsAccountReader, WhmcsCustomerIdentityResolver, WhmcsHostingServiceProvider, WhmcsInvoicePermissionError, WhmcsInvoiceProvider,
  WhmcsOrderDesk
} from "@support-ai-agent/whmcs";
import { PterodactylGameServerProvider } from "@support-ai-agent/pterodactyl";
import { HostingSupportService } from "../../apps/support-core/dist/src/services/hosting-support-service.js";
import { InvoicePermissionDeniedError } from "../../apps/support-core/dist/src/domain/errors.js";
import type { DiscordAgentConfig } from "./discord-agent.js";
import { supportKnowledgeRoot } from "./knowledge-setup.js";
import { TICKET_BOT_ID } from "./ticket-support-setup.js";

export class AgentSetupError extends Error {
  constructor(message: string) { super(message); this.name = "AgentSetupError"; }
}

type Environment = Readonly<Record<string, string | undefined>>;

function required(env: Environment, ...names: string[]): string {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value && !value.startsWith("REPLACE_")) return value;
  }
  throw new AgentSetupError(`必須設定 ${names[0]}`);
}
function snowflake(env: Environment, ...names: string[]): string {
  const value = required(env, ...names);
  if (!isCanonicalDiscordSnowflake(value)) throw new AgentSetupError(`${names[0]} 不是有效的 Discord ID`);
  return value;
}
function optionalSnowflake(env: Environment, name: string): string | undefined {
  const value = env[name]?.trim();
  if (!value) return undefined;
  if (!isCanonicalDiscordSnowflake(value)) throw new AgentSetupError(`${name} 不是有效的 Discord ID`);
  return value;
}

/** 管理群分頻道（沒設定的類別發到 AGENT_MANAGEMENT_CHANNEL_ID）。 */
const STAFF_CHANNEL_ENV = {
  knowledge: "AGENT_KNOWLEDGE_CHANNEL_ID", ask: "AGENT_ASK_CHANNEL_ID", approval: "AGENT_APPROVAL_CHANNEL_ID",
  relayLog: "AGENT_RELAY_LOG_CHANNEL_ID", actionLog: "AGENT_ACTION_LOG_CHANNEL_ID", order: "ORDER_REVIEW_CHANNEL_ID"
} as const;

function snowflakes(env: Environment, ...names: string[]): Set<string> {
  const raw = names.map(name => env[name]?.trim()).find(Boolean);
  const ids = raw ? raw.split(",").map(id => id.trim()).filter(Boolean) : [];
  if (!ids.every(isCanonicalDiscordSnowflake)) throw new AgentSetupError(`${names[0]} 含有無效的 Discord ID`);
  return new Set(ids);
}

export function deliveryMode(env: Environment): DeliveryMode {
  const mode = (env.AGENT_DELIVERY_MODE ?? "test").trim();
  if (mode !== "test" && mode !== "live") throw new AgentSetupError("AGENT_DELIVERY_MODE 必須是 test 或 live");
  return mode;
}

/** 讀取 Discord 介接設定。沿用既有的變數名稱以便原部署直接切換。 */
export function loadAgentDiscordConfig(env: Environment): DiscordAgentConfig & { botToken: string } {
  const guildId = snowflake(env, "AGENT_GUILD_ID", "TEST_TICKET_GUILD_ID");
  const categoryIds = snowflakes(env, "AGENT_TICKET_CATEGORY_IDS", "SHADOW_AUTO_ADMIT_CATEGORY_IDS");
  if (!categoryIds.size) throw new AgentSetupError("必須設定 AGENT_TICKET_CATEGORY_IDS（客服單分類 ID）");
  const staffRoleIds = snowflakes(env, "TICKET_STAFF_ROLE_IDS");
  if (staffRoleIds.has(guildId)) throw new AgentSetupError("TICKET_STAFF_ROLE_IDS 不能包含 @everyone");
  const mode = deliveryMode(env);
  let whmcsServicePage: URL | null = null;
  if (env.WHMCS_BASE_URL) {
    const base = new URL(env.WHMCS_BASE_URL);
    base.pathname = base.pathname.replace(/\/+$/u, "") + "/";
    whmcsServicePage = new URL("admin/clientsservices.php", base);
  }
  return {
    botToken: required(env, "AGENT_DISCORD_BOT_TOKEN", "TEACHING_DISCORD_BOT_TOKEN"),
    guildId, categoryIds, staffRoleIds, mode,
    managementChannelId: snowflake(env, "AGENT_MANAGEMENT_CHANNEL_ID", "TEACHING_DISCORD_CHANNEL_ID"),
    staffChannels: Object.fromEntries(Object.entries(STAFF_CHANNEL_ENV)
      .map(([kind, name]) => [kind, optionalSnowflake(env, name)]).filter(([, id]) => id)) as Partial<Record<keyof typeof STAFF_CHANNEL_ENV, string>>,
    adminRoleId: snowflake(env, "AGENT_ADMIN_ROLE_ID", "TEACHING_DISCORD_ADMIN_ROLE_ID"),
    ownerUserId: snowflake(env, "AGENT_OWNER_USER_ID", "TEACHING_OWNER_USER_ID"),
    ticketBotId: env.AGENT_TICKET_BOT_ID?.trim() || TICKET_BOT_ID,
    liveCategoryIds: snowflakes(env, "AGENT_LIVE_CATEGORY_IDS"),
    whmcsServicePage,
    modelLabel: env.MODEL_ID?.trim() || "gpt"
  };
}

/**
 * WHMCS 與 Pterodactyl 介接器。只有正式模式且 AGENT_ALLOW_SERVER_ACTIONS=true 時，
 * Panel 介面才允許非 GET 請求；否則所有寫入在網路層就被擋下。
 */
export function prepareAgentProviders(env: Environment, fetchImpl: typeof fetch = fetch) {
  const whmcs = { baseUrl: required(env, "WHMCS_BASE_URL"), apiIdentifier: required(env, "WHMCS_API_IDENTIFIER"), apiSecret: required(env, "WHMCS_API_SECRET") };
  const identities = new VerifiedWhmcsCustomerResolver(new WhmcsCustomerIdentityResolver(whmcs, fetchImpl), whmcs, fetchImpl);
  const allowWrites = deliveryMode(env) === "live" && env.AGENT_ALLOW_SERVER_ACTIONS === "true";
  const panelFetch: typeof fetch = (url, init) => {
    if (!allowWrites && (init?.method ?? "GET") !== "GET") return Promise.reject(new AgentSetupError("伺服器寫入操作未啟用"));
    return fetchImpl(url, init);
  };
  const pterodactyl = new PterodactylGameServerProvider({ baseUrl: required(env, "PTERODACTYL_BASE_URL"),
    applicationApiKey: required(env, "PTERODACTYL_APPLICATION_API_KEY"), clientApiKey: required(env, "PTERODACTYL_CLIENT_API_KEY"),
    externalIdStrategy: "whmcs-service-id" }, panelFetch);
  const invoices = new WhmcsInvoiceProvider(whmcs, identities, fetchImpl);
  const accounts = new WhmcsAccountReader(whmcs, fetchImpl);
  const support = new HostingSupportService({
    identityResolver: identities,
    hostingServices: new WhmcsHostingServiceProvider(whmcs, identities, fetchImpl),
    invoices: {
      async find(ref, actor) {
        try { return await invoices.find(ref, actor); }
        catch (error) {
          if (error instanceof WhmcsInvoicePermissionError) throw new InvoicePermissionDeniedError();
          throw error;
        }
      }
    },
    gameServers: pterodactyl, gameServerFiles: pterodactyl, logs: pterodactyl, gameServerQueries: pterodactyl,
    accounts,
    // 審核訂單與伺服器寫入一樣，只有正式模式且明確允許時才接上。
    ...(allowWrites ? { gameServerMutations: pterodactyl, orderReview: accounts } : {})
  });
  // 訂單全自動審核的 WHMCS 介接；是否接受、寄信由 ORDER_REVIEW_MODE 與 allowWrites 決定（scripts/lib/order-review.ts）。
  const orderDesk = new WhmcsOrderDesk(whmcs, fetchImpl);
  return { support, allowWrites, accounts, orderDesk };
}

/** 訂單審核模式（ORDER_REVIEW_MODE）：off（預設）、suggest（只建議）、auto（自動接受）。 */
export function orderReviewMode(env: Environment): "off" | "suggest" | "auto" {
  const value = env.ORDER_REVIEW_MODE?.trim() || "off";
  if (value === "off" || value === "suggest" || value === "auto") return value;
  throw new AgentSetupError("ORDER_REVIEW_MODE 只能是 off、suggest 或 auto");
}

export function agentPaths(env: Environment) {
  let knowledgeRoot: string | null = null;
  try { knowledgeRoot = supportKnowledgeRoot(env); } catch { knowledgeRoot = null; }
  return { dbPath: resolve(env.AGENT_DB_PATH || ".agent-data/agent.db"), knowledgeRoot };
}
