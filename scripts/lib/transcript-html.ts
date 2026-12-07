/**
 * 解析 Discord HTML 客服單匯出檔（transcripts/transcript-N.html）。
 * 只取文字：圖片（base64）、引用回覆與附件一律移除，bot 訊息另行標記以便排除。
 */

export interface TranscriptLine {
  readonly authorId: string;
  readonly bot: boolean;
  readonly at: number;
  readonly text: string;
}

export interface ParsedTranscript {
  readonly id: string;
  readonly category: string | null;
  /** 開單者（客戶）；由開單訊息提及的名稱對應，對應不到時取第一位非 bot 發言者。 */
  readonly customerId: string | null;
  readonly createdAt: number;
  readonly lines: readonly TranscriptLine[];
  /** 作者 ID → 顯示名稱，只用於試跑時讓擁有者核對誰被判定為客服。 */
  readonly names: Readonly<Record<string, string>>;
}

interface Profile { author?: string; bot?: boolean }

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (match, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
    return ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** 從 window.$discordMessage={profiles:{...}} 取出作者資料。 */
function profilesOf(html: string): Record<string, Profile> {
  const start = html.indexOf("profiles:");
  const open = start < 0 ? -1 : html.indexOf("{", start);
  if (open < 0) return {};
  let depth = 0;
  let inString = false;
  for (let index = open; index < html.length; index++) {
    const char = html[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try { return JSON.parse(html.slice(open, index + 1)) as Record<string, Profile>; } catch { return {}; }
    }
  }
  return {};
}

function messageText(inner: string): string {
  return decodeEntities(inner
    .replace(/<discord-reply[\s\S]*?<\/discord-reply>/gu, "")
    .replace(/<discord-embed[\s\S]*?<\/discord-embed>/gu, "")
    .replace(/<discord-attachments[\s\S]*?<\/discord-attachments>/gu, " [附件] ")
    .replace(/<discord-action-row[\s\S]*?<\/discord-action-row>/gu, "")
    .replace(/<br\s*\/?>/gu, "\n")
    .replace(/<[^>]+>/gu, ""))
    .replace(/[ \t]+/gu, " ").replace(/\n{3,}/gu, "\n\n").trim();
}

/** 移除內嵌的 base64 資料（逐段掃描；在數十 MB 的字串上用正規表示式會堆疊溢位）。 */
export function stripBase64(source: string): string {
  const parts: string[] = [];
  let position = 0;
  for (;;) {
    const marker = source.indexOf(";base64,", position);
    if (marker < 0) break;
    const start = source.lastIndexOf("data:", marker);
    if (start < position || marker - start > 100) { parts.push(source.slice(position, marker + 8)); position = marker + 8; continue; }
    let end = marker + 8;
    while (end < source.length && /[A-Za-z0-9+/=]/u.test(source[end] ?? "")) end++;
    parts.push(source.slice(position, start));
    position = end;
  }
  parts.push(source.slice(position));
  return parts.join("");
}

export function parseTranscriptHtml(id: string, source: string): ParsedTranscript | null {
  // 先移除內嵌圖片，避免在數十 MB 的 base64 上跑正規表示式。
  const html = stripBase64(source);
  const profiles = profilesOf(html);
  const lines: TranscriptLine[] = [];
  let category: string | null = null;
  let mentioned: string | null = null;
  for (const match of html.matchAll(/<discord-message ([^>]*)>([\s\S]*?)<\/discord-message>/gu)) {
    const attributes = match[1] ?? "";
    const inner = match[2] ?? "";
    const authorId = /profile="(\d+)"/u.exec(attributes)?.[1];
    if (!authorId) continue;
    const at = Date.parse(/timestamp="([^"]+)"/u.exec(attributes)?.[1] ?? "");
    const bot = profiles[authorId]?.bot === true;
    if (bot && category === null) {
      const title = /embed-title="([^"]+)"/u.exec(inner)?.[1];
      if (title) category = decodeEntities(title).replace(/^[^\p{L}\p{N}]+/u, "").trim() || null;
      const mention = /<discord-mention type="user">([^<]+)<\/discord-mention>/u.exec(inner)?.[1];
      if (mention) mentioned = decodeEntities(mention);
    }
    const text = messageText(inner);
    if (text) lines.push({ authorId, bot, at: Number.isFinite(at) ? at : 0, text });
  }
  if (!lines.length) return null;
  const byName = mentioned ? Object.entries(profiles).find(([, profile]) => !profile.bot && profile.author === mentioned)?.[0] : undefined;
  const customerId = byName ?? lines.find(line => !line.bot)?.authorId ?? null;
  const names = Object.fromEntries(Object.entries(profiles).filter(([, profile]) => profile.author).map(([key, profile]) => [key, profile.author ?? ""]));
  return { id, category, customerId, createdAt: lines[0]?.at ?? 0, lines, names };
}

/** 在至少 minTickets 張別人的客服單發言過的帳號視為客服（客戶通常只出現在自己的單）。 */
export function detectStaff(transcripts: Iterable<ParsedTranscript>, minTickets = 15): Set<string> {
  const counts = new Map<string, number>();
  for (const transcript of transcripts) {
    const authors = new Set(transcript.lines.filter(line => !line.bot && line.authorId !== transcript.customerId).map(line => line.authorId));
    for (const author of authors) counts.set(author, (counts.get(author) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count >= minTickets).map(([author]) => author));
}
