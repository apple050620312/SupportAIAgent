/**
 * 歷史客服單匯入的純函式：解析歷史紀錄、排除黃金測試集。
 * 黃金測試集是評估答案，絕不能被學習。比對用 ID 與內容片段重疊（容忍去識別化造成的差異），任一命中就排除。
 */
import { createHash } from "node:crypto";
import type { ParsedTranscript } from "./transcript-html.js";

export interface HistoryTicket {
  readonly id: string;
  readonly category: string | null;
  /** 開單訊息帶的服務名稱；JSONL 紀錄或沒有指定服務時為 null。 */
  readonly service?: string | null;
  /** 給學習模型的逐字稿：每行「客服：」「客戶：」加上 JSON 字串內容，客戶無法偽造角色。 */
  readonly text: string;
  /** 未經跳脫的原始文字，只用於比對黃金測試集。 */
  readonly rawText: string;
  readonly createdAt: number | null;
  /** 紀錄中是否有真人客服的發言；沒有就沒有可學的解法。 */
  readonly hasStaff: boolean;
  /** 依序附在對話中的圖片（data URL），文字中以「[圖片 N]」對應；只有解析時保留圖片才會有。 */
  readonly images?: readonly string[];
}


export interface GoldenItemPrint { readonly id: string; readonly grams: ReadonlySet<string> }
export interface GoldenExclusion {
  readonly ids: ReadonlySet<string>;
  readonly items: readonly GoldenItemPrint[];
}

const ID_FIELDS = ["id", "ticket_id", "ticketId", "source_id", "sourceId", "source_ticket_id", "channel_id", "channelId"] as const;
const TEXT_FIELDS = ["customer_problem", "staff_resolution", "text", "content"] as const;
const STAFF_ROLES = /^(staff|agent|support|admin|客服)$/iu;
const GRAM = 3;
/** 黃金題目的片段有這個比例出現在某張客服單內，就視為同一張。 */
export const GOLDEN_CONTAINMENT = 0.6;
const MIN_GRAMS = 6;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function fingerprint(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\p{Z}\s]/gu, "");
}

export function grams(text: string): Set<string> {
  const print = fingerprint(text);
  const result = new Set<string>();
  for (let index = 0; index + GRAM <= print.length; index++) result.add(print.slice(index, index + GRAM));
  return result;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}

function stringIds(record: Json): string[] {
  return ID_FIELDS.map(field => record[field]).filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map(String).filter(Boolean);
}

function messagesOf(record: Json): { role: string; text: string }[] {
  for (const field of ["conversation", "messages", "transcript"]) {
    const value = record[field];
    if (Array.isArray(value)) {
      return value.filter(isObject).map(message => ({
        role: firstString(message.role, message.author, message.from) ?? "customer",
        text: firstString(message.text, message.content, message.message) ?? ""
      })).filter(message => message.text.trim());
    }
  }
  return [];
}

function render(messages: readonly { staff: boolean; text: string }[]): { text: string; rawText: string } {
  return {
    text: messages.map(message => `${message.staff ? "客服" : "客戶"}：${JSON.stringify(message.text)}`).join("\n").slice(0, 20_000),
    rawText: messages.map(message => message.text).join("\n")
  };
}

/** 從黃金測試集建立排除清單。格式不符時丟出錯誤，匯入因此中止（寧可不匯入也不洩漏測試答案）。 */
export function goldenExclusion(source: string): GoldenExclusion {
  const parsed: unknown = JSON.parse(source);
  const records = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.items) ? parsed.items : null;
  if (!records?.length || !records.every(isObject)) throw new Error("黃金測試集格式無法辨識，匯入中止");
  const ids = new Set<string>();
  const items: GoldenItemPrint[] = [];
  for (const [index, record] of records.entries()) {
    for (const id of stringIds(record)) ids.add(id);
    // 以客戶的問題描述當指紋：它直接來自原始客服單，去識別化只會替換少數字詞。
    const problem = firstString(record.customer_problem) ?? messagesOf(record).find(message => !STAFF_ROLES.test(message.role))?.text;
    const print = problem ? grams(problem) : new Set<string>();
    if (print.size >= MIN_GRAMS) items.push({ id: stringIds(record)[0] ?? `#${index}`, grams: print });
  }
  if (!items.length) throw new Error("黃金測試集沒有可比對的內容，匯入中止");
  return { ids, items };
}

/** 回傳命中的黃金題目 ID；沒有命中回傳 null。 */
export function matchGolden(ticket: Pick<HistoryTicket, "id" | "rawText">, golden: GoldenExclusion, ticketGrams = grams(ticket.rawText)): string | null {
  if (golden.ids.has(ticket.id)) return ticket.id;
  for (const item of golden.items) {
    let hits = 0;
    for (const gram of item.grams) if (ticketGrams.has(gram)) hits++;
    if (hits / item.grams.size >= GOLDEN_CONTAINMENT) return item.id;
  }
  return null;
}

export function isGolden(ticket: Pick<HistoryTicket, "id" | "rawText">, golden: GoldenExclusion): boolean {
  return matchGolden(ticket, golden) !== null;
}

/** 解析一行 JSONL 歷史紀錄。無法辨識的行回傳 null。 */
export function parseHistoryLine(line: string): HistoryTicket | null {
  if (!line.trim()) return null;
  let record: unknown;
  try { record = JSON.parse(line); } catch { return null; }
  if (!isObject(record)) return null;
  const id = stringIds(record)[0];
  if (!id) return null;
  const messages = messagesOf(record);
  const rendered = messages.length
    ? render(messages.map(message => ({ staff: STAFF_ROLES.test(message.role), text: message.text })))
    : (() => {
      const raw = TEXT_FIELDS.map(field => record[field]).filter((value): value is string => typeof value === "string").join("\n");
      return { text: JSON.stringify(raw), rawText: raw };
    })();
  if (!rendered.rawText.trim()) return null;
  const category = firstString(record.category, record.label) ?? null;
  const hasStaff = messages.some(message => STAFF_ROLES.test(message.role)) || typeof record.staff_resolution === "string";
  return { id, category, ...rendered, createdAt: null, hasStaff };
}

/** 把 HTML 匯出的客服單轉成歷史紀錄：bot 訊息（含舊版 AI）一律略過，只保留客戶與真人客服。 */
export function historyFromTranscript(transcript: ParsedTranscript, staff: ReadonlySet<string>,
  imageNotes?: readonly (string | null)[]): HistoryTicket | null {
  const images: string[] = [];
  const messages = transcript.lines.filter(line => !line.bot).map(line => {
    // 每則訊息內的圖片編號改成整張客服單的編號（不限張數）；有看圖說明時直接寫進文字。
    const text = line.images?.length ? line.text.replace(/\[圖片 (\d+)\]/gu, (_match, local: string) => {
      const image = line.images?.[Number(local) - 1];
      if (!image) return "[圖片（未提供）]";
      images.push(image);
      if (!imageNotes) return `[圖片 ${images.length}]`;
      const note = imageNotes[images.length - 1];
      return note ? `[圖片 ${images.length}：${note}]` : `[圖片 ${images.length}：無法辨識內容]`;
    }) : line.text;
    return { staff: staff.has(line.authorId) && line.authorId !== transcript.customerId, text };
  });
  if (!messages.length) return null;
  return { id: transcript.id, category: transcript.category, service: transcript.service, ...render(messages), createdAt: transcript.createdAt || null,
    hasStaff: messages.some(message => message.staff), ...(images.length ? { images } : {}) };
}

/**
 * 保留測試集：從有真人客服回覆的客服單中，依 ID 雜湊固定挑出 size 張，永遠不拿來學習，供評估使用。
 * 已有名單時沿用並只補足不足的數量，確保曾經學過的客服單不會被換進測試集。
 */
export function selectHoldout(tickets: readonly Pick<HistoryTicket, "id" | "hasStaff">[], size: number, existing: readonly string[] = []): string[] {
  if (existing.length >= size) return [...existing];
  const taken = new Set(existing);
  const pool = tickets.filter(ticket => ticket.hasStaff && !taken.has(ticket.id))
    .map(ticket => ({ id: ticket.id, rank: createHash("sha256").update(`holdout:${ticket.id}`).digest("hex") }))
    .sort((left, right) => left.rank.localeCompare(right.rank));
  return [...existing, ...pool.slice(0, size - existing.length).map(item => item.id)];
}
