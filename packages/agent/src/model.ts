import { APICallError, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

const DEFAULT_MODEL = "gpt-6-luna";
const EFFORTS = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;
type Effort = typeof EFFORTS[number];

/** 模型供應商與型號由環境設定（MODEL_PROVIDER、MODEL_ID、MODEL_REASONING_EFFORT），不寫死。 */
export function resolveModelConfig(env: NodeJS.ProcessEnv = process.env) {
  const modelId = env.MODEL_ID || env.AGENT_LIVE_MODEL_ID || DEFAULT_MODEL;
  const requested = (env.MODEL_REASONING_EFFORT ?? "medium").toLowerCase();
  const effort: Effort | null = requested === "none" ? null : (EFFORTS as readonly string[]).includes(requested) ? requested as Effort : "medium";
  return { modelId, effort, serviceTier: env.MODEL_SERVICE_TIER || null } as const;
}

function isEffortRejection(error: unknown): boolean {
  if (!APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)) return false;
  const details = [error.message, error.responseBody ?? ""].join("\n");
  return /reasoning[. _-]*effort/iu.test(details) && /unsupported|not supported|invalid|must be one of|supported values/iu.test(details);
}

/** 設定推理強度；供應商拒絕時往下一級退，記住可用的等級。 */
export function reasoningMiddleware(effort: Effort, serviceTier: string | null): LanguageModelMiddleware {
  let accepted = EFFORTS.indexOf(effort);
  const options = (params: { providerOptions?: Record<string, Record<string, unknown>> | undefined }, level: number) => ({
    ...params.providerOptions,
    openai: { ...params.providerOptions?.openai, reasoningEffort: EFFORTS[level]!, ...(serviceTier ? { serviceTier } : {}) }
  });
  return {
    specificationVersion: "v4",
    async wrapGenerate({ model, params }) {
      for (let level = accepted; ; level++) {
        try {
          return await model.doGenerate({ ...params, providerOptions: options(params, level) });
        } catch (error) {
          if (!isEffortRejection(error) || level + 1 >= EFFORTS.length) throw error;
          accepted = level + 1;
        }
      }
    }
  };
}

export function liveProvider(env: NodeJS.ProcessEnv = process.env) {
  if (env.AGENT_LIVE_MODEL !== "1") throw new Error("使用線上模型須設定 AGENT_LIVE_MODEL=1");
  const provider = (env.MODEL_PROVIDER ?? "sub2api").toLowerCase();
  // 官方端點要付費：只限正式環境的正式模式（AGENT_DELIVERY_MODE=live）使用；評估、匯入、整理、本機測試一律走 sub2api（2026-12-12 擁有者決定）。
  if (provider === "openai" && env.AGENT_DELIVERY_MODE?.trim() !== "live") {
    throw new Error("官方 OpenAI 端點只限正式環境的正式模式使用；其他用途請設 MODEL_PROVIDER=sub2api");
  }
  const config = provider === "openai"
    ? { baseURL: env.OPENAI_BASE_URL || "https://api.openai.com/v1", apiKey: env.OPENAI_API_KEY }
    : provider === "sub2api"
      ? { baseURL: env.SUB2API_BASE_URL || "https://sub2api.coffeehost.net/v1", apiKey: env.SUB2API_API_KEY }
      : undefined;
  if (!config) throw new Error("MODEL_PROVIDER 必須設為 sub2api 或 openai");
  if (!config.apiKey?.trim()) throw new Error("必須設定線上模型的 API 金鑰");
  return createOpenAI({ baseURL: config.baseURL, apiKey: config.apiKey });
}

/** 代理使用的線上模型。modelId 可覆寫（例如學習用較便宜的型號）。 */
export function createAgentModel(env: NodeJS.ProcessEnv = process.env, overrides: { modelId?: string; effort?: Effort | null } = {}): LanguageModel {
  const config = resolveModelConfig(env);
  const model = liveProvider(env).responses(overrides.modelId ?? config.modelId);
  const effort = overrides.effort === undefined ? config.effort : overrides.effort;
  return effort ? wrapLanguageModel({ model, middleware: [reasoningMiddleware(effort, config.serviceTier)] }) : model;
}
