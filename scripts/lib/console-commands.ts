import { createInterface } from "node:readline";
import { scopeFromProduct, type StatusBoard } from "@support-ai-agent/agent";
import type { OrderReviewService } from "../../apps/support-core/dist/src/services/order-review-service.js";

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
  "order templates [type]：列出信件範本名稱（預設 general）",
  "order pending：列出待審訂單（編號、金額、付款狀態、產品與開通模組；不含姓名、地址）",
  "order review <訂單ID>：跑一次完整審核並印出結論與理由（唯讀：不接受、不寄信、不貼卡、不記錄）",
  "status board [關鍵字]：印出 AI 看到的公告與即時狀態（含進行中的維護與離線目標）"
];

export async function runConsoleCommand(line: string, catalog: ConsoleCatalog, log: Log, orders?: OrderReviewService): Promise<boolean> {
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
    case "pending": {
      if (!orders) { log({ event: "console", command: "order pending", error: "訂單審核服務沒有接上" }); return true; }
      const pending = await orders.pendingOrders();
      for (const order of pending) {
        log({ event: "console_order", orderId: order.orderId, number: order.number, date: order.date, amount: order.amount, paymentStatus: order.paymentStatus,
          items: order.items.map(item => `${item.name ?? "?"}［${item.itemType ?? "?"}／${item.module === null ? "目錄找不到" : item.module || "無開通模組"}］`) });
      }
      log({ event: "console", command: "order pending", count: pending.length });
      return true;
    }
    case "review": {
      const orderId = args[0] ?? "";
      if (!orders || !/^[1-9][0-9]{0,15}$/u.test(orderId)) { log({ event: "console", command: "order review", error: "用法：order review <訂單ID>" }); return true; }
      const result = await orders.review(orderId, AbortSignal.timeout(90_000));
      log({ event: "console_review", orderId: result.orderId, number: result.number, verdict: result.verdict, issue: result.issue, reasons: result.reasons,
        items: result.summary.items, amount: result.summary.amount, paymentStatus: result.summary.paymentStatus });
      return true;
    }
    default:
      log({ event: "console", error: `未知的指令：${command}`, lines: HELP });
      return true;
  }
}

/** 讀主控台輸入（stdin）；不是除錯指令的輸入（例如面板的停止指令）一律忽略。 */
export function attachConsole(catalog: ConsoleCatalog, log: Log, input: NodeJS.ReadableStream = process.stdin, orders?: OrderReviewService,
  statusBoard?: StatusBoard): () => void {
  const reader = createInterface({ input, terminal: false });
  reader.on("line", line => {
    // status board [關鍵字]：印出 AI 看到的公告與即時狀態（客服單的範圍），確認頻道讀得到。
    const [scope, command, keyword] = line.trim().split(/\s+/u);
    if (scope === "status" && command === "board" && statusBoard) {
      void Promise.all([statusBoard.active(true), statusBoard.report(true, keyword)])
        .then(([active, report]) => log({ event: "console", command: "status board", active: active ?? "（目前沒有進行中的維護或異常）", lines: report.split("\n").slice(0, 60) }))
        .catch((error: unknown) => log({ event: "console", command: "status board", error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    void runConsoleCommand(line, catalog, log, orders).catch((error: unknown) =>
      log({ event: "console", command: line.trim().slice(0, 80), error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }));
  });
  return () => reader.close();
}
