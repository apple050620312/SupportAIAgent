import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ShadowVerdictEntry } from "@support-ai-agent/ticket-bridge";

export function createShadowVerdictRecorder(root: string) {
  const file = join(root, "verdicts.jsonl");
  let tail = Promise.resolve();
  return ({ timestamp, channelId, verdict, staffId, draftId }: ShadowVerdictEntry): Promise<void> => {
    const line = JSON.stringify({ timestamp, channelId, verdict, staffId, ...(draftId ? { draftId } : {}) }) + "\n";
    const written = tail.then(() => appendFile(file, line, { mode: 0o600 }));
    tail = written.catch(() => undefined);
    return written;
  };
}

/** 檢查指定草稿是否已有按鈕裁決紀錄（重啟後仍有效）；文字指令的舊版裁決沒有草稿 ID，不會擋下按鈕。 */
export async function hasDraftVerdict(root: string, draftId: string): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(join(root, "verdicts.jsonl"), "utf8");
  } catch {
    return false;
  }
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Partial<ShadowVerdictEntry>;
      if (entry.draftId === draftId) return true;
    } catch {
      continue;
    }
  }
  return false;
}
