import { AsyncLocalStorage } from "node:async_hooks";
import type { LanguageModelMiddleware } from "ai";

/**
 * 模型用量統計（2026-12-18 擁有者要求「成本統計，多統計一些資料」）：每次呼叫模型記下 token 用量、模型、用途與客服單。
 * 用途與客服單用 AsyncLocalStorage 標記（呼叫端用 withUsageScope 包起來），沒標記的記為 other。
 */
export interface UsageRecord {
  readonly at: number;
  readonly channelId: string | null;
  readonly purpose: string;
  readonly model: string;
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
}

export type UsagePurpose = "agent" | "grounding" | "reviewer" | "close_judge" | "notice" | "learning" | "image" | "hygiene" | "order_review" | "public" | "embedding" | "other";

interface Scope { readonly purpose?: UsagePurpose; readonly channelId?: string }

const scope = new AsyncLocalStorage<Scope>();
let sink: ((record: UsageRecord) => void) | null = null;

/** 設定用量要寫到哪裡（通常是 AgentStore.recordUsage）；null 表示不記錄。 */
export function setUsageSink(next: ((record: UsageRecord) => void) | null): void { sink = next; }

/** 在這個範圍內的模型呼叫標記為某個用途與客服單；內層沒給的欄位沿用外層。 */
export function withUsageScope<T>(next: Scope, work: () => T): T {
  return scope.run({ ...scope.getStore(), ...next }, work);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/** 寫入一筆用量（記錄失敗不影響客服）。usage 是 AI SDK 的 LanguageModelV4Usage。 */
export function recordUsage(model: string, usage: unknown, purpose?: UsagePurpose): void {
  if (!sink) return;
  const current = scope.getStore();
  const u = (usage ?? {}) as { inputTokens?: { total?: number; cacheRead?: number }; outputTokens?: { total?: number; reasoning?: number } };
  try {
    sink({ at: Date.now(), channelId: current?.channelId ?? null, purpose: purpose ?? current?.purpose ?? "other", model,
      input: count(u.inputTokens?.total), cached: count(u.inputTokens?.cacheRead), output: count(u.outputTokens?.total), reasoning: count(u.outputTokens?.reasoning) });
  } catch { /* 統計失敗不影響處理 */ }
}

/** 嵌入向量的用量（只有輸入 token）。 */
export function recordEmbeddingUsage(model: string, tokens: number): void {
  recordUsage(model, { inputTokens: { total: tokens } }, "embedding");
}

/** 放在最外層的中介層：每次呼叫完成後記下用量。 */
export function usageMiddleware(modelId: string): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      recordUsage(modelId, result.usage);
      return result;
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      const stream = result.stream.pipeThrough(new TransformStream({
        transform(part, controller) {
          if ((part as { type?: string }).type === "finish") recordUsage(modelId, (part as { usage?: unknown }).usage);
          controller.enqueue(part);
        }
      }));
      return { ...result, stream };
    }
  };
}

/** 每百萬 token 的單價（美金）；cached 是快取輸入，沒寫就用 input。 */
export interface ModelPrice { readonly input: number; readonly cached?: number; readonly output?: number }

/**
 * 預設單價：OpenAI 官方定價（2026-12-18 查自 https://developers.openai.com/api/docs/models/gpt-6-luna 與
 * https://developers.openai.com/api/docs/models/text-embedding-3-small，標準層、短上下文）。
 * 正式環境用 OpenAI 官方端點（panel-index.js 會把 MODEL_PROVIDER 覆寫成 openai）；改用 sub2api 等轉接服務時實際花費以該服務帳單為準。
 * 設定 MODEL_PRICES（JSON）可覆蓋或補上其他模型。
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  "gpt-6-luna": { input: 0.10, cached: 0.01, output: 0.50 },
  "text-embedding-3-small": { input: 0.02 }
};

export function modelPrices(env: NodeJS.ProcessEnv = process.env): Record<string, ModelPrice> {
  let custom: Record<string, ModelPrice> = {};
  try { custom = env.MODEL_PRICES ? JSON.parse(env.MODEL_PRICES) as Record<string, ModelPrice> : {}; } catch { custom = {}; }
  return { ...DEFAULT_MODEL_PRICES, ...custom };
}

/** 一組用量的花費（美金）；沒有單價的模型回傳 null。推理 token 已包含在輸出 token 裡。 */
export function usageCost(prices: Readonly<Record<string, ModelPrice>>, usage: { model: string; input: number; cached: number; output: number }): number | null {
  const price = prices[usage.model];
  if (!price) return null;
  const fresh = Math.max(0, usage.input - usage.cached);
  return (fresh * price.input + usage.cached * (price.cached ?? price.input) + usage.output * (price.output ?? 0)) / 1_000_000;
}
