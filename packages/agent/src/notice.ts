import { generateText, type LanguageModel } from "ai";
import type { TicketRecord, TranscriptMessage } from "@support-ai-agent/store";
import { renderTranscript } from "./prompt.js";

/**
 * 依當下情況寫給客戶的短訊息（2026-12-16 擁有者要求：等待安撫、結單提醒這類通知不要每次都一樣）。
 * 寫不出來或太長時回傳 null，呼叫端改用固定文字。
 */
export type NoticeWriter = (input: { ticket: TicketRecord; transcript: readonly TranscriptMessage[]; instruction: string; signal?: AbortSignal }) => Promise<string | null>;

const SYSTEM = [
  "你是超大咖託管的客服 AI。依照指示寫一則給客戶的簡短訊息：1～3 句、繁體中文（台灣用語）、語氣自然親切，配合這張客服單的內容，每次措辭都不一樣，可以用一個表情符號。",
  "只輸出訊息本身：不要加引號或前言，不要 @ 任何人，不要附網址，不要編造承諾、金額、期限或處理結果，也不要透露內部流程或同事的名字。"
].join("\n");

export function createNoticeWriter(model: LanguageModel): NoticeWriter {
  return async ({ transcript, instruction, signal }) => {
    const { text } = await generateText({ model, system: SYSTEM, ...(signal ? { abortSignal: signal } : {}),
      prompt: `<對話紀錄>\n${renderTranscript(transcript.slice(-30))}\n</對話紀錄>\n\n${instruction}` });
    const message = text.trim().replace(/^["「『]|["」』]$/gu, "").replace(/<@!?&?\d+>/gu, "").trim();
    return message && message.length <= 600 ? message : null;
  };
}
