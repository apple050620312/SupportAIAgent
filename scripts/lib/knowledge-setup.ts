import { isAbsolute, resolve } from "node:path";

/** 在原版客服單 bot 切換工作目錄與覆寫環境變數前取得路徑。 */
export function supportKnowledgeRoot(environment: Readonly<Record<string, string | undefined>>): string {
  const root = environment.SUPPORT_KNOWLEDGE_ROOT;
  if (root === undefined || root === "") return resolve(import.meta.dirname, "../../knowledge");
  if (!isAbsolute(root) || root.startsWith("REPLACE_")) throw new Error("SUPPORT_KNOWLEDGE_ROOT 必須是絕對目錄路徑");
  return resolve(root);
}
