import { MarkdownKnowledgeProvider } from "../apps/support-core/dist/src/adapters/markdown-knowledge-provider.js";
import { supportKnowledgeRoot } from "./lib/knowledge-setup.js";

/** 離線檢查知識庫，僅輸出文章、段落與位元組數。 */
try {
  const provider = new MarkdownKnowledgeProvider(supportKnowledgeRoot(process.env));
  const stats = await provider.stats();
  if (!stats.articles) throw new Error();
  console.log(`客服知識庫檢查通過。共 ${stats.articles} 篇 Markdown、${stats.chunks} 個可搜尋段落、${stats.bytes} 個 UTF-8 位元組。`);
  console.log("已離線檢查本機檔案。");
} catch {
  console.error("知識庫檢查失敗。請在 knowledge/ 放置可讀取且已審閱的 UTF-8 Markdown，或以 SUPPORT_KNOWLEDGE_ROOT 指定絕對目錄路徑。限制見 docs/support-knowledge.md。");
  process.exitCode = 1;
}
