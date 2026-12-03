import { isIP } from "node:net";
import { stripVTControlCharacters } from "node:util";

const REDACTED = "[REDACTED]";
const MAX_LOG_LINES = 100;
const MAX_LINE_LENGTH = 512;
const MAX_LOG_BYTES = 16_384;

// 欄位的值可能包含空格或其他分隔符號，從值開始遮蔽到行尾。
const CREDENTIAL_FIELD = /((?<![a-z\d])(?:(?:api|access|auth|client|refresh|session|private)[_. -]?)?(?:token|password|passwd|passphrase|pwd|key|secret|credentials?|authorization|cookie|密碼|金鑰|憑證)["']?[ \t]*[:=][ \t]*)[^\r\n]*/giu;
const PERSONAL_FIELD = /((?<![a-z\d])(?:(?:user|player|full|session)[_. -]?(?:name|id)|username|user|name|e-?mail|phone|address|ip(?:[_. -]?address)?|uuid|姓名|電子郵件|電話|地址|使用者名稱|玩家名稱)["']?[ \t]*[:=][ \t]*)[^\r\n]*/giu;

export function recentRedactedLogLines(content: string): string[] {
  const redacted = stripVTControlCharacters(content)
    .replace(/-----BEGIN [ A-Z0-9]*PRIVATE KEY-----.*?(?:-----END [ A-Z0-9]*PRIVATE KEY-----|$)/gsu, REDACTED)
    .replace(/:\/\/[^/?#\s]+@/gu, "://" + REDACTED + "@")
    .replace(CREDENTIAL_FIELD, "$1" + REDACTED)
    .replace(PERSONAL_FIELD, "$1" + REDACTED)
    .replace(/\b(?:(?:Bearer|Basic)[ \t]+\S+|(?:ptla_|ptlc_|sk-|gh[pousr]_)[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)/giu, REDACTED)
    .replace(/[\w.%+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,63}\b/giu, REDACTED)
    .replace(/(?<![\da-f:])(?:[\da-f]{0,4}:){2,7}[\da-f:.]*(?:%[\w.-]+)?/giu, (candidate) => {
      const address = candidate.replace(/\.+$/u, "");
      return isIP(address) === 6 ? REDACTED + candidate.slice(address.length) : candidate;
    })
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, REDACTED)
    .replace(/(UUID of player )\S+ is \S+/gu, "$1" + REDACTED)
    .replace(/(\]: )\S+?(?=\[\/| (?:joined the game|left the game|lost connection:))/gu, "$1" + REDACTED)
    .replace(/(\]: )(?:\S+ issued server command:|(?:\[Not Secure\] )?<[^>\r\n]+>)[^\r\n]*/gu, "$1" + REDACTED);

  const lines: string[] = [];
  let bytes = 0;
  for (const rawLine of redacted.split(/\r\n?|\n/u).reverse()) {
    if (lines.length === MAX_LOG_LINES) break;
    if (!rawLine.trim()) continue;
    const line = rawLine.slice(0, MAX_LINE_LENGTH).toWellFormed();
    const size = Buffer.byteLength(line) + (lines.length === 0 ? 0 : 1);
    if (bytes + size > MAX_LOG_BYTES) break;
    lines.push(line);
    bytes += size;
  }
  return lines.reverse();
}
