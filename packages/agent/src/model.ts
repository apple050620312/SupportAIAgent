import { APICallError, wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { usageMiddleware } from "./usage.js";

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

type WrapGenerate = NonNullable<LanguageModelMiddleware["wrapGenerate"]>;
type GenerateResult = Awaited<ReturnType<WrapGenerate>>;
type Content = GenerateResult["content"][number];
type StreamPart = Awaited<ReturnType<Parameters<WrapGenerate>[0]["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;

/**
 * 所有請求都用串流送出，再組回完整結果（擁有者 2026-12-12 決定）：推理強度高時要等很久才有結果，
 * 非串流請求在等待期間連線沒有資料，容易被中間的代理或閘道當成閒置而中斷；串流會持續收到資料。
 * 呼叫端（generateText、工具迴圈）照舊拿到完整結果，不用改。
 */
export function streamingMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doStream }) {
      const { stream, request, response } = await doStream();
      const content: Content[] = [];
      const open = new Map<string, { type: "text" | "reasoning"; text: string; providerMetadata?: unknown; citations?: unknown }>();
      let finish: Extract<StreamPart, { type: "finish" }> | undefined;
      let metadata: Omit<Extract<StreamPart, { type: "response-metadata" }>, "type"> = {};
      let warnings: Extract<StreamPart, { type: "stream-start" }>["warnings"] = [];
      const reader = stream.getReader();
      for (;;) {
        const { done, value: part } = await reader.read();
        if (done) break;
        switch (part.type) {
          case "text-start": case "reasoning-start": {
            const item = { type: part.type === "text-start" ? "text" as const : "reasoning" as const, text: "",
              ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}) };
            open.set(`${item.type}:${part.id}`, item);
            content.push(item);
            break;
          }
          case "text-delta": case "reasoning-delta": {
            const item = open.get(`${part.type === "text-delta" ? "text" : "reasoning"}:${part.id}`);
            if (item) {
              item.text += part.delta;
              if (part.providerMetadata) item.providerMetadata = part.providerMetadata;
            }
            break;
          }
          case "text-end": case "reasoning-end": {
            const item = open.get(`${part.type === "text-end" ? "text" : "reasoning"}:${part.id}`);
            if (item && part.providerMetadata) item.providerMetadata = part.providerMetadata;
            if (item && part.type === "text-end" && part.citations) item.citations = part.citations;
            break;
          }
          case "stream-start": warnings = part.warnings; break;
          case "response-metadata": metadata = { ...(part.id ? { id: part.id } : {}), ...(part.timestamp ? { timestamp: part.timestamp } : {}), ...(part.modelId ? { modelId: part.modelId } : {}) }; break;
          case "finish": finish = part; break;
          case "error": throw part.error;
          case "tool-input-start": case "tool-input-delta": case "tool-input-end": case "raw": case "ping": break;
          // 工具呼叫、工具結果、檔案、來源等串流裡就是完整內容。
          default: content.push(part);
        }
      }
      if (!finish) throw new Error("模型串流沒有正常結束");
      return {
        content, finishReason: finish.finishReason, usage: finish.usage, warnings,
        ...(finish.providerMetadata ? { providerMetadata: finish.providerMetadata } : {}),
        ...(request ? { request } : {}),
        response: { ...metadata, ...(response?.headers ? { headers: response.headers } : {}) }
      };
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
  const modelId = overrides.modelId ?? config.modelId;
  const model = liveProvider(env).responses(modelId);
  const effort = overrides.effort === undefined ? config.effort : overrides.effort;
  // 用量統計在最外層（每次呼叫完成記一筆），推理強度在中間（被拒絕時往下一級重試），串流在內層（實際送出請求的方式）。
  return wrapLanguageModel({ model, middleware: effort
    ? [usageMiddleware(modelId), reasoningMiddleware(effort, config.serviceTier), streamingMiddleware()]
    : [usageMiddleware(modelId), streamingMiddleware()] });
}
