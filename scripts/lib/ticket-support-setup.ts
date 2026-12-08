import { resolve } from "node:path";
import { FileTeachingCorpus, PublishedKnowledgeProvider } from "../../apps/support-core/dist/src/adapters/file-teaching-corpus.js";
import { OpenAIEmbeddings } from "../../apps/support-core/dist/src/adapters/semantic-knowledge-provider.js";
import { FileWorkflowJournal } from "../../apps/support-core/dist/src/adapters/teaching-files.js";
import type { ProposalRecord } from "../../apps/support-core/dist/src/services/teaching-service.js";
import { SupportKnowledgeService } from "../../apps/support-core/dist/src/services/support-knowledge-service.js";

/** 開客服單的 bot（CoffeeBot）；只有它的開單訊息能決定客服單客戶。 */
export const TICKET_BOT_ID = "1484835764184547368";

export class TicketSupportSetupError extends Error {
  constructor(message: string) { super(message); this.name = "TicketSupportSetupError"; }
}
type Environment = Readonly<Record<string, string | undefined>>;

/** 載入已發佈的文件知識庫；設定官方 OpenAI 嵌入時同時載入語意索引。 */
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
