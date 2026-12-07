/**
 * 歷史客服單匯入的純函式：解析歷史紀錄、排除黃金測試集。
 * 黃金測試集是評估答案，絕不能被學習；比對同時用 ID 與內容，任一命中就排除。
 */

export interface HistoryTicket {
  readonly id: string;
  readonly category: string | null;
  readonly text: string;
  /** 紀錄中是否有真人客服的發言；沒有就沒有可學的解法。 */
  readonly hasStaff: boolean;
}

export interface GoldenExclusion {
  readonly ids: ReadonlySet<string>;
  readonly fingerprints: readonly string[];
}

const ID_FIELDS = ["id", "ticket_id", "ticketId", "source_id", "sourceId", "source_ticket_id", "channel_id", "channelId"] as const;
const TEXT_FIELDS = ["customer_problem", "staff_resolution", "text", "content"] as const;
const STAFF_ROLES = /^(staff|agent|support|admin|客服)$/iu;
/** 用於內容比對的最短長度；太短的句子（例如「謝謝」）不能當作指紋。 */
const MIN_FINGERPRINT = 24;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function fingerprint(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\p{Z}\s]/gu, "");
}

function stringIds(record: Json): string[] {
  return ID_FIELDS.map(field => record[field]).filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map(String).filter(Boolean);
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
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

/** 從黃金測試集建立排除清單。格式不符時丟出錯誤，匯入因此中止（寧可不匯入也不洩漏測試答案）。 */
export function goldenExclusion(source: string): GoldenExclusion {
  const parsed: unknown = JSON.parse(source);
  const items = Array.isArray(parsed) ? parsed : isObject(parsed) && Array.isArray(parsed.items) ? parsed.items : null;
  if (!items?.length || !items.every(isObject)) throw new Error("黃金測試集格式無法辨識，匯入中止");
  const ids = new Set<string>();
  const fingerprints: string[] = [];
  for (const item of items) {
    for (const id of stringIds(item)) ids.add(id);
    const texts = [...TEXT_FIELDS.map(field => item[field]).filter((value): value is string => typeof value === "string"),
      ...messagesOf(item).map(message => message.text)];
    for (const text of texts) {
      const print = fingerprint(text);
      if (print.length >= MIN_FINGERPRINT) fingerprints.push(print.slice(0, 200));
    }
  }
  if (!fingerprints.length) throw new Error("黃金測試集沒有可比對的內容，匯入中止");
  return { ids, fingerprints };
}

/** 解析一行歷史紀錄。無法辨識的行回傳 null。 */
export function parseHistoryLine(line: string): HistoryTicket | null {
  if (!line.trim()) return null;
  let record: unknown;
  try { record = JSON.parse(line); } catch { return null; }
  if (!isObject(record)) return null;
  const id = stringIds(record)[0];
  if (!id) return null;
  const messages = messagesOf(record);
  // 每則內容以 JSON 字串呈現：換行與引號被跳脫，客戶無法在訊息內偽造一行「客服：…」。
  const text = messages.length
    ? messages.map(message => `${STAFF_ROLES.test(message.role) ? "客服" : "客戶"}：${JSON.stringify(message.text)}`).join("\n")
    : TEXT_FIELDS.map(field => record[field]).filter((value): value is string => typeof value === "string").join("\n");
  if (!text.trim()) return null;
  const category = typeof record.category === "string" ? record.category : typeof record.label === "string" ? record.label : null;
  const hasStaff = messages.some(message => STAFF_ROLES.test(message.role)) || typeof record.staff_resolution === "string";
  return { id, category, text: text.slice(0, 12_000), hasStaff };
}

/** 這張歷史客服單是否屬於黃金測試集（ID 相同或內容重疊）。 */
export function isGolden(ticket: HistoryTicket, golden: GoldenExclusion): boolean {
  if (golden.ids.has(ticket.id)) return true;
  const print = fingerprint(ticket.text);
  return golden.fingerprints.some(item => print.includes(item));
}
