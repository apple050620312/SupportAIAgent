import type { FilePart } from "ai";

/** 一輪最多給模型看的圖片數（取最近的）。 */
export const MAX_TURN_IMAGES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** 只下載 Discord 附件網址，避免模型或客戶讓伺服器去抓任意網址（SSRF）。 */
const ALLOWED_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);

export interface LoadedImage { readonly data: Uint8Array; readonly mediaType: string }

export interface ImageLoader {
  /** 下載失敗、格式或大小不符時回傳 null，不丟錯。 */
  load(url: string, signal?: AbortSignal): Promise<LoadedImage | null>;
}

export function isAllowedImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && ALLOWED_HOSTS.has(parsed.hostname) && !parsed.username && !parsed.password && !parsed.port;
  } catch { return false; }
}

/** 從 Discord CDN 下載圖片：限 https、限主機、不跟隨轉址、限格式與大小。 */
export function discordImageLoader(fetchImpl: typeof fetch = fetch): ImageLoader {
  return {
    async load(url, signal) {
      if (!isAllowedImageUrl(url)) return null;
      const timeout = AbortSignal.timeout(15_000);
      try {
        const response = await fetchImpl(url, { redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
        const declared = Number(response.headers.get("content-length") ?? "0");
        if (!response.ok || !IMAGE_TYPES.has(mediaType) || declared > MAX_IMAGE_BYTES) return null;
        const data = new Uint8Array(await response.arrayBuffer());
        return data.byteLength && data.byteLength <= MAX_IMAGE_BYTES ? { data, mediaType } : null;
      } catch { return null; }
    }
  };
}

/** data URL（歷史客服單匯出內嵌的圖片）轉成模型的檔案片段；格式不符回傳 null。 */
export function dataUrlPart(dataUrl: string): FilePart | null {
  const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl);
  return match ? { type: "file", mediaType: match[1]!.replace("jpg", "jpeg"), data: match[2]! } : null;
}
