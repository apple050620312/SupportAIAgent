/** Internal provider transport. Never expose this package as an agent tool. */
export class ProviderReadError extends Error {
  /**
   * 上游拒絕請求時的說明（例如面板回傳「備份數量已達上限」）。只保留清理過的短文字，
   * 可以讓代理看到；不含請求設定或憑證。
   */
  readonly detail: string | undefined;
  constructor(readonly reason: "configuration" | "transport" | "http" | "response" | "policy", readonly httpStatus?: number, detail?: string) {
    super(`Provider read failed (${reason})`);
    this.name = "ProviderReadError";
    this.detail = detail === undefined ? undefined : publicDetail(detail);
  }
}

/** 上游錯誤說明的清理：去掉控制字元、網址與過長內容。 */
export function publicDetail(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/https?:\/\/\S+/giu, "[網址]").trim().slice(0, 300);
}

export function httpsInstallationBase(value: string): URL {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        /\.php\/?$/i.test(url.pathname)) throw new Error();
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch { throw new ProviderReadError("configuration"); }
}

export function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderReadError("response");
  }
  return value as Record<string, unknown>;
}

export function positiveId(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) &&
      BigInt(value) <= BigInt(Number.MAX_SAFE_INTEGER)) return value;
  throw new ProviderReadError("response");
}

export function count(value: unknown): number {
  if (value === 0 || value === "0") return 0;
  return Number(positiveId(value));
}

export function safeLabel(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 191 ||
      [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new ProviderReadError("response");
  return value;
}

export async function readJson(
  fetchImpl: typeof fetch, url: URL, init: RequestInit, allowNotFound = false, maxBytes = 524_288, timeoutMs = 10_000
): Promise<unknown> {
  try {
    const response = await fetchImpl(url.href, {
      ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && !response.redirected && allowNotFound) return null;
      throw new ProviderReadError("http", response.status);
    }
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (!["application/json", "application/vnd.pterodactyl.v1+json"].includes(mime ?? "") ||
        response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderReadError("response");
    }
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let body = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new ProviderReadError("response");
        body += decoder.decode(value, { stream: true });
      }
      try {
        return JSON.parse(body + decoder.decode()) as unknown;
      } catch {
        throw new ProviderReadError("response");
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch (error: unknown) {
    if (error instanceof ProviderReadError) throw error;
    // No request configuration, upstream body or credential-bearing cause retained.
    throw new ProviderReadError("transport");
  }
}
