export function logShadowRelay(channelId: string, outcome: "opened" | "answered" | "drafted" | "proposed" | "learned" | "failed",
  details: { relayId?: string; proposalId?: string; stage?: string } = {}): void {
  const line = JSON.stringify({ event: "shadow_relay", channelId, outcome, ...details });
  try {
    if (outcome === "failed") console.error(line);
    else console.log(line);
  } catch { /* 日誌寫入失敗時仍繼續處理轉介。 */ }
}
