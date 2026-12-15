import { createInterface } from "node:readline";
import { scopeFromProduct } from "@support-ai-agent/agent";

/**
 * 主控台除錯指令：WHMCS API 有 IP 限制，只有 panel 打得到，所以對真實資料的調試從 panel 主控台輸入指令、看輸出。
 * 指令一律唯讀（不寫入 WHMCS、不寄信），輸出不含客戶個資。一行一個指令，輸出寫到 log（panel-agent.log）。
 */
export interface ConsoleCatalog {
  allProducts(): Promise<readonly { productId: string | null; groupId: string | null; group: string | null; type: string | null; name: string | null;
    module: string | null; payType: string | null; hidden: boolean; retired: boolean }[]>;
  emailTemplates(type?: string): Promise<readonly { id: string | null; name: string | null; subject: string | null; custom: boolean }[]>;
}

type Log = (entry: Record<string, unknown>) => void;

const HELP = [
  "order help：列出可用指令",
  "order products：列出 WHMCS 全部產品（ID、群組、類型、開通模組、隱藏／停售）與對應的服務種類",
  "order templates [type]：列出信件範本名稱（預設 general）"
];

export async function runConsoleCommand(line: string, catalog: ConsoleCatalog, log: Log): Promise<boolean> {
  const [scope, command, ...args] = line.trim().split(/\s+/u);
  if (scope !== "order") return false;
  switch (command) {
    case undefined:
    case "help":
      log({ event: "console", command: "order help", lines: HELP });
      return true;
    case "products": {
      const products = await catalog.allProducts();
      for (const product of products) {
        const kind = product.name ? scopeFromProduct(product.name)?.kind ?? null : null;
        log({ event: "console_product", ...product, serviceKind: kind });
      }
      log({ event: "console", command: "order products", count: products.length });
      return true;
    }
    case "templates": {
      const templates = await catalog.emailTemplates(args[0] ?? "general");
      for (const template of templates) log({ event: "console_template", ...template });
      log({ event: "console", command: "order templates", count: templates.length });
      return true;
    }
    default:
      log({ event: "console", error: `未知的指令：${command}`, lines: HELP });
      return true;
  }
}

/** 讀主控台輸入（stdin）；不是除錯指令的輸入（例如面板的停止指令）一律忽略。 */
export function attachConsole(catalog: ConsoleCatalog, log: Log, input: NodeJS.ReadableStream = process.stdin): () => void {
  const reader = createInterface({ input, terminal: false });
  reader.on("line", line => {
    void runConsoleCommand(line, catalog, log).catch((error: unknown) =>
      log({ event: "console", command: line.trim().slice(0, 80), error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
  });
  return () => reader.close();
}
