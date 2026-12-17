import type { GameServer, MutationOperation, ServerQuery } from "@support-ai-agent/contracts";
import { positiveId, ProviderReadError, record } from "@support-ai-agent/provider-http";
import { recentRedactedLogLines } from "./server-log-lines.js";

/**
 * Pterodactyl 用戶端 API 的完整操作（客戶在面板上能做的事）。只由 PterodactylGameServerProvider 使用；
 * 呼叫前 Support Core 已核對服務歸屬並解析出伺服器。
 */
export interface PanelHttp {
  readonly base: URL;
  readonly clientKey: string;
  readonly applicationKey: string;
  readonly fetch: typeof fetch;
}

const MAX_BODY = 524_288;
const MAX_TEXT = 300;

function text(value: unknown, limit = MAX_TEXT): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").slice(0, limit);
}
function num(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function bool(value: unknown): boolean | null { return typeof value === "boolean" ? value : null; }
function list(value: unknown): unknown[] {
  const data = record(value).data;
  if (!Array.isArray(data)) throw new ProviderReadError("response");
  return data;
}
function attributes(value: unknown): Record<string, unknown> { return record(record(value).attributes); }

/** 面板請求。上游拒絕時保留面板的錯誤說明（例如「備份數量已達上限」）讓代理知道原因。 */
export async function panelRequest(http: PanelHttp, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown,
  key: "client" | "application" = "client"): Promise<unknown> {
  let response: Response;
  try {
    response = await http.fetch(new URL(path, http.base).href, {
      method, redirect: "error", signal: AbortSignal.timeout(20_000),
      headers: {
        authorization: `Bearer ${key === "client" ? http.clientKey : http.applicationKey}`,
        accept: "application/vnd.pterodactyl.v1+json",
        ...(body === undefined ? {} : { "content-type": "application/json" })
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  } catch { throw new ProviderReadError("transport"); }
  if (response.redirected) { await response.body?.cancel().catch(() => undefined); throw new ProviderReadError("http"); }
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) { await response.body?.cancel().catch(() => undefined); throw new ProviderReadError("response"); }
  const raw = await response.text().catch(() => "");
  if (raw.length > MAX_BODY) throw new ProviderReadError("response");
  let parsed: unknown = null;
  if (raw.trim()) { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
  if (!response.ok) {
    const errors = parsed && typeof parsed === "object" ? (parsed as { errors?: unknown }).errors : undefined;
    const first = Array.isArray(errors) ? errors[0] as { detail?: unknown } | undefined : undefined;
    throw new ProviderReadError("http", response.status, typeof first?.detail === "string" ? first.detail : undefined);
  }
  return parsed;
}

function maskEmail(value: unknown): string | null {
  const email = text(value, 191);
  if (!email) return null;
  const [name, domain] = email.split("@");
  return domain ? `${(name ?? "").slice(0, 1)}***@${domain}` : "***";
}

function schedule(value: unknown) {
  const item = attributes(value);
  const cron = record(item.cron);
  const tasks = item.relationships ? record(record(item.relationships).tasks).data : [];
  return {
    id: num(item.id), name: text(item.name),
    cron: [cron.minute, cron.hour, cron.day_of_month, cron.month, cron.day_of_week].map(part => text(part, 64)).join(" "),
    active: bool(item.is_active), onlyWhenOnline: bool(item.only_when_online), processing: bool(item.is_processing),
    lastRunAt: text(item.last_run_at), nextRunAt: text(item.next_run_at),
    tasks: Array.isArray(tasks) ? tasks.map(task => {
      const t = attributes(task);
      return { id: num(t.id), sequence: num(t.sequence_id), action: text(t.action), payload: text(t.payload, 500), timeOffset: num(t.time_offset),
        continueOnFailure: bool(t.continue_on_failure) };
    }) : []
  };
}

/** 唯讀查詢：回傳整理過、去除敏感欄位（密碼、IP 來源、他人完整信箱）的資料。 */
export async function queryServer(http: PanelHttp, uuid: string, query: ServerQuery): Promise<unknown> {
  const server = `api/client/servers/${uuid}`;
  switch (query.topic) {
    case "details": {
      const value = await panelRequest(http, "GET", `${server}?include=allocations`);
      const item = attributes(value);
      const limits = record(item.limits);
      const features = record(item.feature_limits);
      const sftp = item.sftp_details ? record(item.sftp_details) : {};
      const allocations = item.relationships ? record(record(item.relationships).allocations).data : [];
      return {
        name: text(item.name), description: text(item.description), node: text(item.node), egg: text(item.egg_name),
        dockerImage: text(item.docker_image), status: text(item.status) ?? "normal", installing: bool(item.is_installing),
        transferring: bool(item.is_transferring), suspended: bool(item.is_suspended),
        limits: { memoryMB: num(limits.memory), swapMB: num(limits.swap), diskMB: num(limits.disk), cpuPercent: num(limits.cpu) },
        featureLimits: { databases: num(features.databases), backups: num(features.backups), allocations: num(features.allocations) },
        sftp: { host: text(sftp.ip), port: num(sftp.port) },
        allocations: Array.isArray(allocations) ? allocations.map(entry => {
          const a = attributes(entry);
          return { id: num(a.id), address: `${text(a.ip_alias) ?? text(a.ip)}:${num(a.port)}`, primary: bool(a.is_default), notes: text(a.notes) };
        }) : []
      };
    }
    case "backups":
      return list(await panelRequest(http, "GET", `${server}/backups?per_page=50`)).map(entry => {
        const b = attributes(entry);
        return { uuid: text(b.uuid), name: text(b.name), sizeMB: typeof b.bytes === "number" ? Math.round(b.bytes / 1_048_576) : null,
          successful: bool(b.is_successful), locked: bool(b.is_locked), createdAt: text(b.created_at), completedAt: text(b.completed_at),
          ignored: text(b.ignored_files, 200) };
      });
    case "databases":
      return list(await panelRequest(http, "GET", `${server}/databases`)).map(entry => {
        const d = attributes(entry);
        const host = d.host ? record(d.host) : {};
        return { id: text(d.id), name: text(d.name), username: text(d.username), host: `${text(host.address)}:${num(host.port)}`,
          connectionsFrom: text(d.connections_from), note: "密碼請客戶到面板「資料庫」頁面查看" };
      });
    case "schedules":
      return list(await panelRequest(http, "GET", `${server}/schedules?include=tasks`)).map(schedule);
    case "schedule":
      return schedule(await panelRequest(http, "GET", `${server}/schedules/${positiveId(query.schedule)}?include=tasks`));
    case "allocations":
      return list(await panelRequest(http, "GET", `${server}/network/allocations`)).map(entry => {
        const a = attributes(entry);
        return { id: num(a.id), address: `${text(a.ip_alias) ?? text(a.ip)}:${num(a.port)}`, primary: bool(a.is_default), notes: text(a.notes) };
      });
    case "subusers":
      return list(await panelRequest(http, "GET", `${server}/users`)).map(entry => {
        const u = attributes(entry);
        return { uuid: text(u.uuid), username: text(u.username), email: maskEmail(u.email), twoFactor: bool(u["2fa_enabled"]),
          permissions: Array.isArray(u.permissions) ? u.permissions.filter((p): p is string => typeof p === "string").slice(0, 80) : [] };
      });
    case "activity":
      return list(await panelRequest(http, "GET", `${server}/activity?per_page=25&sort=-timestamp`)).map(entry => {
        const a = attributes(entry);
        return { event: text(a.event), at: text(a.timestamp), viaApi: bool(a.is_api), details: text(JSON.stringify(a.properties ?? {}), 300) };
      });
    case "console":
      return { lines: (await consoleSession(http, uuid, {})).lines };
    case "file_download_link": {
      const url = attributes(await panelRequest(http, "GET", `${server}/files/download?file=${encodeURIComponent(query.path)}`)).url;
      return { url: signedUrl(http, url), note: "一次性下載連結，約 15 分鐘內有效" };
    }
    case "backup_download_link": {
      const url = attributes(await panelRequest(http, "GET", `${server}/backups/${query.backup}/download`)).url;
      return { url: signedUrl(http, url), note: "一次性下載連結，約 15 分鐘內有效" };
    }
  }
  throw new ProviderReadError("policy");
}

/** 下載連結只接受 https。 */
function signedUrl(_http: PanelHttp, value: unknown): string {
  if (typeof value !== "string") throw new ProviderReadError("response");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new ProviderReadError("response");
  return url.href;
}

type BasicOperation = "power" | "write_file" | "move_file" | "update_startup_variable" | "update_docker_image" | "reinstall" | "suspend" | "unsuspend";
export type ExtendedOperation = Exclude<MutationOperation, { operation: BasicOperation }>;

/** 寫入操作；回傳給代理看的結果摘要（不含密碼）。 */
export async function executeExtended(http: PanelHttp, server: GameServer, uuid: string, op: ExtendedOperation): Promise<unknown> {
  const base = `api/client/servers/${uuid}`;
  switch (op.operation) {
    case "send_command": {
      // 透過主控台連線送出並收集之後幾秒的輸出，讓代理看到指令結果（例如 list、version、plugins）；連線失敗時改用 API 送出。
      const session = await consoleSession(http, uuid, { command: op.command }).catch(() => null);
      if (session) return { sent: op.command, output: session.lines.slice(-60) };
      await panelRequest(http, "POST", `${base}/command`, { command: op.command });
      return { sent: op.command, output: null, note: "已送出，但讀不到主控台輸出；需要時用 get_server_logs 查看" };
    }
    case "copy_file":
      await panelRequest(http, "POST", `${base}/files/copy`, { location: op.path });
      return { copied: op.path };
    case "delete_files":
      await panelRequest(http, "POST", `${base}/files/delete`, { root: op.root, files: op.files });
      return { deleted: op.files.map(file => `${op.root.replace(/\/$/u, "")}/${file}`) };
    case "create_folder":
      await panelRequest(http, "POST", `${base}/files/create-folder`, { root: op.root, name: op.name });
      return { created: `${op.root.replace(/\/$/u, "")}/${op.name}` };
    case "compress_files": {
      const archive = await panelRequest(http, "POST", `${base}/files/compress`, { root: op.root, files: op.files });
      return { archive: archive ? text(attributes(archive).name) : null };
    }
    case "decompress_file":
      await panelRequest(http, "POST", `${base}/files/decompress`, { root: op.root, file: op.file });
      return { decompressed: op.file };
    case "chmod_file":
      await panelRequest(http, "POST", `${base}/files/chmod`, { root: op.root, files: [{ file: op.file, mode: op.mode }] });
      return { file: op.file, mode: op.mode };
    case "pull_file":
      await panelRequest(http, "POST", `${base}/files/pull`, { url: op.url, directory: op.directory, use_header: true, foreground: false,
        ...(op.filename ? { filename: op.filename } : {}) });
      return { downloading: op.url, into: op.directory, note: "面板在背景下載，稍後用 list_files 確認" };
    case "rename_server":
      await panelRequest(http, "POST", `${base}/settings/rename`, { name: op.name });
      return { name: op.name };
    case "create_backup": {
      const backup = await panelRequest(http, "POST", `${base}/backups`, {
        ...(op.name ? { name: op.name } : {}), ...(op.ignored ? { ignored: op.ignored } : {}), ...(op.locked !== undefined ? { is_locked: op.locked } : {})
      });
      return { backup: backup ? text(attributes(backup).uuid) : null, note: "備份在背景建立，稍後查詢 backups 確認完成" };
    }
    case "delete_backup":
      await panelRequest(http, "DELETE", `${base}/backups/${op.backup}`);
      return { deleted: op.backup };
    case "restore_backup":
      await panelRequest(http, "POST", `${base}/backups/${op.backup}/restore`, { truncate: op.truncate });
      return { restoring: op.backup, truncate: op.truncate, note: "還原在背景進行，完成前伺服器無法啟動" };
    case "toggle_backup_lock": {
      const backup = await panelRequest(http, "POST", `${base}/backups/${op.backup}/lock`);
      return { backup: op.backup, locked: backup ? bool(attributes(backup).is_locked) : null };
    }
    case "create_database": {
      const database = await panelRequest(http, "POST", `${base}/databases`, { database: op.database, remote: op.remote });
      const d = database ? attributes(database) : {};
      return { id: text(d.id), name: text(d.name), username: text(d.username), note: "密碼請客戶到面板「資料庫」頁面查看" };
    }
    case "rotate_database_password":
      await panelRequest(http, "POST", `${base}/databases/${op.database}/rotate-password`);
      return { rotated: op.database, note: "新密碼請客戶到面板「資料庫」頁面查看；使用這個資料庫的外掛設定要一起更新" };
    case "delete_database":
      await panelRequest(http, "DELETE", `${base}/databases/${op.database}`);
      return { deleted: op.database };
    case "create_schedule":
    case "update_schedule": {
      const body = { name: op.name, minute: op.minute, hour: op.hour, day_of_month: op.dayOfMonth, month: op.month, day_of_week: op.dayOfWeek,
        is_active: op.isActive, only_when_online: op.onlyWhenOnline };
      const path = op.operation === "create_schedule" ? `${base}/schedules` : `${base}/schedules/${positiveId(op.schedule)}`;
      const saved = await panelRequest(http, "POST", path, body);
      return saved ? schedule(saved) : { saved: true };
    }
    case "delete_schedule":
      await panelRequest(http, "DELETE", `${base}/schedules/${positiveId(op.schedule)}`);
      return { deleted: op.schedule };
    case "run_schedule":
      await panelRequest(http, "POST", `${base}/schedules/${positiveId(op.schedule)}/execute`);
      return { running: op.schedule };
    case "create_schedule_task": {
      const task = await panelRequest(http, "POST", `${base}/schedules/${positiveId(op.schedule)}/tasks`, {
        action: op.action, payload: op.payload, time_offset: op.timeOffset, continue_on_failure: op.continueOnFailure
      });
      return { task: task ? num(attributes(task).id) : null };
    }
    case "delete_schedule_task":
      await panelRequest(http, "DELETE", `${base}/schedules/${positiveId(op.schedule)}/tasks/${positiveId(op.task)}`);
      return { deleted: op.task };
    case "assign_allocation": {
      const allocation = await panelRequest(http, "POST", `${base}/network/allocations`);
      const a = allocation ? attributes(allocation) : {};
      return { id: num(a.id), address: `${text(a.ip_alias) ?? text(a.ip)}:${num(a.port)}` };
    }
    case "set_primary_allocation":
      await panelRequest(http, "POST", `${base}/network/allocations/${positiveId(op.allocation)}/primary`);
      return { primary: op.allocation, note: "主要連接埠變更後要重新啟動伺服器才會生效" };
    case "set_allocation_notes":
      await panelRequest(http, "POST", `${base}/network/allocations/${positiveId(op.allocation)}`, { notes: op.notes });
      return { allocation: op.allocation, notes: op.notes };
    case "delete_allocation":
      await panelRequest(http, "DELETE", `${base}/network/allocations/${positiveId(op.allocation)}`);
      return { deleted: op.allocation };
    case "create_subuser": {
      const user = await panelRequest(http, "POST", `${base}/users`, { email: op.email, permissions: op.permissions });
      return { uuid: user ? text(attributes(user).uuid) : null, email: maskEmail(op.email), permissions: op.permissions.length };
    }
    case "update_subuser":
      await panelRequest(http, "POST", `${base}/users/${op.user}`, { permissions: op.permissions });
      return { user: op.user, permissions: op.permissions.length };
    case "delete_subuser":
      await panelRequest(http, "DELETE", `${base}/users/${op.user}`);
      return { deleted: op.user };
    case "change_egg": {
      const mapping = await applicationServer(http, server, uuid);
      const eggs = await switchableEggs(http);
      const target = eggs.find(egg => egg.id === Number(op.egg));
      if (!target) throw new ProviderReadError("http", 422, `Egg ${op.egg} 不在可切換的清單裡，請先用 server_info 的 eggs 查詢`);
      const image = op.image && target.images.includes(op.image) ? op.image : target.images[0];
      if (!image) throw new ProviderReadError("http", 422, `Egg ${target.name} 沒有可用的 Docker 映像`);
      // 新 Egg 有同名變數就沿用目前的值（例如 Minecraft 版本、jar 檔名），沒有的用新 Egg 的預設值。
      const current = record(record(mapping.container).environment);
      const environment = Object.fromEntries(target.variables.map(variable => {
        const value = current[variable.env];
        return [variable.env, typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : variable.defaultValue];
      }));
      await panelRequest(http, "PATCH", `api/application/servers/${positiveId(mapping.id)}/startup`,
        { startup: target.startup, environment, egg: target.id, image, skip_scripts: false }, "application");
      return { egg: target.name, nest: target.nest, image, note: "已切換 Egg；通常還要用 reinstall 執行新 Egg 的安裝腳本，下載對應的伺服器檔案" };
    }
    case "update_startup_command":
      return { ...await patchStartup(http, server, uuid, { startup: op.startup }), note: "下次啟動時生效" };
    case "set_startup_environment":
      return { ...await patchStartup(http, server, uuid, { environment: { [op.key]: op.value } }), note: "下次啟動時生效" };
    case "set_skip_install_scripts":
      return patchStartup(http, server, uuid, { skipScripts: op.skipScripts });
    case "fix_stuck_install": {
      const externalId = positiveId(server.serviceRef.slice("whmcs-service:".length));
      const mapping = attributes(await panelRequest(http, "GET", `api/application/servers/external/${externalId}`, undefined, "application"));
      if (mapping.uuid !== uuid || positiveId(mapping.external_id) !== externalId) throw new ProviderReadError("policy");
      // 只處理沒有被停權的伺服器，避免繞過帳務停權。
      if (mapping.suspended !== false) throw new ProviderReadError("policy");
      const id = positiveId(mapping.id);
      await panelRequest(http, "POST", `api/application/servers/${id}/suspend`, undefined, "application");
      await new Promise(resolve => setTimeout(resolve, 3_000));
      await panelRequest(http, "POST", `api/application/servers/${id}/unsuspend`, undefined, "application");
      return { done: true, note: "已重新整理安裝狀態，請客戶回面板確認" };
    }
  }
}

/**
 * 安裝狀態：Application API 的 status（installing／install_failed／reinstall_failed／restoring_backup／null）。
 * 安裝中用戶端 API 都會回 409，只有管理員的金鑰能連主控台；能連上時附上最近的安裝輸出。
 */
export async function installStatus(http: PanelHttp, server: GameServer, uuid: string): Promise<unknown> {
  const mapping = await applicationServer(http, server, uuid);
  const status = typeof mapping.status === "string" ? mapping.status : null;
  const labels: Record<string, string> = { installing: "安裝中", install_failed: "安裝失敗", reinstall_failed: "重新安裝失敗", restoring_backup: "從備份還原中" };
  const output = status === "installing" || status === "install_failed" || status === "reinstall_failed"
    ? await consoleSession(http, uuid, {}).then(session => session.lines.slice(-60), () => null) : null;
  return {
    status: status ?? "ready", label: status ? labels[status] ?? status : "已安裝完成，可以正常使用",
    installed: record(mapping.container).installed === 1,
    installOutput: output, note: output === null && status ? "安裝期間面板不開放讀取主控台；請稍後再查" : undefined
  };
}

/**
 * 等安裝跑完並收下完整的安裝腳本輸出（系統背景追蹤重新安裝用，代理不能直接呼叫）：
 * 安裝中就一直連著主控台收「install output」直到安裝結束或逾時，再回傳最新的安裝狀態與輸出。
 */
export async function installWatch(http: PanelHttp, server: GameServer, uuid: string, timeoutMs = 9 * 60_000): Promise<unknown> {
  const before = await applicationServer(http, server, uuid);
  const lines = before.status === "installing"
    ? await consoleSession(http, uuid, { untilInstalled: true, timeoutMs }).then(session => session.lines, () => [] as string[]) : [];
  const status = record(await installStatus(http, server, uuid));
  return { ...status, ...(lines.length ? { installOutput: lines } : {}) };
}

/** 不開放代理切換的 Nest（內部工具類，例如 VPS、管理用機器人）。 */
const HIDDEN_NESTS = new Set(["Other"]);
const EGG_CACHE_MS = 10 * 60_000;
export interface SwitchableEgg {
  readonly id: number; readonly name: string; readonly nest: string; readonly startup: string; readonly images: readonly string[];
  readonly variables: readonly { readonly env: string; readonly defaultValue: string }[];
}
let eggCache: { at: number; base: string; eggs: SwitchableEgg[] } | null = null;

/** 可切換的 Egg（面板上所有 Nest 的 Egg，排除內部工具類），快取 10 分鐘。 */
export async function switchableEggs(http: PanelHttp): Promise<SwitchableEgg[]> {
  if (eggCache && eggCache.base === http.base.href && Date.now() - eggCache.at < EGG_CACHE_MS) return eggCache.eggs;
  const eggs: SwitchableEgg[] = [];
  for (const nest of list(await panelRequest(http, "GET", "api/application/nests?per_page=100", undefined, "application"))) {
    const nestAttributes = attributes(nest);
    const nestName = text(nestAttributes.name, 100) ?? "";
    if (HIDDEN_NESTS.has(nestName)) continue;
    const nestId = positiveId(nestAttributes.id);
    for (const egg of list(await panelRequest(http, "GET", `api/application/nests/${nestId}/eggs?include=variables&per_page=100`, undefined, "application"))) {
      const value = attributes(egg);
      const images = Object.values(record(value.docker_images)).filter((image): image is string => typeof image === "string");
      const legacy = text(value.docker_image, 512);
      const variables = list(record(record(value.relationships).variables)).map(variable => {
        const item = attributes(variable);
        return { env: text(item.env_variable, 128) ?? "", defaultValue: typeof item.default_value === "string" ? item.default_value : "" };
      }).filter(variable => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(variable.env));
      eggs.push({ id: Number(positiveId(value.id)), name: text(value.name, 191) ?? "", nest: nestName, startup: typeof value.startup === "string" ? value.startup : "",
        images: images.length ? images : legacy ? [legacy] : [], variables });
    }
  }
  eggCache = { at: Date.now(), base: http.base.href, eggs };
  return eggs;
}

/** 這台伺服器在 Application API 的資料（核對 uuid 與 WHMCS 服務 ID，避免對到別台）。 */
async function applicationServer(http: PanelHttp, server: GameServer, uuid: string, include?: string): Promise<Record<string, unknown>> {
  const externalId = positiveId(server.serviceRef.slice("whmcs-service:".length));
  const mapping = attributes(await panelRequest(http, "GET", `api/application/servers/external/${externalId}${include ? `?include=${include}` : ""}`, undefined, "application"));
  if (mapping.uuid !== uuid || positiveId(mapping.external_id) !== externalId) throw new ProviderReadError("policy");
  return mapping;
}

/** 欄位不存在時回空物件（面板版本不同，某些欄位可能沒有）。 */
function optionalRecord(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? record(value) : {}; }

/** 安裝腳本裡看起來像金鑰、密碼的指派值先遮掉。 */
function redactScript(script: string): string {
  return script.replace(/((?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|LICENSE)[A-Z0-9_]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/giu, "$1***");
}

/** Egg 設定欄位：面板可能回字串（JSON）或物件，一律轉成字串。 */
function configText(value: unknown, limit: number): string | null {
  if (value === null || value === undefined) return null;
  return text(typeof value === "string" ? value : JSON.stringify(value), limit);
}

/** 看起來是機密的變數名稱：值只標示已設定，不交給代理。 */
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|LICENSE|PRIVATE/iu;

function relationshipList(mapping: Record<string, unknown>, name: string): Record<string, unknown>[] {
  const data = record(record(mapping.relationships)[name]).data;
  return Array.isArray(data) ? data.map(attributes) : [];
}

/**
 * 管理員層級的伺服器設定（Application API）：實際啟動指令、所有啟動變數（含客戶看不到或不能改的）、資源與功能上限、
 * 節點狀態、Egg 的啟動判斷與停止指令、安裝腳本。給代理診斷用；機密變數只標示有沒有設定。
 */
export async function panelConfig(http: PanelHttp, server: GameServer, uuid: string): Promise<unknown> {
  const mapping = await applicationServer(http, server, uuid, "variables,node,egg,allocations");
  const container = record(mapping.container);
  const environment = record(container.environment);
  const variables = relationshipList(mapping, "variables").map(variable => {
    const env = text(variable.env_variable, 128) ?? "";
    const raw = variable.server_value ?? environment[env] ?? variable.default_value;
    const value = typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? String(raw) : "";
    // 客戶看不到的變數是管理員內部設定，值一律不交給代理；看起來是機密的也一樣。
    const hidden = variable.user_viewable !== true || SECRET_NAME.test(env);
    // 說明是 Egg 作者寫的格式與範例（例如 Forge 版本要寫 1.20.1-47.4.0），讓 AI 改變數時照正確格式填。
    return { env, name: text(variable.name, 191), description: hidden ? undefined : text(variable.description, 1024),
      value: hidden ? (value ? "（已設定，已隱藏）" : "（未設定）") : text(value, 512),
      default: hidden ? undefined : text(variable.default_value, 512), rules: text(variable.rules, 300),
      customerCanEdit: variable.user_editable === true, customerCanSee: variable.user_viewable === true };
  });
  const node = optionalRecord(optionalRecord(optionalRecord(mapping.relationships).node).attributes);
  const egg = optionalRecord(optionalRecord(optionalRecord(mapping.relationships).egg).attributes);
  const eggConfig = optionalRecord(egg.config);
  const script = optionalRecord(egg.script);
  const allocations = relationshipList(mapping, "allocations");
  return {
    status: typeof mapping.status === "string" ? mapping.status : "ready",
    startupCommand: text(container.startup_command, 4096), image: text(container.image, 512),
    skipInstallScripts: container.skip_scripts === true, installed: container.installed === 1,
    variables,
    limits: optionalRecord(mapping.limits), featureLimits: optionalRecord(mapping.feature_limits),
    node: { name: text(node.name, 191), maintenance: node.maintenance_mode === true, alert: text(node.alert, 500) },
    egg: { id: num(egg.id), name: text(egg.name, 191), defaultStartup: text(egg.startup, 4096),
      startupDetection: configText(eggConfig.startup, 1000), stopCommand: configText(eggConfig.stop, 200), logs: configText(eggConfig.logs, 500),
      installContainer: text(script.container, 300), installScript: typeof script.install === "string" ? redactScript(script.install).slice(0, 4000) : null },
    allocations: allocations.map(allocation => ({ ip: text(allocation.alias, 191) ?? text(allocation.ip, 64), port: num(allocation.port),
      primary: num(allocation.id) === num(mapping.allocation), notes: text(allocation.notes, 191) }))
  };
}

/** 用 Application API 改啟動設定：沒指定的欄位沿用目前的值（PATCH /startup 要一起送啟動指令、變數、Egg、映像與 skip_scripts）。 */
async function patchStartup(http: PanelHttp, server: GameServer, uuid: string,
  change: { startup?: string; environment?: Record<string, string>; skipScripts?: boolean }): Promise<Record<string, unknown>> {
  const mapping = await applicationServer(http, server, uuid, "variables");
  const container = record(mapping.container);
  const variables = relationshipList(mapping, "variables");
  for (const key of Object.keys(change.environment ?? {})) {
    const variable = variables.find(item => text(item.env_variable, 128) === key);
    if (!variable) throw new ProviderReadError("http", 422, `這個 Egg 沒有 ${key} 這個啟動變數，請先用 server_info 的 panel_config 查詢`);
    // 客戶看不到的變數是管理員內部設定，不讓代理修改。
    if (variable.user_viewable !== true) throw new ProviderReadError("http", 403, `${key} 是管理員內部設定，不能由 AI 修改，請改問真人`);
  }
  const current = Object.fromEntries(Object.entries(record(container.environment))
    .map(([key, value]) => [key, typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : ""]));
  const startup = change.startup ?? (typeof container.startup_command === "string" ? container.startup_command : "");
  const image = typeof container.image === "string" ? container.image : "";
  if (!startup || !image) throw new ProviderReadError("response");
  await panelRequest(http, "PATCH", `api/application/servers/${positiveId(mapping.id)}/startup`, {
    startup, environment: { ...current, ...change.environment }, egg: num(mapping.egg), image,
    skip_scripts: change.skipScripts ?? container.skip_scripts === true
  }, "application");
  return { startup, ...(change.environment ? { environment: change.environment } : {}), ...(change.skipScripts === undefined ? {} : { skipScripts: change.skipScripts }) };
}

/** 目前的 Egg 與可切換的 Egg 清單（給代理決定 change_egg 的 egg）。 */
export async function eggOverview(http: PanelHttp, server: GameServer, uuid: string): Promise<unknown> {
  const mapping = await applicationServer(http, server, uuid);
  const eggs = await switchableEggs(http);
  const currentId = num(mapping.egg);
  const current = eggs.find(egg => egg.id === currentId);
  return {
    current: { egg: currentId, name: current?.name ?? null, nest: current?.nest ?? null, image: text(record(mapping.container).image, 512) },
    available: eggs.map(egg => ({ egg: egg.id, name: egg.name, nest: egg.nest }))
  };
}

/**
 * 主控台：連上 Wings 的 websocket。沒有 power 時只讀取最近的主控台輸出；
 * 有 power 時送出電源指令並看到伺服器進入 running、停下來或逾時為止（沿用 PteroAI 的確認方式）。
 */
export async function consoleSession(http: PanelHttp, uuid: string, options: { power?: "start" | "restart"; command?: string; timeoutMs?: number;
  /** 一直收到安裝結束（install completed）或逾時，不因為暫時沒有輸出就結束；用來收完整的安裝腳本輸出。 */ untilInstalled?: boolean }):
Promise<{ state: string; lines: string[] }> {
  const credentials = record(record(await panelRequest(http, "GET", `api/client/servers/${uuid}/websocket`)).data);
  const socket = credentials.socket;
  const token = credentials.token;
  if (typeof socket !== "string" || typeof token !== "string" || !/^wss:\/\//u.test(socket)) throw new ProviderReadError("response");
  const watch = options.power !== undefined;
  const timeoutMs = options.timeoutMs ?? (watch ? 90_000 : 6_000);
  return await new Promise((resolve, reject) => {
    let output = "";
    let state = "unknown";
    let started = false;
    let settled = false;
    let idle: NodeJS.Timeout | undefined;
    const ws = new WebSocket(socket, { headers: { Origin: http.base.origin } });
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(overall); clearTimeout(idle);
      try { ws.close(); } catch { /* 已關閉 */ }
      if (error) reject(error);
      else resolve({ state, lines: recentRedactedLogLines(output).slice(options.untilInstalled ? -150 : watch ? -60 : -100) });
    };
    const overall = setTimeout(() => finish(), timeoutMs);
    const quiet = () => { if (options.untilInstalled) return; clearTimeout(idle); idle = setTimeout(() => finish(), watch ? 30_000 : 2_500); };
    ws.onopen = () => ws.send(JSON.stringify({ event: "auth", args: [token] }));
    ws.onerror = () => finish(new ProviderReadError("transport"));
    ws.onclose = () => finish();
    ws.onmessage = (message: MessageEvent) => {
      let event: { event?: unknown; args?: unknown };
      try { event = JSON.parse(String(message.data)) as typeof event; } catch { return; }
      const args = Array.isArray(event.args) ? event.args.filter((arg): arg is string => typeof arg === "string") : [];
      switch (event.event) {
        case "auth success":
          if (watch) {
            ws.send(JSON.stringify({ event: "set state", args: [options.power] }));
            started = true;
          } else if (options.command !== undefined) {
            // 只收送出指令之後的輸出。
            output = "";
            ws.send(JSON.stringify({ event: "send command", args: [options.command] }));
          } else {
            ws.send(JSON.stringify({ event: "send logs", args: [null] }));
          }
          quiet();
          return;
        case "jwt error":
          finish(new ProviderReadError("http", 403));
          return;
        case "token expiring":
          // 長時間連線（等安裝完成）時，面板的連線權杖約 10 分鐘就過期：換新的權杖繼續收。
          void panelRequest(http, "GET", `api/client/servers/${uuid}/websocket`).then(fresh => {
            const renewed = record(record(fresh).data).token;
            if (typeof renewed === "string") ws.send(JSON.stringify({ event: "auth", args: [renewed] }));
          }, () => undefined);
          return;
        case "status":
          state = args[0] ?? state;
          if (watch && started && state === "running") finish();
          if (watch && started && state === "offline" && output) {
            // 啟動後又停下來：通常是崩潰，留一點時間收最後的輸出。
            clearTimeout(idle); idle = setTimeout(() => finish(), 1_500);
          }
          return;
        case "console output":
        case "install output":
        case "daemon message":
          output += `${args.join("\n")}\n`;
          if (output.length > 200_000) output = output.slice(-100_000);
          quiet();
          return;
        case "install completed":
          state = "install completed";
          finish();
          return;
      }
    };
  });
}
