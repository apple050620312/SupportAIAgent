import type { AgentStore, KnowledgeEntry } from "@support-ai-agent/store";
import type { KnowledgePassage, KnowledgeRetriever } from "./types.js";
import { normalizeScope, sameScope, scopeCompatible, scopeLabel, type ServiceScope } from "./service-scope.js";

/** 文字嵌入向量；未設定官方 OpenAI 金鑰時不使用，改用詞彙檢索。 */
export interface Embedder {
  embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>;
}

const CJK = /[㐀-鿿豈-﫿]/u;

/** 中文取二元詞與單字，英數取整詞；用於沒有嵌入向量時的詞彙檢索。 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();
  for (const word of lower.match(/[a-z0-9][a-z0-9._-]*/gu) ?? []) if (word.length > 1) tokens.push(word);
  const chars = [...lower].filter(char => CJK.test(char));
  for (let index = 0; index < chars.length; index++) {
    tokens.push(chars[index]!);
    if (index + 1 < chars.length) tokens.push(chars[index]! + chars[index + 1]!);
  }
  return tokens;
}

export function lexicalScore(query: string, text: string): number {
  const queryTokens = new Set(tokenize(query));
  if (!queryTokens.size) return 0;
  const textTokens = new Set(tokenize(text));
  let hits = 0;
  for (const token of queryTokens) {
    // 二元詞與英文詞比單字更有鑑別力。
    if (textTokens.has(token)) hits += token.length > 1 ? 2 : 0.5;
  }
  return hits / (Math.sqrt(queryTokens.size) * Math.sqrt(Math.max(textTokens.size, 1)) + 1);
}

export function cosine(left: readonly number[], right: readonly number[]): number {
  let dot = 0; let a = 0; let b = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    dot += left[index]! * right[index]!; a += left[index]! ** 2; b += right[index]! ** 2;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

export function knowledgeText(entry: Pick<KnowledgeEntry, "title" | "body" | "tags">): string {
  return `${entry.title}\n${entry.tags.join(" ")}\n${entry.body}`;
}

/** 價格、退款、政策等敏感知識超過一年會提醒可能過時。 */
const STALE_SENSITIVE_MS = 365 * 86_400_000;
/** 檢索結果之間相似度達到這個值視為同一件事，只留較新的。 */
const SAME_SIMILARITY = 0.93;

/** 可信度：擁有者教的、或經擁有者批准的敏感知識高於自動學到的。 */
function trust(entry: KnowledgeEntry): number {
  return entry.source === "owner" || entry.sensitive ? 1 : 0;
}

/** 知識的服務範圍，依目前的產品線規則整理（舊資料標的通用產品線會視為整個服務種類）。 */
export function scopeOf(entry: Pick<KnowledgeEntry, "scopeKind" | "scopeLine">): ServiceScope {
  return normalizeScope(entry.scopeKind, entry.scopeLine);
}

function passageFrom(entry: KnowledgeEntry, score: number, now = Date.now()): KnowledgePassage {
  const stale = entry.sensitive && now - entry.createdAt > STALE_SENSITIVE_MS;
  const scope = scopeOf(entry);
  return {
    id: "", origin: entry.kind === "case" ? "case" : "learned", title: scope.kind ? `【適用：${scopeLabel(scope)}】${entry.title}` : entry.title, ref: `learned:${entry.id}`,
    text: stale ? `（注意：這是超過一年前的價格或政策，可能已變動；回答前先查官網或問真人確認，不要直接報價）
${entry.body}` : entry.body,
    // 以知識成立的時間為準（歷史客服單為原日期）；批准時間不代表規定是新的。
    date: new Date(entry.createdAt).toISOString().slice(0, 10), score
  };
}

/** 從 SQLite 中生效的知識與經驗卡檢索。 */
export class LearnedKnowledgeRetriever implements KnowledgeRetriever {
  constructor(private readonly store: AgentStore, private readonly embedder?: Embedder,
    private readonly minimum = { semantic: 0.35, lexical: 0.08 }) {}

  async search(query: string, limit: number, signal?: AbortSignal, scope?: ServiceScope): Promise<KnowledgePassage[]> {
    // 其他服務種類的知識不給（例如 Minecraft 客服單看不到 Palworld 的做法）。
    const entries = this.store.activeKnowledge().filter(entry => scopeCompatible(scopeOf(entry), scope));
    if (!entries.length) return [];
    let queryVector: number[] | undefined;
    if (this.embedder && entries.some(entry => entry.embedding)) {
      queryVector = await this.embedder.embed([query], signal).then(vectors => vectors[0]).catch(() => undefined);
    }
    const scored = entries.map(entry => {
      const lexical = lexicalScore(query, knowledgeText(entry));
      const semantic = queryVector && entry.embedding ? cosine(queryVector, entry.embedding) : undefined;
      const passes = semantic !== undefined ? semantic >= this.minimum.semantic || lexical >= this.minimum.lexical * 2 : lexical >= this.minimum.lexical;
      // 同分時較新的優先：新規定取代舊規定。同種服務但不同產品線的稍微降低，符合客戶產品線的優先。
      const entryLine = scopeOf(entry).line;
      const otherLine = Boolean(scope?.line && entryLine && entryLine !== scope.line);
      const score = (semantic ?? lexical) - (otherLine ? 0.05 : 0) + entry.createdAt / 1e15;
      return { entry, score, passes };
    }).filter(item => item.passes).sort((left, right) => right.score - left.score);
    // 同一件事的多筆知識只留最新的一筆，避免舊說法和新說法同時出現。
    const kept: KnowledgeEntry[] = [];
    for (const { entry } of scored) {
      if (kept.length >= limit) break;
      // 只有適用範圍相同才算同一件事：不同服務的相似說法各自成立。
      const twin = kept.findIndex(other => sameScope(scopeOf(entry), scopeOf(other)) && entry.embedding && other.embedding
        && cosine(entry.embedding, other.embedding) >= SAME_SIMILARITY);
      if (twin < 0) kept.push(entry);
      // 擁有者教的或批准過的敏感知識優先，不會被自動學到的知識蓋掉；同等可信度才比新舊。
      else if (trust(entry) > trust(kept[twin]!) || (trust(entry) === trust(kept[twin]!) && entry.createdAt > kept[twin]!.createdAt)) kept[twin] = entry;
    }
    const scores = new Map(scored.map(item => [item.entry.id, item.score]));
    return kept.map(entry => passageFrom(entry, scores.get(entry.id) ?? 0));
  }
}

/** 已發佈的文件知識庫與學到的知識一起檢索。 */
export class CombinedRetriever implements KnowledgeRetriever {
  constructor(private readonly docs: KnowledgeRetriever | undefined, private readonly learned: KnowledgeRetriever) {}

  async read(ref: string, signal?: AbortSignal): Promise<string | null> {
    return this.docs?.read ? this.docs.read(ref, signal) : null;
  }

  async search(query: string, limit: number, signal?: AbortSignal, scope?: ServiceScope): Promise<KnowledgePassage[]> {
    const docLimit = 3;
    const [docs, learned] = await Promise.all([
      this.docs ? this.docs.search(query, docLimit, signal).catch(() => []) : [],
      this.learned.search(query, limit, signal, scope).catch(() => [])
    ]);
    // 過往案例最貼近客戶實際遇到的狀況，排前面；官方文件固定附上最相關的幾段，價格與規定以文件為準。
    // （2026-12-08 評估：文件排最前面會擠掉案例裡的具體解法，並讓 AI 更常不必要地轉真人。）
    return [...learned.slice(0, limit), ...docs.slice(0, docLimit)];
  }
}
