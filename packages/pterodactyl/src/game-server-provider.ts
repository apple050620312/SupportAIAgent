import { Value } from "@sinclair/typebox/value";
import {
  isCanonicalDiscordSnowflake, MutationOperationSchema,
  type ActorContext, type FileContentsResponse, type FileListResponse, type GameServer,
  type HostingService, type MutationOperation, type ServerQuery, ServerQuerySchema, type RedactedServerLogs, type ServerResources, type ServerStatus, type StartupConfigResponse
} from "@support-ai-agent/contracts";
import { count, httpsInstallationBase, positiveId, ProviderReadError, readJson, record, safeLabel } from "@support-ai-agent/provider-http";
import { recentRedactedLogLines } from "./server-log-lines.js";
import { consoleSession, eggOverview, executeExtended, installStatus, installWatch, panelConfig, queryServer, type PanelHttp } from "./server-control.js";

export interface ReadOnlyPterodactylConfig {
  readonly baseUrl: string;
  readonly applicationApiKey: string;
  readonly clientApiKey: string;
  /** Operator must confirm this deployed WHMCS module convention before enabling. */
  readonly externalIdStrategy: "whmcs-service-id";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const states: Readonly<Record<string, ServerStatus>> = {
  running: "running", offline: "offline", stopped: "offline", starting: "starting", stopping: "stopping"
};
const MAX_FILE_BYTES = 262_144;
/** 讀日誌時保留的結尾大小與最多讀取量。 */
const LOG_TAIL_BYTES = 131_072;
const LOG_MAX_BYTES = 64 * 1024 * 1024;
/** 面板狀態（Application API 的 status）中仍允許查詢的種類。suspended 不在內。 */
const PANEL_STATES = new Set(["installing", "install_failed", "reinstall_failed", "restoring_backup"]);

/** 容器內的伺服器根目錄；面板 API 的 / 就是這裡，日誌裡常見的 /home/container/xxx 要轉成 /xxx。 */
const CONTAINER_ROOT = "/home/container";

function safePath(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || !value.startsWith("/") ||
      value.includes("\0") || value.includes("\r") || value.includes("\n") || value.split("/").some((part) => part === "..")) {
    throw new ProviderReadError("policy");
  }
  if (value === CONTAINER_ROOT || value === `${CONTAINER_ROOT}/`) return "/";
  return value.startsWith(`${CONTAINER_ROOT}/`) ? value.slice(CONTAINER_ROOT.length) : value;
}

function nonnegative(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new ProviderReadError("response");
  return value;
}

function limitBytes(value: unknown): number | undefined {
  const bytes = count(value) * 1_048_576;
  if (!Number.isSafeInteger(bytes)) throw new ProviderReadError("response");
  return bytes === 0 ? undefined : bytes;
}

/** Read-only adapter for the verified Pterodactyl 1.15.1 API routes. */
export class PterodactylGameServerProvider {
  #base: URL;
  #applicationKey: string;
  #clientKey: string;
  #fetch: typeof fetch;
  constructor(config: ReadOnlyPterodactylConfig, fetchImpl: typeof fetch = fetch) {
    this.#base = httpsInstallationBase(config.baseUrl);
    if (!config.applicationApiKey.trim() || !config.clientApiKey.trim() ||
        config.externalIdStrategy !== "whmcs-service-id") throw new ProviderReadError("configuration");
    this.#applicationKey = config.applicationApiKey;
    this.#clientKey = config.clientApiKey;
    this.#fetch = fetchImpl;
  }

  async findForOwnedService(service: HostingService, actor: ActorContext): Promise<GameServer | null> {
    if (!isCanonicalDiscordSnowflake(actor.actor.discordUserId)) throw new ProviderReadError("policy");
    if (service.runtimeProvider !== "pterodactyl" || service.status !== "active") return null;
    if (!service.serviceRef.startsWith("whmcs-service:")) throw new ProviderReadError("policy");
    const externalId = positiveId(service.serviceRef.slice("whmcs-service:".length));
    const mapping = await readJson(this.#fetch,
      new URL(`api/application/servers/external/${externalId}`, this.#base), {
        method: "GET", headers: this.headers(this.#applicationKey)
      }, true);
    if (mapping === null) return null;
    const envelope = record(mapping);
    if (envelope.object !== "server") throw new ProviderReadError("response");
    const attributes = record(envelope.attributes);
    const uuid = attributes.uuid;
    // 停權一律拒絕；安裝中、安裝失敗、還原備份中仍可查詢（用戶端 API 這時會回 409，狀態改用 Application API 的 status）。
    const panelStatus = attributes.status === null || attributes.status === undefined ? null : attributes.status;
    if (positiveId(attributes.external_id) !== externalId || typeof uuid !== "string" || !UUID.test(uuid) ||
        attributes.suspended !== false || (panelStatus !== null && !PANEL_STATES.has(panelStatus as string))) {
      throw new ProviderReadError("policy");
    }
    positiveId(attributes.id);
    const limits = record(attributes.limits);
    const memoryLimitBytes = limitBytes(limits.memory);
    const diskLimitBytes = limitBytes(limits.disk);
    if (panelStatus !== null) {
      return {
        serverRef: `pterodactyl:${uuid}`, serviceRef: service.serviceRef, displayName: safeLabel(attributes.name),
        status: panelStatus as ServerStatus,
        resources: { memoryBytes: 0, cpuPercent: 0, diskBytes: 0,
          ...(memoryLimitBytes === undefined ? {} : { memoryLimitBytes }), ...(diskLimitBytes === undefined ? {} : { diskLimitBytes }) }
      };
    }
    const statsEnvelope = record(await readJson(this.#fetch,
      new URL(`api/client/servers/${uuid}/resources`, this.#base), {
        method: "GET", headers: this.headers(this.#clientKey)
      }));
    if (statsEnvelope.object !== "stats") throw new ProviderReadError("response");
    const stats = record(statsEnvelope.attributes);
    if (stats.is_suspended !== false || typeof stats.current_state !== "string") throw new ProviderReadError("policy");
    const raw = record(stats.resources);
    const resources: ServerResources = {
      memoryBytes: count(raw.memory_bytes), cpuPercent: nonnegative(raw.cpu_absolute), diskBytes: count(raw.disk_bytes),
      ...(memoryLimitBytes === undefined ? {} : { memoryLimitBytes }),
      ...(diskLimitBytes === undefined ? {} : { diskLimitBytes })
    };
    return {
      serverRef: `pterodactyl:${uuid}`, serviceRef: service.serviceRef,
      displayName: safeLabel(attributes.name),
      status: Object.hasOwn(states, stats.current_state) ? states[stats.current_state]! : "unknown", resources
    };
  }

  /** Reversible client operation. Core must resolve the server from the owned service first. */
  async restart(server: GameServer, actor: ActorContext): Promise<void> {
    this.validateServer(server, actor);
    if (!["running", "starting", "stopping"].includes(server.status)) throw new ProviderReadError("policy");
    await this.power(server, "restart");
  }

  async listFiles(server: GameServer, path: string, actor: ActorContext): Promise<FileListResponse> {
    this.validateServer(server, actor);
    const directory = safePath(path);
    const value = await readJson(this.#fetch, new URL(`api/client/servers/${this.uuid(server)}/files/list?directory=${encodeURIComponent(directory)}`, this.#base), {
      method: "GET", headers: this.headers(this.#clientKey)
    });
    const envelope = record(value);
    if (!Array.isArray(envelope.data) || envelope.data.length > 1000) throw new ProviderReadError("response");
    const entries = envelope.data.map((entry) => {
      const attributes = record(entry).attributes;
      const item = record(attributes);
      return { name: safeLabel(item.name), directory: item.is_file === true ? false : item.is_file === false ? true : (() => { throw new ProviderReadError("response"); })() };
    });
    return { path: directory, entries };
  }

  async readFile(server: GameServer, path: string, actor: ActorContext): Promise<FileContentsResponse> {
    this.validateServer(server, actor);
    const file = safePath(path);
    const response = await this.#fetch(new URL(`api/client/servers/${this.uuid(server)}/files/contents?file=${encodeURIComponent(file)}`, this.#base).href, {
      method: "GET", headers: { ...this.headers(this.#clientKey), accept: "text/plain" }, redirect: "error", signal: AbortSignal.timeout(10_000)
    });
    const content = await this.readText(response);
    return { path: file, content };
  }

  async read(server: GameServer, actor: ActorContext): Promise<RedactedServerLogs> {
    try {
      // 模組伺服器的 latest.log 常超過讀檔上限（客服單 8266）：只保留檔案最後一段。
      const content = await this.#readTail(server, "/logs/latest.log", actor);
      return { trust: "untrusted_data", lines: recentRedactedLogLines(content) };
    } catch (error) {
      // 不是每種遊戲都有 /logs/latest.log（例如基岩版、Discord 機器人）：檔案不存在時改讀主控台最近的輸出（同樣遮蔽個資）。
      // 這個面板的 Wings 讀不存在的檔案會回 500（DaemonConnectionException）而不是 404（2026-12-17 實測），兩者都改讀主控台；
      // 節點真的連不上時，主控台也會讀取失敗並照常回報錯誤。
      // 檔案太大或格式不對也改讀主控台。
      if (!(error instanceof ProviderReadError) || (error.reason === "http" && error.httpStatus !== 404 && error.httpStatus !== 500) ||
          (error.reason !== "http" && error.reason !== "response")) throw error;
      return { trust: "untrusted_data", lines: (await consoleSession(this.#http(), this.uuid(server), {})).lines };
    }
  }

  async getStartupConfig(server: GameServer, actor: ActorContext): Promise<StartupConfigResponse> {
    this.validateServer(server, actor);
    const value = record(await readJson(this.#fetch, new URL(`api/client/servers/${this.uuid(server)}/startup`, this.#base), {
      method: "GET", headers: this.headers(this.#clientKey)
    }));
    const meta = record(value.meta);
    const startupCommand = meta.startup_command;
    if (typeof startupCommand !== "string" || startupCommand.length > 4096) throw new ProviderReadError("response");
    const rawImages = meta.docker_images;
    const dockerImages = rawImages && typeof rawImages === "object" && !Array.isArray(rawImages)
      ? Object.values(rawImages).filter((item): item is string => typeof item === "string" && item.length <= 512)
      : [];
    if (!Array.isArray(value.data) || value.data.length > 256) throw new ProviderReadError("response");
    const variables = value.data.map((entry) => {
      const item = record(record(entry).attributes);
      if (typeof item.env_variable !== "string" || typeof item.server_value !== "string" ||
          typeof item.is_editable !== "boolean") throw new ProviderReadError("response");
      const optional = (raw: unknown, max: number) => typeof raw === "string" && raw.trim() ? { value: raw.trim().slice(0, max) } : null;
      const name = optional(item.name, 191), description = optional(item.description, 1024);
      const defaultValue = optional(item.default_value, 512), rules = optional(item.rules, 300);
      return { key: item.env_variable, value: item.server_value, editable: item.is_editable,
        ...(name ? { name: name.value } : {}), ...(description ? { description: description.value } : {}),
        ...(defaultValue ? { defaultValue: defaultValue.value } : {}), ...(rules ? { rules: rules.value } : {}) };
    });
    return { startupCommand, dockerImages, variables };
  }

  /** 唯讀查詢（備份、資料庫、排程、網路、子使用者、活動紀錄、主控台、下載連結等）。 */
  async query(server: GameServer, query: ServerQuery, actor: ActorContext): Promise<unknown> {
    this.validateServer(server, actor);
    if (!Value.Check(ServerQuerySchema, query)) throw new ProviderReadError("policy");
    if (query.topic === "eggs") return eggOverview(this.#http(), server, this.uuid(server));
    if (query.topic === "install_status") return installStatus(this.#http(), server, this.uuid(server));
    if (query.topic === "install_watch") return installWatch(this.#http(), server, this.uuid(server));
    if (query.topic === "panel_config") return panelConfig(this.#http(), server, this.uuid(server));
    return queryServer(this.#http(), this.uuid(server), query);
  }

  /** 送出開機／重啟並看到伺服器進入 running、停下或逾時，回傳期間的主控台輸出（已遮蔽）。 */
  async powerAndWatch(server: GameServer, power: "start" | "restart", actor: ActorContext): Promise<{ state: string; lines: string[] }> {
    this.validateServer(server, actor);
    return consoleSession(this.#http(), this.uuid(server), { power });
  }

  #http(): PanelHttp {
    return { base: this.#base, clientKey: this.#clientKey, applicationKey: this.#applicationKey, fetch: this.#fetch };
  }

  async execute(operation: MutationOperation, server: GameServer, actor: ActorContext): Promise<unknown> {
    this.validateServer(server, actor);
    if (!Value.Check(MutationOperationSchema, operation) || operation.serviceRef !== server.serviceRef) throw new ProviderReadError("policy");
    switch (operation.operation) {
      case "power":
        if (operation.action === "start" && server.status !== "offline") throw new ProviderReadError("policy");
        if (operation.action !== "start" && !["running", "starting", "stopping"].includes(server.status)) throw new ProviderReadError("policy");
        await this.power(server, operation.action); return;
      case "write_file":
        safePath(operation.path);
        await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/files/write?file=${encodeURIComponent(operation.path)}`, this.#base), {
          method: "POST", headers: { ...this.headers(this.#clientKey), "content-type": "text/plain" }, body: operation.content
        }); return;
      case "move_file":
        safePath(operation.from); safePath(operation.to);
        await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/files/rename`, this.#base), {
          method: "PUT", headers: { ...this.headers(this.#clientKey), "content-type": "application/json" },
          body: JSON.stringify({ root: "/", files: [{ from: operation.from, to: operation.to }] })
        }); return;
      case "update_startup_variable":
        await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/startup/variable`, this.#base), {
          method: "PUT", headers: { ...this.headers(this.#clientKey), "content-type": "application/json" },
          body: JSON.stringify({ key: operation.key, value: operation.value })
        }); return;
      case "update_docker_image":
        await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/settings/docker-image`, this.#base), {
          method: "PUT", headers: { ...this.headers(this.#clientKey), "content-type": "application/json" },
          body: JSON.stringify({ docker_image: operation.image })
        }); return;
      case "reinstall":
        await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/settings/reinstall`, this.#base), {
          method: "POST", headers: this.headers(this.#clientKey)
        }); return;
      case "suspend":
      case "unsuspend": {
        const applicationId = await this.applicationId(server);
        await this.requestEmpty(new URL(`api/application/servers/${applicationId}/${operation.operation}`, this.#base), {
          method: "POST", headers: this.headers(this.#applicationKey)
        }); return;
      }
      default:
        return executeExtended(this.#http(), server, this.uuid(server), operation);
    }
  }

  private validateServer(server: GameServer, actor: ActorContext): void {
    if (!isCanonicalDiscordSnowflake(actor.actor.discordUserId) || !server.serverRef.startsWith("pterodactyl:") ||
        !UUID.test(server.serverRef.slice("pterodactyl:".length)) || !server.serviceRef.startsWith("whmcs-service:")) {
      throw new ProviderReadError("policy");
    }
  }

  private uuid(server: GameServer): string { return server.serverRef.slice("pterodactyl:".length); }

  private async power(server: GameServer, signal: "start" | "stop" | "kill" | "restart"): Promise<void> {
    await this.requestEmpty(new URL(`api/client/servers/${this.uuid(server)}/power`, this.#base), {
      method: "POST", headers: { ...this.headers(this.#clientKey), "content-type": "application/json" }, body: JSON.stringify({ signal })
    });
  }

  private async applicationId(server: GameServer): Promise<string> {
    const externalId = positiveId(server.serviceRef.slice("whmcs-service:".length));
    const value = record(await readJson(this.#fetch, new URL(`api/application/servers/external/${externalId}`, this.#base), {
      method: "GET", headers: this.headers(this.#applicationKey)
    }));
    const attributes = record(value.attributes);
    if (value.object !== "server" || positiveId(attributes.external_id) !== externalId || attributes.uuid !== this.uuid(server)) throw new ProviderReadError("policy");
    return positiveId(attributes.id);
  }

  private async requestEmpty(url: URL, init: RequestInit): Promise<void> {
    const response = await this.#fetch(url.href, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (![200, 202, 204].includes(response.status) || response.redirected) {
      // 保留面板的錯誤說明（例如設定值不符合規則），讓代理知道原因。
      const body = await response.text().catch(() => "");
      let detail: string | undefined;
      try { detail = (JSON.parse(body) as { errors?: { detail?: string }[] }).errors?.[0]?.detail; } catch { detail = undefined; }
      throw new ProviderReadError("http", response.status, typeof detail === "string" ? detail : undefined);
    }
    await response.body?.cancel().catch(() => undefined);
  }

  /** 串流讀完整個檔案但只保留最後 LOG_TAIL_BYTES（最多讀 LOG_MAX_BYTES，避免無限大的檔案）。 */
  async #readTail(server: GameServer, path: string, actor: ActorContext): Promise<string> {
    this.validateServer(server, actor);
    const file = safePath(path);
    const response = await this.#fetch(new URL(`api/client/servers/${this.uuid(server)}/files/contents?file=${encodeURIComponent(file)}`, this.#base).href, {
      method: "GET", headers: { ...this.headers(this.#clientKey), accept: "text/plain" }, redirect: "error", signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok || response.redirected || response.body === null) {
      await response.body?.cancel().catch(() => undefined); throw new ProviderReadError("http", response.status);
    }
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    let chunks: Uint8Array[] = []; let kept = 0; let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        total += value.byteLength; if (total > LOG_MAX_BYTES) throw new ProviderReadError("response");
        chunks.push(value); kept += value.byteLength;
        while (chunks.length > 1 && kept - chunks[0]!.byteLength >= LOG_TAIL_BYTES) { kept -= chunks[0]!.byteLength; chunks.shift(); }
      }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    const buffer = Buffer.concat(chunks); chunks = [];
    const tail = buffer.subarray(Math.max(0, buffer.byteLength - LOG_TAIL_BYTES));
    // 切在中間的第一行可能不完整（含被切斷的多位元組字元），丟掉。
    const text = new TextDecoder("utf-8").decode(tail);
    return tail.byteLength < buffer.byteLength ? text.slice(text.indexOf("\n") + 1) : text;
  }

  private async readText(response: Response): Promise<string> {
    if (!response.ok || response.redirected || response.body === null) {
      await response.body?.cancel().catch(() => undefined); throw new ProviderReadError("http", response.status);
    }
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mime !== "text/plain" && mime !== "application/octet-stream") {
      await response.body.cancel().catch(() => undefined); throw new ProviderReadError("response");
    }
    const reader = (response.body as ReadableStream<Uint8Array>).getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
    let body = ""; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength; if (size > MAX_FILE_BYTES) throw new ProviderReadError("response");
        body += decoder.decode(value, { stream: true });
      }
      return body + decoder.decode();
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  }

  private headers(key: string): Record<string, string> {
    return { authorization: `Bearer ${key}`, accept: "application/vnd.pterodactyl.v1+json" };
  }
}
