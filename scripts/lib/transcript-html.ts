/**
 * 解析 Discord HTML 客服單匯出檔（transcripts/transcript-N.html）。
 * 預設只取文字；指定 images 時保留附件圖片（base64 data URL），文字中以「[圖片 N]」標示位置。
 * 引用回覆與其他附件一律移除，bot 訊息另行標記以便排除。
 */

export interface TranscriptLine {
  readonly authorId: string;
  readonly bot: boolean;
  readonly at: number;
  readonly text: string;
  /** 這則訊息附的圖片（data URL）；只有解析時指定 images 才會有。 */
  readonly images?: readonly string[];
}

export interface ParsedTranscript {
  readonly id: string;
  readonly category: string | null;
  /** 開單訊息帶的服務名稱（例如「臺灣｜Minecraft 性能主機 - TW-P-8G」，已去掉服務編號）；沒有指定服務時為 null。 */
  readonly service: string | null;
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

const IMAGE_TOKEN = /__IMG_(\d+)__/gu;

function messageText(inner: string, kept: readonly string[], collected: string[] | null): string {
  return decodeEntities(inner
    .replace(/<discord-reply[\s\S]*?<\/discord-reply>/gu, "")
    .replace(/<discord-embed[\s\S]*?<\/discord-embed>/gu, "")
    .replace(/<discord-attachments[\s\S]*?<\/discord-attachments>/gu, block => {
      if (!collected) return " [附件] ";
      const markers: string[] = [];
      for (const match of block.matchAll(IMAGE_TOKEN)) {
        const image = kept[Number(match[1])];
        if (!image) continue;
        collected.push(image);
        markers.push(`[圖片 ${collected.length}]`);
      }
      return markers.length ? ` ${markers.join(" ")} ` : " [附件] ";
    })
    .replace(/<discord-action-row[\s\S]*?<\/discord-action-row>/gu, "")
    .replace(/<br\s*\/?>/gu, "\n")
    .replace(/<[^>]+>/gu, ""))
    .replace(/[ \t]+/gu, " ").replace(/\n{3,}/gu, "\n\n").trim();
}

/** 可以交給模型看的圖片格式與大小（base64 字元數）。 */
const IMAGE_MIME = /^data:image\/(?:png|jpe?g|webp|gif);base64,$/u;
const IMAGE_MIN = 2_000;
const IMAGE_MAX = 4_000_000;

/**
 * 移除內嵌的 base64 資料（逐段掃描；在數十 MB 的字串上用正規表示式會堆疊溢位）。
 * 提供 keep 時，大小適中的圖片改成「__IMG_n__」記號並存進 keep。
 */
export function stripBase64(source: string, keep?: string[]): string {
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
    const size = end - marker - 8;
    if (keep && IMAGE_MIME.test(source.slice(start, marker + 8)) && size >= IMAGE_MIN && size <= IMAGE_MAX) {
      parts.push(`__IMG_${keep.length}__`);
      keep.push(source.slice(start, end));
    }
    position = end;
  }
  parts.push(source.slice(position));
  return parts.join("");
}

export function parseTranscriptHtml(id: string, source: string, options: { images?: boolean } = {}): ParsedTranscript | null {
  // 先移除內嵌圖片，避免在數十 MB 的 base64 上跑正規表示式。
  const kept: string[] = [];
  const html = stripBase64(source, options.images ? kept : undefined);
  const profiles = profilesOf(html);
  const lines: TranscriptLine[] = [];
  let category: string | null = null;
  let service: string | null = null;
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
      // 開單訊息的第二個嵌入是客戶選的服務：「#服務編號 - 產品名稱 - 方案代號」。
      const product = /embed-title="#\d+ - ([^"]+)"/u.exec(inner)?.[1];
      if (product) service = decodeEntities(product).trim() || null;
      const mention = /<discord-mention type="user">([^<]+)<\/discord-mention>/u.exec(inner)?.[1];
      if (mention) mentioned = decodeEntities(mention);
    }
    const images: string[] | null = options.images ? [] : null;
    const text = messageText(inner, kept, images);
    if (text) lines.push({ authorId, bot, at: Number.isFinite(at) ? at : 0, text, ...(images?.length ? { images } : {}) });
  }
  if (!lines.length) return null;
  const byName = mentioned ? Object.entries(profiles).find(([, profile]) => !profile.bot && profile.author === mentioned)?.[0] : undefined;
  const customerId = byName ?? lines.find(line => !line.bot)?.authorId ?? null;
  const names = Object.fromEntries(Object.entries(profiles).filter(([, profile]) => profile.author).map(([key, profile]) => [key, profile.author ?? ""]));
  return { id, category, service, customerId, createdAt: lines[0]?.at ?? 0, lines, names };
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
