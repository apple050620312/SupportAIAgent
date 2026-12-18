import { once } from "node:events";
import { resolve } from "node:path";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import {
  CombinedRetriever, KnowledgeLearner, LearnedKnowledgeRetriever, SupportAgent, TicketCoordinator, createActionReviewer, createAgentModel, createCloseJudge, createNoticeWriter, createOrderJudge, createKnowledgeJudge, createGroundingChecker, discordImageLoader,
  type Embedder, type KnowledgeRetriever, createImageDescriber, describeImages, loadProcedures, recordEmbeddingUsage, setUsageSink, withUsageScope } from "@support-ai-agent/agent";
import { AgentStore, type TicketRecord, type TicketState } from "@support-ai-agent/store";
import { OpenAIEmbeddings } from "../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { AgentSetupError, agentPaths, demoServiceConfig, loadAgentDiscordConfig, orderReviewMode, prepareAgentProviders } from "./lib/agent-setup.js";
import { coreActionExecutor, validateActionParams, customerToolsFor, docsRetriever, loadDocPages, publicFailure, setFailureLogger } from "./lib/agent-services.js";
import { DiscordAgentAdapter } from "./lib/discord-agent.js";
import { attachPublicAgent } from "./lib/public-agent.js";
import { createStatusBoard, statusChannels } from "./lib/service-status.js";
import { HealthMonitor } from "./lib/health-alerts.js";
import { DEFAULT_REPLY_TRACK_DAYS, ReplyCleanup } from "./lib/reply-cleanup.js";
import { loadTicketKnowledge } from "./lib/ticket-support-setup.js";
import { attachConsole } from "./lib/console-commands.js";
import { OrderReviewRunner } from "./lib/order-review.js";
import { OrderReviewService } from "../apps/support-core/dist/src/services/order-review-service.js";

// 推理模型不支援 temperature，AI SDK 每次呼叫都會警告；這不影響結果，關掉以免洗版。
(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;

/** 服務異常偵測：log 事件同時交給它（adapter 準備好之後才會真的發警示）。 */
let health: HealthMonitor | null = null;

function log(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), ...event }));
  try { health?.observe(event); } catch { /* 偵測失敗不影響 log */ }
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
  // 公開的方案價格：經 Support Core，不需客戶身分（客服單與公開頻道共用）。
  // 模型用量統計（2026-12-18）：每次呼叫模型與嵌入向量都記到 model_usage，/ai 客服指標顯示花費。
  setUsageSink(record => store.recordUsage(record));
  OpenAIEmbeddings.onUsage = (model, tokens) => recordEmbeddingUsage(model, tokens);
  const productCatalog = (keyword: string | undefined) => support.listProducts(keyword);
  const docPages = docs ? await loadDocPages(resolve(env.KB_INDEX_PATH || ".kb-index/passages.json")).catch(() => []) : [];
  // 內部作業流程（例如模組包安裝），給 read_procedure 工具。
  const procedures = await loadProcedures().catch(() => []);

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessageTyping],
    partials: [Partials.Message, Partials.Channel]
  });
  client.on(Events.Error, error => log({ event: "gateway_error", error: error.message }));


  const learner: KnowledgeLearner = new KnowledgeLearner({ store, model: learningModel, ...(embedder ? { embedder } : {}), judge: createKnowledgeJudge(learningModel),
    notify: (entry): Promise<string | undefined> => adapter.notifyLearned(entry) });
  // 公告與即時狀態頻道（2026-12-18）：客服單看得到客戶公告，公開頻道看不到。
  const statusBoard = createStatusBoard(client, statusChannels(env), log);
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
    agent: new SupportAgent({ model, grounding: createGroundingChecker(groundingModel), images: imageLoader, describer, docPages, productCatalog, procedures }),
    statusBoard,
    describeImages: (urls, context, signal) => withUsageScope({ purpose: "image" }, () => describeImages(urls, context, imageLoader, describer, signal)),
    delivery: adapter.delivery(),
    staff: staffChannel,
    ...(allowWrites ? { executor: coreActionExecutor(support) } : {}),
    // 交給 AI 審核模式的審核模型（REVIEW_MODEL_ID → JUDGE_MODEL_ID → 學習用模型）。
    reviewer: createActionReviewer(env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID ? createAgentModel(env, { modelId: (env.REVIEW_MODEL_ID || env.JUDGE_MODEL_ID)! }) : learningModel),
    validateAction: validateActionParams,
    serverChannels: () => adapter.channelDirectory(),
    // 結單：AI 判斷能關就請開單機器人請求關閉；AGENT_AUTO_CLOSE=false 可關閉這個功能。
    ...(env.AGENT_AUTO_CLOSE === "false" ? {} : { closeJudge: createCloseJudge(closeModel) }),
    noticeWriter: createNoticeWriter(model),
    tools: ticket => Promise.resolve(support.resolveCustomer({ actor: { discordUserId: ticket.customerId }, correlationId: "agent-identity" }))
      .then(() => ({ tools: customerToolsFor(ticket, support, store, (changed, from, to, quote) => staffChannel.permissionChanged!(changed, from, to, quote)) }))
      .catch((error: unknown) => ({ tools: null, unavailableReason: publicFailure(error).publicMessage })),
    ...(env.AGENT_TICKET_GREETING === "false" ? {} : { greet: true }),
    quietMs: Number(env.AGENT_QUIET_MS ?? 8_000),
    // 真人接手後客戶等多久沒人回由 AI 接回（分鐘，0 表示不自動接回）。
    humanIdleMs: Number(env.AGENT_HUMAN_IDLE_MINUTES ?? 30) * 60_000,
    staffQuietMs: Number(env.AGENT_STAFF_QUIET_MINUTES ?? 5) * 60_000
  });
  adapter.bind(coordinator);
  // 服務異常警示（2026-12-18）：上游或排程連續失敗時在操作紀錄頻道提及訂單審核身分組，恢復時通知；AGENT_HEALTH_ALERTS=false 關閉。
  if (env.AGENT_HEALTH_ALERTS !== "false") {
    health = new HealthMonitor(alert => adapter.healthAlert(alert));
    const healthTimer = setInterval(() => health?.check(), 60_000);
    healthTimer.unref();
  }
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
  const orderService = new OrderReviewService(orderDesk, ((judge) => (input: Parameters<typeof judge>[0], signal?: AbortSignal) => withUsageScope({ purpose: "order_review" }, () => judge(input, signal)))(createOrderJudge(reviewModel)), { moduleOf: name => orderDesk.moduleOf(name),
    manualProductIds: new Set((env.ORDER_MANUAL_PRODUCT_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean)) });
  const detachConsole = attachConsole(accounts, log, process.stdin, orderService, statusBoard, {
    revoke: id => {
      const entry = store.decideKnowledge(id, ["active"], "revoked", "owner-console");
      if (entry) store.logEvent("knowledge_revoked", null, { knowledgeId: id, via: "console" });
      return entry ? { title: entry.title } : null;
    }
  });
  let orderTimer: NodeJS.Timeout | undefined;
  let runner: OrderReviewRunner | undefined;
  if (orderMode !== "off") {
    runner = new OrderReviewRunner({ service: orderService, store, notifier: adapter.orderNotifier(), log, mode: orderMode, allowWrites,
      emailTemplate: env.ORDER_PROFILE_EMAIL_TEMPLATE?.trim() || null,
      maxAgeDays: Math.max(1, Number.parseInt(env.ORDER_REVIEW_MAX_AGE_DAYS ?? "30", 10) || 30) });
    const orders = runner;
    adapter.setOrderActions({ accept: (orderId, staffId) => orders.acceptByStaff(orderId, staffId), sendProfileEmail: (orderId, staffId) => orders.sendProfileEmail(orderId, staffId) });
    const orderSweep = (startup = false) => {
      orders.sweep().then(result => { if (startup || result.reviewed || result.outcomes) log({ event: "order_review_sweep", mode: orderMode, startup, ...result }); })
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
  const publicAgent = await attachPublicAgent(client, env, { store, model, groundingModel, knowledge, support, adapter, log, learner, describer, docPages, productCatalog, procedures, statusBoard })
    .catch(error => { log({ event: "public_agent_failed", error: error instanceof Error ? error.message : String(error) }); return undefined; });

  // /ai 調試指令（2026-12-16 擁有者要求）：結果只有下指令的客服看得到。
  const adminAgent = new SupportAgent({ model, grounding: createGroundingChecker(groundingModel), maxSteps: 8, timeoutMs: 180_000, docPages, productCatalog });
  adapter.setAdminTools({
    status: () => {
      const tickets = (state: TicketState) => store.listTickets([state]).length;
      const usage = store.toolUsage(Date.now() - 3_600_000);
      const failing = usage.tools.filter(tool => tool.failures).map(tool => `\`${tool.name}\` ${tool.failures}/${tool.calls}`).join("、") || "沒有";
      const up = Math.floor(process.uptime());
      return Promise.resolve([
        `版本：\`${env.AGENT_DEPLOY_ID ?? "未知"}\`・已運作 ${Math.floor(up / 3600)} 小時 ${Math.floor(up % 3600 / 60)} 分`,
        `模式：${config.mode === "live" ? "正式" : "測試"}・伺服器寫入：${allowWrites ? "開" : "關"}・訂單審核：${orderMode}・公開頻道：${publicAgent ? "開" : "關"}`,
        `模型：${env.MODEL_PROVIDER ?? "sub2api"}／\`${env.MODEL_ID ?? "預設"}\`（推理 ${env.MODEL_REASONING_EFFORT ?? "medium"}）`,
        `知識：生效 ${store.activeKnowledge().length}、待批准 ${store.listKnowledge("pending_owner", 5_000).length}・官方文件 ${docs ? "有" : "無"}・嵌入向量 ${embedder ? "有" : "無"}`,
        `客服單：AI 處理中 ${tickets("AI_ACTIVE")}、等真人 ${tickets("WAITING_STAFF")}、等核准 ${tickets("WAITING_APPROVAL")}、真人接手 ${tickets("HUMAN")}・等待中的提問 ${store.allOpenRelays().length}`,
        `最近一小時：${usage.turns} 輪、${usage.calls} 次工具呼叫・失敗：${failing}`
      ].join("\n"));
    },
    searchKnowledge: async query => {
      const results = await knowledge.search(query, 8, AbortSignal.timeout(60_000));
      if (!results.length) return "沒有找到相關資料。";
      const origin = { docs: "官方文件", case: "過往案例", learned: "學到的規定" } as Record<string, string>;
      return results.map((passage, index) => `**${index + 1}. ${origin[passage.origin] ?? passage.origin}｜${passage.title}**（分數 ${passage.score.toFixed(3)}${passage.date ? `，${passage.date}` : ""}）\n${passage.text.replace(/\s+/gu, " ").slice(0, 220)}\n-# ${passage.ref}`).join("\n");
    },
    askAi: async question => {
      const now = Date.now();
      const ticket: TicketRecord = { channelId: "admin-test", guildId: config.guildId, customerId: "admin-test", categoryId: null, categoryLabel: null, state: "AI_ACTIVE",
        revision: 0, mode: "test", serviceRef: null, serviceLabel: null, reviewThreadId: null, permissionMode: null, closeRequestedAt: null, closeReminders: 0,
        closeRemindedAt: null, createdAt: now, updatedAt: now };
      const used: string[] = [];
      const result = await adminAgent.run({ ticket, tools: null, knowledge, signal: AbortSignal.timeout(180_000),
        transcript: [{ id: "q", channelId: "admin-test", role: "customer", authorId: null, content: question, createdAt: now, delivered: true }],
        channelGuidance: "這是管理員在測試你的回答，沒有真實客戶，也查不到任何帳戶或伺服器；照平常回覆客戶的方式回答。",
        onToolProgress: event => { if (event.status !== "running") used.push(`${event.name}${event.status === "failed" ? "（失敗）" : ""}`); } });
      const decision = result.decision;
      const answer = decision.type === "reply" ? decision.text
        : decision.type === "ask_staff" ? `（AI 會先告訴客戶：${decision.customerNotice}）\n（然後問真人：${decision.question}）`
        : `（AI 會請求伺服器操作或授權：${JSON.stringify(decision).slice(0, 400)}）`;
      const tools = used.filter(name => !/^(reply_to_customer|ask_staff|request_server_action|request_server_access)/u.test(name));
      return `${answer}\n\n-# 用到的工具：${tools.join("、") || "沒有"}・依據：${result.passages.map(passage => passage.title).slice(0, 5).join("、") || "沒有"}${result.rewrites ? `・重寫 ${result.rewrites} 次` : ""}`;
    },
    orders: async (action, orderId) => {
      if (action === "pending") {
        const pending = await orderService.pendingOrders();
        return pending.length ? pending.map(order => `- #${order.orderId}（${order.number ?? "—"}）${order.date ?? ""} ${order.amount ?? ""}・${order.paymentStatus ?? "?"}・${order.items.map(item => item.name ?? "?").join("、")}`).join("\n") : "沒有待審訂單。";
      }
      if (action === "review") {
        const review = await orderService.review(orderId!, AbortSignal.timeout(90_000));
        return [`#${review.orderId}：**${review.verdict}**${review.issue ? `（${review.issue}）` : ""}`, ...review.reasons.map(reason => `- ${reason}`), "-# 試算而已：沒有接受訂單、沒有寄信、沒有貼卡。"].join("\n");
      }
      if (!runner) return "訂單巡查沒有啟用（ORDER_REVIEW_MODE=off）。";
      const swept = await runner.sweep();
      return `巡查完成：審核 ${swept.reviewed} 張、自動接受 ${swept.accepted} 張、處理結果 ${swept.outcomes} 筆。`;
    },
    sweep: async target => {
      const started = Date.now();
      if (target === "close") await coordinator.sweepClosable();
      else { await coordinator.remindStaleQuestions(); await coordinator.resumeIdleHuman(); }
      return `${target === "close" ? "結單巡查" : "提問提醒與真人閒置檢查"}完成（${Date.now() - started} 毫秒）。結果請看客服單或管理頻道。`;
    }
  });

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
