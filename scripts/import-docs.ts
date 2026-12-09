/**
 * 把 Coffee-Host/docs 的官方說明文件轉成代理用的 Markdown 知識庫（SUPPORT_KNOWLEDGE_ROOT，預設 knowledge/）。
 * - MDX 元件轉成純文字（Callout 變成粗體標題段落、分頁與卡片保留標題與連結）。
 * - 截圖交給看圖模型寫成文字說明（照畫面上的按鈕與欄位名稱），結果依圖片內容快取在 .agent-data/doc-image-captions.json。
 * - 每頁開頭附上官方網址，代理可以給客戶連結。
 * 轉完後執行 node --env-file=.env.agent --import tsx scripts/build-kb-index.ts 重建向量索引。
 *
 * 用法：node --import tsx scripts/import-docs.ts [--source D:/GitHub/Coffee-Host/docs] [--out knowledge] [--concurrency N，預設 AGENT_CONCURRENCY] [--no-images]
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { generateText } from "ai";
import { createAgentModel } from "@support-ai-agent/agent";
import { supportKnowledgeRoot } from "./lib/knowledge-setup.js";

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
for (const file of [".env.agent", ".env.ticket-support"]) {
  try { process.loadEnvFile(file); break; } catch { /* 檔案不存在 */ }
}

const { values: args } = parseArgs({ options: {
  source: { type: "string" }, out: { type: "string" }, concurrency: { type: "string" }, "no-images": { type: "boolean", default: false }
} });
const sourceRoot = resolve(args.source ?? "../../Coffee-Host/docs");
const contentRoot = join(sourceRoot, "content", "docs");
const publicRoot = join(sourceRoot, "public");
const outRoot = resolve(args.out ?? supportKnowledgeRoot(process.env));
const SITE = "https://docs.coffeehost.net";
const captionPath = resolve(".agent-data/doc-image-captions.json");
const MEDIA: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };

const CAPTION_SYSTEM = `你在替 Coffee Host 官方說明文件的截圖寫文字說明，讓看不到圖片的客服 AI 也能照著教學帶客戶操作。
用繁體中文寫一到三句，只描述與這段教學有關的內容：畫面是哪裡（例如管理面板的哪一頁、Windows 的哪個視窗）、要點的按鈕或選單（照畫面上的原文）、要填的欄位與數值、標示出來的位置。
看不清楚的不要猜。不要描述配色或裝飾，不要寫出個人資料、帳號、金鑰或 IP。只輸出說明文字。`;

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(entries.map(entry => entry.isDirectory() ? walk(join(directory, entry.name)) : Promise.resolve([join(directory, entry.name)])));
  return files.flat();
}

/** 文件路徑對應的官方網址。 */
function pageUrl(file: string): string {
  const path = relative(contentRoot, file).split(sep).join("/").replace(/\.mdx?$/u, "").replace(/(^|\/)index$/u, "");
  return `${SITE}/docs${path ? `/${path}` : ""}`;
}

function frontmatter(text: string): { data: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/u.exec(text);
  if (!match) return { data: {}, body: text };
  const data: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/u)) {
    const pair = /^(\w+):\s*(.*)$/u.exec(line);
    if (pair) data[pair[1]!] = pair[2]!.replace(/^["']|["']$/gu, "").trim();
  }
  return { data, body: text.slice(match[0].length) };
}

function attribute(tag: string, name: string): string | undefined {
  return new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)'|\\{["'\`]([^"'\`]*)["'\`]\\})`, "u").exec(tag)?.slice(1).find(value => value !== undefined);
}

const CALLOUT_LABEL: Readonly<Record<string, string>> = { warn: "注意", warning: "注意", error: "重要", info: "說明", tip: "提示" };

/** 一行 MDX（非程式碼區塊）轉成純 Markdown；圖片先換成佔位符。 */
function convertLine(line: string, images: string[]): string {
  if (/^\s*(import|export)\s/u.test(line)) return "";
  let out = line;
  // 圖片：Markdown 與 <img>。
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/gu, (_all, alt: string, src: string) => `\uE000IMG${images.push(src) - 1}|${alt}\uE000`);
  out = out.replace(/<img\b[^>]*>/giu, tag => {
    const src = attribute(tag, "src");
    return src ? `\uE000IMG${images.push(src) - 1}|${attribute(tag, "alt") ?? ""}\uE000` : "";
  });
  // 站內連結改成完整網址。
  out = out.replace(/\]\((\/docs[^)\s]*)\)/gu, (_all, path: string) => `](${SITE}${path})`);
  out = out.replace(/<Callout\b[^>]*>/gu, tag => {
    const label = CALLOUT_LABEL[attribute(tag, "type") ?? "info"] ?? "說明";
    const title = attribute(tag, "title");
    return `\n**${label}${title ? `：${title}` : ""}**\n`;
  });
  out = out.replace(/<(Card|Tab|Accordion|Step)\b[^>]*?(\/?)>/gu, (tag, _name: string, selfClosing: string) => {
    const title = attribute(tag, "title") ?? attribute(tag, "value") ?? attribute(tag, "label");
    const href = attribute(tag, "href");
    const url = href?.startsWith("/") ? `${SITE}${href}` : href;
    if (!title) return selfClosing ? "" : "\n";
    return url ? `\n- [${title}](${url})${selfClosing ? "" : "："}` : `\n**${title}**\n`;
  });
  out = out.replace(/<br\s*\/?>/giu, "\n").replace(/<\/?(b|strong)>/giu, "**");
  // HTML 表格攤平成「| 欄 | 欄」的列。
  out = out.replace(/<\/?(table|thead|tbody|tfoot|tr)\b[^>]*>/giu, "").replace(/<t[hd]\b[^>]*>/giu, "| ").replace(/<\/t[hd]>/giu, " ");
  // 其餘 JSX 元件標籤（大寫開頭）與常見 HTML 包裝標籤直接拿掉，保留內文。
  out = out.replace(/<\/?[A-Z][\w.]*\b[^>]*>/gu, "").replace(/<\/?(div|span|p|center|details|summary|kbd|u)\b[^>]*>/giu, "");
  return out;
}

function convert(body: string): { text: string; images: string[] } {
  const images: string[] = [];
  const lines: string[] = [];
  let fence: string | null = null;
  // HTML 表格先收成一列一行，再逐行轉換。
  const flat = body.replace(/<table\b[\s\S]*?<\/table>/giu, table => table.replace(/\s*\r?\n\s*/gu, " ").replace(/<\/tr>/giu, "</tr>\n"));
  for (const line of flat.split(/\r?\n/u)) {
    const marker = /^\s*(```+|~~~+)/u.exec(line)?.[1];
    if (fence) {
      lines.push(line);
      if (marker && marker.startsWith(fence)) fence = null;
      continue;
    }
    if (marker) { fence = marker; lines.push(line.trimStart()); continue; }
    // 元件內的內容常被縮排，去掉縮排以免被當成程式碼區塊。
    lines.push(convertLine(line.replace(/^\s{2,}(?=\S)/u, ""), images).replace(/^\s+(?=\|)/u, ""));
  }
  return { text: lines.join("\n").replace(/\n{3,}/gu, "\n\n").trim(), images };
}

/** 知識庫每段摘錄最多 800 字：過長的段落在空行處切開，補上「（續）」標題，讓每段都能完整建立向量。 */
function splitLongSections(document: string, limit = 700): string {
  const out: string[] = [];
  let heading = "";
  let size = 0;
  let fence = false;
  for (const line of document.split("\n")) {
    if (/^\s*(```|~~~)/u.test(line)) fence = !fence;
    const title = fence ? undefined : /^#{1,6}\s+(.+)$/u.exec(line)?.[1];
    if (title) { heading = title.replace(/（續）$/u, ""); size = 0; }
    else if (!fence && line.trim() === "" && size > limit && heading) {
      out.push("", `#### ${heading}（續）`);
      size = 0;
    }
    out.push(line);
    size += line.length + 1;
  }
  return out.join("\n");
}

// ── 截圖說明 ─────────────────────────────────────────────
const captions: Record<string, string> = JSON.parse(await readFile(captionPath, "utf8").catch(() => "{}")) as Record<string, string>;
const model = args["no-images"] ? null : createAgentModel(process.env);
let captionWrites = 0;

async function caption(src: string, context: string): Promise<string | null> {
  if (!model || !src.startsWith("/")) return null;
  const path = join(publicRoot, decodeURIComponent(src.split(/[?#]/u)[0]!));
  const mediaType = MEDIA[extname(path).toLowerCase()];
  if (!mediaType || !path.startsWith(publicRoot)) return null;
  const data = await readFile(path).catch(() => null);
  if (!data) return null;
  const key = createHash("sha256").update(data).digest("hex");
  if (captions[key]) return captions[key];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { text } = await generateText({ model, system: CAPTION_SYSTEM, abortSignal: AbortSignal.timeout(120_000),
        providerOptions: { openai: { store: false } },
        messages: [{ role: "user", content: [{ type: "text", text: `這張截圖出現在以下教學段落：\n${context}` }, { type: "file", mediaType, data }] }] });
      const value = text.trim().replace(/\s*\n\s*/gu, " ").slice(0, 400);
      if (!value) return null;
      captions[key] = value;
      if (++captionWrites % 20 === 0) await writeFile(captionPath, JSON.stringify(captions, null, 1));
      return value;
    } catch {
      await new Promise(wake => setTimeout(wake, 5_000 * (attempt + 1)));
    }
  }
  return null;
}

/** 每張圖取前面最近的標題與文字當作說明的上下文。 */
function contextFor(title: string, text: string, index: number): string {
  const before = text.slice(0, text.indexOf(`\uE000IMG${index}|`));
  const heading = [...before.matchAll(/^#{1,6}\s+(.+)$/gmu)].at(-1)?.[1];
  const tail = before.replace(/\uE000IMG\d+\|[^\uE000]*\uE000/gu, "").slice(-500).trim();
  return `頁面：${title}${heading ? ` › ${heading}` : ""}\n${tail}`;
}

// ── 轉換 ─────────────────────────────────────────────────
const files = (await walk(contentRoot)).filter(file => /\.mdx?$/u.test(file)).sort();
const pages: { out: string; title: string; url: string; text: string; images: string[] }[] = [];
for (const file of files) {
  const { data, body } = frontmatter(await readFile(file, "utf8"));
  const { text, images } = convert(body);
  const url = pageUrl(file);
  const title = data.title || /^#\s+(.+)$/mu.exec(text)?.[1] || relative(contentRoot, file);
  pages.push({ out: join(outRoot, relative(contentRoot, file).replace(/\.mdx?$/u, ".md")), title, url, text: data.description ? `${data.description}\n\n${text}` : text, images });
}

const jobs = pages.flatMap(page => page.images.map((src, index) => ({ page, src, index })));
const results = new Map<string, string | null>();
let next = 0;
const concurrency = Math.max(1, Number.parseInt(args.concurrency ?? process.env.AGENT_CONCURRENCY ?? "3", 10));
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (next < jobs.length) {
    const job = jobs[next++];
    if (!job) break;
    results.set(`${job.page.out}#${job.index}`, await caption(job.src, contextFor(job.page.title, job.page.text, job.index)));
    if (next % 25 === 0) console.log(`截圖 ${next}/${jobs.length}`);
  }
}));
await mkdir(dirname(captionPath), { recursive: true });
await writeFile(captionPath, JSON.stringify(captions, null, 1));

// 舊的轉換結果整個換掉。
await rm(outRoot, { recursive: true, force: true });
let described = 0;
for (const page of pages) {
  const text = page.text.replace(/\uE000IMG(\d+)\|([^\uE000]*)\uE000/gu, (_all, index: string, alt: string) => {
    const value = results.get(`${page.out}#${index}`);
    if (value) { described++; return `（截圖：${value}）`; }
    return alt && alt !== "圖片" && alt !== "image" ? `（截圖：${alt}）` : "";
  });
  const document = `# ${page.title}\n\n> 官方說明文件：${page.url}\n\n${text.replace(/^#\s+.+\n+/u, "")}\n`;
  await mkdir(dirname(page.out), { recursive: true });
  await writeFile(page.out, splitLongSections(document).replace(/\n{3,}/gu, "\n\n"));
}
await writeFile(join(outRoot, "README.txt"), `Coffee Host 官方說明文件（${relative(process.cwd(), sourceRoot) || sourceRoot} content/docs）自動轉換。\n截圖已由看圖模型轉成文字說明。請勿手動修改，改官方文件後重新執行 scripts/import-docs.ts。\n`);
console.log(`轉換 ${pages.length} 頁，截圖 ${jobs.length} 張（寫成說明 ${described} 張），輸出到 ${outRoot}`);
