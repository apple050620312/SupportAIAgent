/**
 * 真人客服的服務時間（台灣時間）：平日（週一～週五）07:00～22:00，假日（週六、週日）09:00～24:00。
 * 2026-12-17 擁有者決定：開單機器人不再發「非上班時間」公告，改由 AI 在需要找真人卻不在服務時間時告訴客戶。
 * AI 本身 24 小時都會回覆。國定假日沒有另外處理。
 */
export const SERVICE_HOURS_TEXT = "平日（週一～週五）07:00～22:00；假日（週六、週日）09:00～24:00（台灣時間）";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

/** 換算成台灣時間（UTC+8，台灣沒有日光節約時間）。 */
function taipei(now: Date): { day: number; minutes: number; text: string } {
  const local = new Date(now.getTime() + 8 * 60 * 60_000);
  const day = local.getUTCDay();
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return { day, minutes, text: `${local.toISOString().slice(0, 16).replace("T", " ")}（星期${WEEKDAYS[day]}）` };
}

export function isServiceHours(now: Date): boolean {
  const { day, minutes } = taipei(now);
  const weekend = day === 0 || day === 6;
  return weekend ? minutes >= 9 * 60 : minutes >= 7 * 60 && minutes < 22 * 60;
}

/** 給 AI 看的一行：台灣現在幾點、是不是真人客服服務時間。 */
export function serviceHoursLine(now: Date): string {
  return `台灣時間：${taipei(now).text}，目前${isServiceHours(now) ? "是" : "不是"}真人客服服務時間（${SERVICE_HOURS_TEXT}）`;
}
