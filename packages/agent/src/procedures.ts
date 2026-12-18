import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Procedure } from "./agent.js";

/** 內建作業流程放在 packages/agent/procedures/*.md（從 src 或 dist 往上一層）。 */
export const PROCEDURES_DIR = fileURLToPath(new URL("../procedures/", import.meta.url));

/**
 * 讀取作業流程：每個 md 檔開頭是 frontmatter（name、title、summary），其餘是內容。
 * 新增流程只要放一個檔案；格式不對的檔案略過。
 */
export async function loadProcedures(dir: string = PROCEDURES_DIR): Promise<Procedure[]> {
  let names: string[];
  try { names = (await readdir(dir)).filter(name => name.endsWith(".md")).sort(); } catch { return []; }
  const procedures: Procedure[] = [];
  for (const file of names) {
    const raw = (await readFile(dir + file, "utf8")).replace(/\r\n/gu, "\n");
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(raw);
    if (!match) continue;
    const meta = Object.fromEntries(match[1]!.split("\n").map(line => line.split(/:\s*/u)).filter(parts => parts.length >= 2)
      .map(([key, ...rest]) => [key!.trim(), rest.join(": ").trim()]));
    if (!/^[a-z][a-z0-9-]{1,40}$/u.test(meta.name ?? "") || !meta.title || !meta.summary) continue;
    procedures.push({ name: meta.name!, title: meta.title, summary: meta.summary, text: match[2]!.trim() });
  }
  return procedures;
}
