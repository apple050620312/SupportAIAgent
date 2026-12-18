/**
 * 公告與即時狀態（2026-12-18 擁有者要求）：把 Discord 的服務公告、維護公告、客戶公告與即時狀態（HetrixTools 監控）
 * 整理成給 AI 看的文字。這裡只有純函式（解析與彙整），讀 Discord 的部分在 scripts/lib/service-status.ts。
 */

export type StatusChannelKind = "status" | "maintenance" | "service" | "customer";

export interface StatusMessage {
  readonly channelId: string;
  readonly kind: StatusChannelKind;
  readonly at: number;
  readonly content: string;
  readonly embeds: readonly { readonly title?: string | null; readonly description?: string | null }[];
}

/** 即時狀態：監控目標最新的狀態。 */
export interface MonitorState {
  readonly target: string;
  readonly up: boolean;
  readonly at: number;
  readonly downtime?: string;
}

/** 維護、異常或客戶公告。 */
export interface Notice {
  readonly channelId: string;
  readonly kind: StatusChannelKind;
  readonly at: number;
  readonly title: string;
  readonly affected?: string;
  readonly start?: number;
  readonly end?: number;
  readonly status?: string;
  readonly finished: boolean;
  readonly text: string;
}

const MONITOR = /^(.+?) is now (UP|DOWN)\b/imu;
const TIMESTAMP = /<t:(\d{9,12})(?::[tTdDfFR])?>/gu;

/** 台灣時間的「MM-DD HH:mm」。 */
export function taipeiTime(ms: number): string {
  return new Date(ms + 8 * 60 * 60_000).toISOString().slice(5, 16).replace("T", " ");
}

/** 把 Discord 時間戳 <t:秒數:格式> 換成台灣時間文字。 */
export function expandTimestamps(text: string): string {
  return text.replace(TIMESTAMP, (_, seconds: string) => `${taipeiTime(Number(seconds) * 1000)}（台灣時間）`);
}

function messageText(message: StatusMessage): string {
  return [message.content, ...message.embeds.flatMap(embed => [embed.title ?? "", embed.description ?? ""])].filter(Boolean).join("\n").trim();
}

/** 即時狀態頻道：每個監控目標只留最新的一則。 */
export function monitorStates(messages: readonly StatusMessage[]): MonitorState[] {
  const latest = new Map<string, MonitorState>();
  for (const message of [...messages].sort((a, b) => a.at - b.at)) {
    if (message.kind !== "status") continue;
    const text = messageText(message);
    const match = MONITOR.exec(text);
    if (!match) continue;
    const downtime = /Downtime:\s*([^\n]+)/iu.exec(text)?.[1]?.trim();
    latest.set(match[1]!.trim(), { target: match[1]!.trim(), up: match[2]!.toUpperCase() === "UP", at: message.at, ...(downtime ? { downtime } : {}) });
  }
  return [...latest.values()];
}

const FINISHED = /已完成|已恢復|已結束|完成|resolved|completed/iu;
const ONGOING = /進行中|處理中|維護中|調查中|未完成|ongoing|in progress/iu;

/** 公告：標題（第一行的 # 標題）、影響服務、時間範圍與狀態。 */
export function parseNotice(message: StatusMessage): Notice | null {
  const raw = messageText(message);
  if (!raw) return null;
  const firstLine = raw.split("\n").find(line => line.trim())?.replace(/^#+\s*/u, "").trim() ?? "";
  const field = (names: string) => new RegExp(`(?:${names})\\s*[：:]\\s*([^\\n]+)`, "u").exec(raw)?.[1]?.trim();
  const timeLine = field("維護時間|異常時間|時間");
  const stamps = [...(timeLine ?? "").matchAll(TIMESTAMP)].map(match => Number(match[1]) * 1000);
  const status = field("維護狀態|目前狀態|狀態")?.replace(/[_*]/gu, "").trim();
  // 只回一個「已完成」的後續訊息不算公告。
  if (raw.length < 12 && FINISHED.test(raw)) return null;
  return {
    channelId: message.channelId, kind: message.kind, at: message.at, title: firstLine.slice(0, 80),
    ...(field("影響服務|影響|節點") ? { affected: field("影響服務|影響|節點")!.slice(0, 200) } : {}),
    ...(stamps[0] ? { start: stamps[0] } : {}), ...(stamps[1] ? { end: stamps[1] } : {}),
    ...(status ? { status: status.slice(0, 40) } : {}),
    finished: status ? FINISHED.test(status) && !ONGOING.test(status) : false,
    text: expandTimestamps(raw).slice(0, 1_200)
  };
}

/** 這則公告現在還在進行嗎：狀態沒寫完成，而且還沒過結束時間（沒寫時間的，發布 12 小時內才算）。 */
export function isActive(notice: Notice, now: number): boolean {
  if (notice.finished) return false;
  if (notice.end) return now <= notice.end + 30 * 60_000 && (!notice.start || now >= notice.start - 2 * 60 * 60_000);
  if (notice.start) return now >= notice.start - 2 * 60 * 60_000 && now <= notice.start + 12 * 60 * 60_000;
  return now - notice.at <= 12 * 60 * 60_000;
}

/** 每輪自動附上的「目前進行中的維護與異常」；沒有就回傳 undefined。 */
export function activeStatusSummary(messages: readonly StatusMessage[], now: number, includeCustomer: boolean): string | undefined {
  const down = monitorStates(messages).filter(state => !state.up);
  const notices = messages.filter(message => (message.kind === "maintenance" || (includeCustomer && message.kind === "customer")))
    .map(parseNotice).filter((notice): notice is Notice => !!notice && isActive(notice, now));
  if (!down.length && !notices.length) return undefined;
  const lines: string[] = [];
  for (const state of down) lines.push(`- 監控顯示 ${state.target} 目前離線（${taipeiTime(state.at)} 起）`);
  for (const notice of notices) {
    lines.push(`- ${notice.title}${notice.affected ? `｜影響：${notice.affected}` : ""}${notice.start ? `｜時間：${taipeiTime(notice.start)}～${notice.end ? taipeiTime(notice.end) : ""}` : ""}${notice.status ? `｜狀態：${notice.status}` : ""}（公告 <#${notice.channelId}>）`);
  }
  return lines.join("\n");
}

/** service_announcements 工具的完整內容：即時狀態、最近的維護與公告；keyword 可篩選節點或服務名稱。 */
export function statusReport(messages: readonly StatusMessage[], now: number, includeCustomer: boolean, keyword?: string): string {
  const word = keyword?.trim().toLowerCase();
  const match = (text: string) => !word || text.toLowerCase().includes(word);
  const states = monitorStates(messages).filter(state => match(state.target));
  const notices = messages.filter(message => message.kind !== "status" && (includeCustomer || message.kind !== "customer"))
    .map(parseNotice).filter((notice): notice is Notice => !!notice && match(notice.text))
    .sort((a, b) => b.at - a.at).slice(0, 12);
  const label: Record<StatusChannelKind, string> = { status: "即時狀態", maintenance: "維護公告", service: "服務公告", customer: "客戶公告" };
  const parts = [
    `即時狀態（HetrixTools 監控，每個目標最新一次變化）：\n${states.length
      ? states.map(state => `- ${state.target}：${state.up ? "正常" : "離線"}（${taipeiTime(state.at)}${state.up && state.downtime ? `恢復，先前離線 ${state.downtime}` : ""}）`).join("\n")
      : "（最近 14 天沒有狀態變化紀錄）"}`,
    `最近的公告：\n${notices.length
      ? notices.map(notice => `- [${label[notice.kind]}｜${taipeiTime(notice.at)} 發布${notice.kind === "service" ? "" : `｜${isActive(notice, now) ? "進行中" : notice.finished ? "已完成" : "已結束"}`}] <#${notice.channelId}>\n  ${notice.text.replace(/\n+/gu, " ／ ").slice(0, 500)}`).join("\n")
      : "（沒有符合的公告）"}`
  ];
  return parts.join("\n\n");
}

/** 公告與即時狀態的來源（由 Discord 介接實作）。includeCustomer：是否包含只有客戶看得到的客戶公告。 */
export interface StatusBoard {
  active(includeCustomer: boolean): Promise<string | undefined>;
  report(includeCustomer: boolean, keyword?: string): Promise<string>;
}
