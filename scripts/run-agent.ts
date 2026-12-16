import { once } from "node:events";
import { resolve } from "node:path";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import {
  CombinedRetriever, KnowledgeLearner, LearnedKnowledgeRetriever, SupportAgent, TicketCoordinator, createActionReviewer, createAgentModel, createCloseJudge, createOrderJudge, createKnowledgeJudge, createGroundingChecker, discordImageLoader,
  type Embedder, type KnowledgeRetriever, createImageDescriber, describeImages } from "@support-ai-agent/agent";
import { AgentStore, type TicketRecord } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { AgentSetupError, agentPaths, demoServiceConfig, loadAgentDiscordConfig, orderReviewMode, prepareAgentProviders } from "./lib/agent-setup.js";
import { coreActionExecutor, validateActionParams, customerToolsFor, docsRetriever, loadDocPages, publicFailure, setFailureLogger, ticketGreetingFor } from "./lib/agent-services.js";
import { DiscordAgentAdapter } from "./lib/discord-agent.js";
import { attachPublicAgent } from "./lib/public-agent.js";
import { DEFAULT_REPLY_TRACK_DAYS, ReplyCleanup } from "./lib/reply-cleanup.js";
import { loadTicketKnowledge } from "./lib/ticket-support-setup.js";
import { attachConsole } from "./lib/console-commands.js";
import { OrderReviewRunner } from "./lib/order-review.js";
import { OrderReviewService } from "../apps/support-core/dist/src/services/order-review-service.js";

// 推理模型不支援 temperature，AI SDK 每次呼叫都會警告；這不影響結果，關掉以免洗版。
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
}

/** 組合並啟動自主客服代理（ADR 0010）。 */
export async function startAgent(env: NodeJS.ProcessEnv) {
  const config = loadAgentDiscordConfig(env);
  setFailureLogger(log);
  const { support, allowWrites, accounts, orderDesk } = prepareAgentProviders(env);
  const orderMode = orderReviewMode(env);
  const paths = agentPaths(env);
  const store = new AgentStore(paths.dbPath);
  const model = createAgentModel(env);
  const learningModel = env.LEARNING_MODEL_ID ? createAgentModel(env, { modelId: env.LEARNING_MODEL_ID }) : model;
  // 每種工作都可以單獨指定模型（見 .env.agent.example 的模型分工）；沒設定的照原本的後備順序。
  const modelFor = (id: string | undefined, fallback: typeof model) => id ? createAgentModel(env, { modelId: id }) : fallback;
  const groundingModel = modelFor(env.GROUNDING_MODEL_ID, learningModel);
  const closeModel = modelFor(env.CLOSE_JUDGE_MODEL_ID, learningModel);
  let embedder: Embedder | undefined;
  if (env.EMBEDDING_PROVIDER === "openai" && env.OPENAI_API_KEY) {
    const embeddings = new OpenAIEmbeddings(env);
    embedder = { embed: (texts, signal) => embeddings.embed([...texts], signal) };
  }
  let docs: KnowledgeRetriever | undefined;
  if (paths.knowledgeRoot) {
    try { docs = docsRetriever(await loadTicketKnowledge(paths.knowledgeRoot, env)); }
    catch { log({ event: "startup_warning", message: "文件知識庫無法載入，代理只使用學到的知識" }); }
  }
  const knowledge = new CombinedRetriever(docs, new LearnedKnowledgeRetriever(store, embedder));
  const docPages = docs ? await loadDocPages(resolve(env.KB_INDEX_PATH || ".kb-index/passages.json")).catch(() => []) : [];

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers],
    partials: [Partials.Message, Partials.Channel]
  });
  client.on(Events.Error, error => log({ event: "gateway_error", error: error.message }));


  const learner: KnowledgeLearner = new KnowledgeLearner({ store, model: learningModel, ...(embedder ? { embedder } : {}), judge: createKnowledgeJudge(learningModel),
    notify: (entry): Promise<string | undefined> => adapter.notifyLearned(entry) });
  const adapter: DiscordAgentAdapter = new DiscordAgentAdapter(client, config, store, log, async (text, userId) => {
    const extraction = await learner.extract(text, "客服人員直接教 AI 的規定或做法。整理成一筆知識（通常是 fact）。");
    if (!extraction) return null;
    // 擁有者親自教的內容直接生效；其他客服教的敏感內容仍待擁有者批准。
    return learner.save(userId === config.ownerUserId ? { ...extraction, sensitive: false } : extraction, "owner", null);
  });
  // 看圖說明：IMAGE_MODEL_ID → 學習用模型；同一張圖依內容雜湊只看一次。
  const describer = createImageDescriber(env.IMAGE_MODEL_ID ? createAgentModel(env, { modelId: env.IMAGE_MODEL_ID }) : learningModel, store, "ticket");
  const imageLoader = discordImageLoader();
  const staffChannel = adapter.staffChannel();
  const coordinator = new TicketCoordinator({
    store, knowledge, learner, log,
    agent: new SupportAgent({ model, grounding: createGroundingChecker(groundingModel), images: imageLoader, describer, docPages }),
    describeImages: (urls, context, signal) => describeImages(urls, context, imageLoader, describer, signal),
    delivery: adapter.delivery(),
    staff: staffChannel,
    ...(allowWrites ? { executor: coreActionExecutor(support) } : {}),
    // 交給 AI 審核模式的審核模型（REVIEW_MODEL_ID → JUDGE_MODEL_ID → 學習用模型）。
    reviewer: createActionReviewer(env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID ? createAgentModel(env, { modelId: (env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID)! }) : learningModel),
    validateAction: validateActionParams,
    serverChannels: () => adapter.channelDirectory(),
    // 結單：AI 判斷能關就請開單機器人請求關閉；AGENT_AUTO_CLOSE=false 可關閉這個功能。
    ...(env.AGENT_AUTO_CLOSE === "false" ? {} : { closeJudge: createCloseJudge(closeModel) }),
    tools: ticket => Promise.resolve(support.resolveCustomer({ actor: { discordUserId: ticket.customerId }, correlationId: "agent-identity" }))
      .then(() => ({ tools: customerToolsFor(ticket, support, store, (changed, from, to, quote) => staffChannel.permissionChanged!(changed, from, to, quote)) }))
      .catch((error: unknown) => ({ tools: null, unavailableReason: publicFailure(error).publicMessage })),
    ...(env.AGENT_TICKET_GREETING === "false" ? {} : { greeting: (ticket: TicketRecord, displayName?: string) => ticketGreetingFor(ticket, support, displayName) }),
    quietMs: Number(env.AGENT_QUIET_MS ?? 8_000),
    // 真人接手後客戶等多久沒人回由 AI 接回（分鐘，0 表示不自動接回）。
    humanIdleMs: Number(env.AGENT_HUMAN_IDLE_MINUTES ?? 30) * 60_000
  });
  adapter.bind(coordinator);
  const detach = adapter.attach();
  // 客戶刪掉訊息時，AI 對它的回覆也跟著刪；追蹤天數 AGENT_REPLY_TRACK_DAYS（預設 7 天，0 關閉）。
  const trackDays = Number(env.AGENT_REPLY_TRACK_DAYS ?? DEFAULT_REPLY_TRACK_DAYS);
  const cleanup = trackDays > 0 ? new ReplyCleanup(client, store, log, trackDays) : undefined;
  const detachCleanup = cleanup?.attach();

  const ready = once(client, Events.ClientReady, { signal: AbortSignal.timeout(30_000) });
  await client.login(config.botToken);
  await ready;
  if (!client.isReady()) throw new AgentSetupError("Discord 連線未就緒");
  // 演示用服務還開著時每次啟動都提醒（演示完要移除 DEMO_SERVICE_* 環境變數）。
  const demo = demoServiceConfig(env);
  if (demo) log({ event: "demo_service_enabled", externalId: demo.externalId });
  log({ event: "agent_ready", mode: config.mode, liveCategories: [...config.liveCategoryIds], serverActions: allowWrites,
    docs: !!docs, embeddings: !!embedder, knowledge: store.activeKnowledge().length });
  // 斜線指令需要 bot 邀請時含 applications.commands 範圍；失敗不影響客服單處理。
  await adapter.registerCommands().catch(error => log({ event: "commands_register_failed", error: error instanceof Error ? error.message : String(error),
    hint: "請用含 applications.commands 範圍的邀請連結重新授權 bot" }));
  // WHMCS API 角色開放了哪些動作（只用不存在的 ID 檢查，不讀客戶資料）。
  // 主控台除錯指令（WHMCS 只有 panel 打得到；唯讀、不含個資，見 scripts/lib/console-commands.ts）。
  // 訂單全自動審核（ORDER_REVIEW_MODE；2026-12-15 擁有者決定，先用 suggest 統計一致率再切 auto）。
  const reviewModel = env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID ? createAgentModel(env, { modelId: (env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID)! }) : learningModel;
  const orderService = new OrderReviewService(orderDesk, createOrderJudge(reviewModel), { moduleOf: name => orderDesk.moduleOf(name),
    manualProductIds: new Set((env.ORDER_MANUAL_PRODUCT_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean)) });
  const detachConsole = attachConsole(accounts, log, process.stdin, orderService);
  let orderTimer: NodeJS.Timeout | undefined;
  if (orderMode !== "off") {
    const runner = new OrderReviewRunner({ service: orderService, store, notifier: adapter.orderNotifier(), log, mode: orderMode, allowWrites,
      emailTemplate: env.ORDER_PROFILE_EMAIL_TEMPLATE?.trim() || null,
      maxAgeDays: Math.max(1, Number.parseInt(env.ORDER_REVIEW_MAX_AGE_DAYS ?? "30", 10) || 30) });
    adapter.setOrderActions({ accept: (orderId, staffId) => runner.acceptByStaff(orderId, staffId), sendProfileEmail: (orderId, staffId) => runner.sendProfileEmail(orderId, staffId) });
    const orderSweep = (startup = false) => {
      runner.sweep().then(result => { if (startup || result.reviewed || result.outcomes) log({ event: "order_review_sweep", mode: orderMode, startup, ...result }); })
        .catch(error => log({ event: "order_review_sweep_failed", error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
    };
    orderSweep(true);
    const minutes = Math.max(1, Number.parseInt(env.ORDER_REVIEW_INTERVAL_MINUTES ?? "5", 10) || 5);
    orderTimer = setInterval(() => orderSweep(), minutes * 60_000);
    orderTimer.unref();
  }
  void accounts.permissionReport().then(report => log({ event: "whmcs_permissions", ...report }))
    .catch(error => log({ event: "whmcs_permissions_failed", error: error instanceof Error ? error.message : String(error) }));
  await adapter.scan().catch(error => log({ event: "scan_failed", error: error instanceof Error ? error.message : String(error) }));
  // 補查離線期間被刪掉的訊息（背景執行，不擋啟動）。
  void cleanup?.reconcile().then(result => log({ event: "reply_cleanup_reconciled", ...result }))
    .catch(error => log({ event: "reply_cleanup_failed", error: error instanceof Error ? error.message : String(error) }));
  // 每分鐘檢查太久沒人回答的提問，提醒管理頻道。啟動時先跑一次，不等第一個週期。
  const remind = () => {
    coordinator.remindStaleQuestions().catch(error => log({ event: "remind_failed", error: error instanceof Error ? error.message : String(error) }));
    coordinator.resumeIdleHuman().catch(error => log({ event: "human_idle_failed", error: error instanceof Error ? error.message : String(error) }));
  };
  remind();
  const reminder = setInterval(remind, 60_000);
  reminder.unref();
  // 每 10 分鐘巡查閒置與等待關閉的客服單（請求關閉、每天提醒、3 天沒回應直接關閉）；啟動時先巡查一次。
  const sweep = (startup = false) => {
    const started = Date.now();
    coordinator.sweepClosable().then(() => { if (startup) log({ event: "close_sweep_done", startup, ms: Date.now() - started }); })
      .catch(error => log({ event: "close_sweep_failed", error: error instanceof Error ? error.message : String(error) }));
  };
  sweep(true);
  const closer = setInterval(() => sweep(), 10 * 60_000);
  closer.unref();
  const publicAgent = await attachPublicAgent(client, env, { store, model, groundingModel, knowledge, support, adapter, log, learner, describer, docPages })
    .catch(error => { log({ event: "public_agent_failed", error: error instanceof Error ? error.message : String(error) }); return undefined; });

  return async () => {
    clearInterval(reminder);
    clearInterval(closer);
    publicAgent?.();
    detachCleanup?.();
    detachConsole();
    clearInterval(orderTimer);
    detach();
    coordinator.dispose();
    await client.destroy();
    store.close();
  };
}

if (import.meta.main) {
  // 優先讀 .env.agent；沒有時沿用舊部署的 .env.ticket-support；都沒有就只用環境變數。
  for (const file of [".env.agent", ".env.ticket-support"]) {
    try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
  }
  try {
    const close = await startAgent(process.env);
    const shutdown = () => { void close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    console.error(error instanceof AgentSetupError ? error.message : `代理啟動失敗：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
