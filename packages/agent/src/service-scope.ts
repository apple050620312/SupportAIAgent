/**
 * 服務範圍：知識適用於哪一種服務。客服單開單訊息會帶服務名稱（例如「#4644 - 臺灣｜Minecraft 高效主機 - TW-S-12G」），
 * 升級產品的分類則帶方案代號（例如「帳務支援 - 升級產品 - TW-P-2」）。
 * 知識依此標記適用範圍，檢索時不讓其他服務的知識混進來（例如 Palworld 的設定拿去回答 Minecraft）。
 */

export interface ServiceScope {
  /** 服務種類，例如「Minecraft Java 版」；null 表示適用全部服務或不確定。 */
  readonly kind: string | null;
  /** 產品線，例如「Minecraft 性能主機」；null 表示適用整個服務種類。 */
  readonly line: string | null;
}

export const ALL_SERVICES: ServiceScope = { kind: null, line: null };

interface ProductLine {
  readonly line: string; readonly kind: string; readonly codes: readonly string[]; readonly match: RegExp;
  /** false：同一服務種類的知識通用，不分產品線。 */
  readonly trackLine?: false;
}

/**
 * Coffee Host 的產品線（依歷史客服單的服務名稱整理）。代號比對時取最長的前綴。
 * 2026-12-09 擁有者確認：Minecraft Java 版各方案的知識全部通用，不分產品線；VPS 的 EPYC 與 Xeon 也通用；基岩版與抗攻擊服務各自獨立。
 * 只有一種產品的服務也不分產品線（trackLine: false），避免同一服務的知識因有無標產品線被拆成兩群。
 */
export const PRODUCT_LINES: readonly ProductLine[] = [
  { line: "Minecraft 超值主機", kind: "Minecraft Java 版", codes: ["TW-E"], match: /Minecraft\s*超值/u, trackLine: false },
  { line: "Minecraft 輕量主機", kind: "Minecraft Java 版", codes: ["TW-L"], match: /Minecraft\s*輕量/u, trackLine: false },
  { line: "Minecraft 高效主機", kind: "Minecraft Java 版", codes: ["TW-S"], match: /Minecraft\s*高效/u, trackLine: false },
  { line: "Minecraft 性能主機", kind: "Minecraft Java 版", codes: ["TW-P"], match: /Minecraft\s*性能/u, trackLine: false },
  { line: "Minecraft 極致主機", kind: "Minecraft Java 版", codes: ["TW-X"], match: /Minecraft\s*極致/u, trackLine: false },
  { line: "Minecraft 基岩版主機", kind: "Minecraft 基岩版", codes: ["TW-BR"], match: /基岩/u, trackLine: false },
  { line: "Minecraft 抗攻擊服務", kind: "Minecraft 抗攻擊服務", codes: [], match: /抗攻擊服務/u, trackLine: false },
  { line: "Palworld 幻獸帕魯", kind: "Palworld", codes: ["TW-PW"], match: /Palworld|幻獸帕魯/iu, trackLine: false },
  { line: "Hytale 雲端主機", kind: "Hytale", codes: ["TW-HT"], match: /Hytale/iu, trackLine: false },
  { line: "EPYC VPS 雲端主機", kind: "VPS 雲端主機", codes: ["TW-VPS-E"], match: /EPYC\s*VPS/iu, trackLine: false },
  { line: "Xeon VPS 雲端主機", kind: "VPS 雲端主機", codes: ["TW-VPS-X"], match: /Xeon\s*VPS/iu, trackLine: false },
  { line: "Discord 機器人主機", kind: "Discord 機器人主機", codes: ["US-Bot"], match: /Discord\s*機器人/iu, trackLine: false },
  { line: "DirectAdmin 網頁主機", kind: "DirectAdmin 網頁主機", codes: ["SG-DA"], match: /DirectAdmin|網頁主機/iu, trackLine: false }
];

export const SERVICE_KINDS: readonly string[] = [...new Set(PRODUCT_LINES.map(product => product.kind))];
/** 需要區分的產品線（通用的不列，模型也不能選）。 */
export const SERVICE_LINES: readonly string[] = PRODUCT_LINES.filter(product => product.trackLine !== false).map(product => product.line);

function scopeOfProduct(product: ProductLine): ServiceScope {
  return { kind: product.kind, line: product.trackLine === false ? null : product.line };
}

const byLine = new Map(PRODUCT_LINES.map(product => [product.line, product]));

/** 方案代號（例如 TW-P-2、TW-VPS-E-4）對應的產品線。 */
export function scopeFromPlanCode(code: string): ServiceScope | null {
  const upper = code.trim().toUpperCase();
  let best: ProductLine | null = null;
  let length = 0;
  for (const product of PRODUCT_LINES) {
    for (const prefix of product.codes) {
      const candidate = prefix.toUpperCase();
      if ((upper === candidate || upper.startsWith(`${candidate}-`)) && candidate.length > length) { best = product; length = candidate.length; }
    }
  }
  return best ? scopeOfProduct(best) : null;
}

/** 服務名稱（可含「#編號 - 」前綴與「 - 方案代號」後綴）對應的產品線。 */
export function scopeFromProduct(title: string): ServiceScope | null {
  const name = title.replace(/^#\d+\s*-\s*/u, "").trim();
  const code = /\s-\s*([A-Za-z][A-Za-z0-9-]*)\s*$/u.exec(name)?.[1];
  const byCode = code ? scopeFromPlanCode(code) : null;
  if (byCode) return byCode;
  const product = PRODUCT_LINES.find(item => item.match.test(name));
  return product ? scopeOfProduct(product) : null;
}

/** 客服單的服務範圍：先看開單帶的服務名稱，再看分類裡的方案代號。 */
export function scopeOfTicket(category: string | null | undefined, product: string | null | undefined): ServiceScope {
  const fromProduct = product ? scopeFromProduct(product) : null;
  if (fromProduct) return fromProduct;
  const code = category ? /-\s*([A-Za-z]{2,}(?:-[A-Za-z0-9]+)+)\s*$/u.exec(category)?.[1] : undefined;
  return (code ? scopeFromPlanCode(code) : null) ?? ALL_SERVICES;
}

/** 整理模型給的範圍：只接受已知的種類與產品線，產品線一定要屬於該種類。 */
export function normalizeScope(kind: string | null | undefined, line: string | null | undefined): ServiceScope {
  const product = line ? byLine.get(line) : undefined;
  if (product) return scopeOfProduct(product);
  return kind && SERVICE_KINDS.includes(kind) ? { kind, line: null } : ALL_SERVICES;
}

export function scopeLabel(scope: ServiceScope): string {
  return scope.line ?? scope.kind ?? "全部服務";
}

/** 知識能不能用在這張客服單：服務種類不同就不能用；客服單沒有指定服務時全部可用。 */
export function scopeCompatible(knowledge: ServiceScope, ticket: ServiceScope | null | undefined): boolean {
  return !knowledge.kind || !ticket?.kind || knowledge.kind === ticket.kind;
}

export function sameScope(left: ServiceScope, right: ServiceScope): boolean {
  return (left.kind ?? null) === (right.kind ?? null) && (left.line ?? null) === (right.line ?? null);
}
