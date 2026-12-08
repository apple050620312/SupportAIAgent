import type { AgentStore, KnowledgeEntry } from "@support-ai-agent/store";
import type { KnowledgePassage, KnowledgeRetriever } from "./types.js";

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

function passageFrom(entry: KnowledgeEntry, score: number): KnowledgePassage {
  return {
    id: "", origin: entry.kind === "case" ? "case" : "learned", title: entry.title, text: entry.body, ref: `learned:${entry.id}`,
    // 以知識成立的時間為準（歷史客服單為原日期）；批准時間不代表規定是新的。
    date: new Date(entry.createdAt).toISOString().slice(0, 10), score
  };
}

/** 從 SQLite 中生效的知識與經驗卡檢索。 */
export class LearnedKnowledgeRetriever implements KnowledgeRetriever {
  constructor(private readonly store: AgentStore, private readonly embedder?: Embedder,
    private readonly minimum = { semantic: 0.35, lexical: 0.08 }) {}

  async search(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgePassage[]> {
    const entries = this.store.activeKnowledge();
    if (!entries.length) return [];
    let queryVector: number[] | undefined;
    if (this.embedder && entries.some(entry => entry.embedding)) {
      queryVector = await this.embedder.embed([query], signal).then(vectors => vectors[0]).catch(() => undefined);
    }
    const scored = entries.map(entry => {
      const lexical = lexicalScore(query, knowledgeText(entry));
      const semantic = queryVector && entry.embedding ? cosine(queryVector, entry.embedding) : undefined;
      const passes = semantic !== undefined ? semantic >= this.minimum.semantic || lexical >= this.minimum.lexical * 2 : lexical >= this.minimum.lexical;
      // 同分時較新的優先：新規定取代舊規定。
      const score = (semantic ?? lexical) + entry.createdAt / 1e15;
      return { entry, score, passes };
    }).filter(item => item.passes).sort((left, right) => right.score - left.score);
    return scored.slice(0, limit).map(({ entry, score }) => passageFrom(entry, score));
  }
}

/** 已發佈的文件知識庫與學到的知識一起檢索。 */
export class CombinedRetriever implements KnowledgeRetriever {
  constructor(private readonly docs: KnowledgeRetriever | undefined, private readonly learned: KnowledgeRetriever) {}

  async read(ref: string, signal?: AbortSignal): Promise<string | null> {
    return this.docs?.read ? this.docs.read(ref, signal) : null;
  }

  async search(query: string, limit: number, signal?: AbortSignal): Promise<KnowledgePassage[]> {
    const [docs, learned] = await Promise.all([
      this.docs ? this.docs.search(query, Math.max(2, Math.ceil(limit / 2)), signal).catch(() => []) : [],
      this.learned.search(query, limit, signal).catch(() => [])
    ]);
    // 學到的知識來自真人實際處理過的客服單，是主要依據；文件只當輔助，保留少量。
    return [...learned.slice(0, limit), ...docs.slice(0, 2)];
  }
}
