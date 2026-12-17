import { Type, type Static, type TSchema } from "@sinclair/typebox";

const serviceRef = Type.String({ pattern: "^whmcs-service:[1-9][0-9]{0,15}$" });
const filePath = Type.String({
  minLength: 1, maxLength: 512,
  pattern: "^/(?!.*(?:^|/)\\.\\.(?:/|$))[^\\u0000\\r\\n]*$"
});
const boundedText = Type.String({ minLength: 1, maxLength: 262_144 });

export const RestartServerRequestSchema = Type.Object({
  serviceRef
}, { additionalProperties: false });
export const RestartServerResponseSchema = Type.Object({
  requested: Type.Literal(true), operation: Type.Literal("restart_server")
}, { additionalProperties: false });
export type RestartServerRequest = Static<typeof RestartServerRequestSchema>;
export type RestartServerResponse = Static<typeof RestartServerResponseSchema>;

const powerAction = Type.Object({
  operation: Type.Literal("power"), serviceRef,
  action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("kill")])
}, { additionalProperties: false });
const writeFile = Type.Object({ operation: Type.Literal("write_file"), serviceRef, path: filePath, content: boundedText }, { additionalProperties: false });
const moveFile = Type.Object({ operation: Type.Literal("move_file"), serviceRef, from: filePath, to: filePath }, { additionalProperties: false });
const startupVariable = Type.Object({ operation: Type.Literal("update_startup_variable"), serviceRef,
  key: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
  value: Type.String({ maxLength: 4096 })
}, { additionalProperties: false });
const dockerImage = Type.Object({ operation: Type.Literal("update_docker_image"), serviceRef,
  image: Type.String({ minLength: 1, maxLength: 512, pattern: "^[A-Za-z0-9][A-Za-z0-9._/:@-]*$" })
}, { additionalProperties: false });
const reinstall = Type.Object({ operation: Type.Literal("reinstall"), serviceRef }, { additionalProperties: false });
const suspension = Type.Object({ operation: Type.Union([Type.Literal("suspend"), Type.Literal("unsuspend")]), serviceRef }, { additionalProperties: false });

// ── Pterodactyl 用戶端 API 的其他操作（客戶在面板上能做的事）──
/** 相對於 root 的檔名，不可含 ..。 */
const relativeName = Type.String({ minLength: 1, maxLength: 255, pattern: "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\u0000\\r\\n]*$" });
const label = Type.String({ minLength: 1, maxLength: 191, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const uuid = Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
const numericId = Type.String({ pattern: "^[1-9][0-9]{0,15}$" });
const databaseId = Type.String({ pattern: "^[A-Za-z0-9]{1,32}$" });
const cron = Type.String({ minLength: 1, maxLength: 64, pattern: "^[0-9A-Za-z*/,\\-]+$" });
const subuserPermission = Type.String({ pattern: "^[a-z_]+\\.[a-z_]+$", maxLength: 64 });
const op = <T extends string, P extends Record<string, TSchema>>(name: T, properties: P) =>
  Type.Object({ operation: Type.Literal(name), serviceRef, ...properties }, { additionalProperties: false });
const scheduleFields = {
  name: label, minute: cron, hour: cron, dayOfMonth: cron, month: cron, dayOfWeek: cron,
  isActive: Type.Boolean(), onlyWhenOnline: Type.Boolean()
};

export const ServerOperationSchemas = [
  op("send_command", { command: Type.String({ minLength: 1, maxLength: 500, pattern: "^[^\\u0000\\r\\n]+$" }) }),
  op("copy_file", { path: filePath }),
  op("delete_files", { root: filePath, files: Type.Array(relativeName, { minItems: 1, maxItems: 50 }) }),
  op("create_folder", { root: filePath, name: relativeName }),
  op("compress_files", { root: filePath, files: Type.Array(relativeName, { minItems: 1, maxItems: 50 }) }),
  op("decompress_file", { root: filePath, file: relativeName }),
  op("chmod_file", { root: filePath, file: relativeName, mode: Type.String({ pattern: "^[0-7]{3,4}$" }) }),
  op("pull_file", { url: Type.String({ minLength: 9, maxLength: 2048, pattern: "^https://[^\\s]+$" }), directory: filePath,
    filename: Type.Optional(relativeName) }),
  op("rename_server", { name: label }),
  op("create_backup", { name: Type.Optional(label), ignored: Type.Optional(Type.String({ maxLength: 2000 })), locked: Type.Optional(Type.Boolean()) }),
  op("delete_backup", { backup: uuid }),
  op("restore_backup", { backup: uuid, truncate: Type.Boolean() }),
  op("toggle_backup_lock", { backup: uuid }),
  op("create_database", { database: Type.String({ minLength: 1, maxLength: 48, pattern: "^[A-Za-z0-9_]+$" }),
    remote: Type.String({ minLength: 1, maxLength: 64, pattern: "^[0-9A-Za-z.%:_-]+$" }) }),
  op("rotate_database_password", { database: databaseId }),
  op("delete_database", { database: databaseId }),
  op("create_schedule", scheduleFields),
  op("update_schedule", { schedule: numericId, ...scheduleFields }),
  op("delete_schedule", { schedule: numericId }),
  op("run_schedule", { schedule: numericId }),
  op("create_schedule_task", { schedule: numericId, action: Type.Union([Type.Literal("command"), Type.Literal("power"), Type.Literal("backup")]),
    payload: Type.String({ maxLength: 2000 }), timeOffset: Type.Integer({ minimum: 0, maximum: 900 }), continueOnFailure: Type.Boolean() }),
  op("delete_schedule_task", { schedule: numericId, task: numericId }),
  op("assign_allocation", {}),
  op("set_primary_allocation", { allocation: numericId }),
  op("set_allocation_notes", { allocation: numericId, notes: Type.String({ maxLength: 255 }) }),
  op("delete_allocation", { allocation: numericId }),
  op("create_subuser", { email: Type.String({ minLength: 3, maxLength: 191, pattern: "^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$" }),
    permissions: Type.Array(subuserPermission, { minItems: 1, maxItems: 64 }) }),
  op("update_subuser", { user: uuid, permissions: Type.Array(subuserPermission, { minItems: 1, maxItems: 64 }) }),
  op("delete_subuser", { user: uuid }),
  /** 卡在安裝腳本：暫停再恢復伺服器，讓面板重新整理安裝狀態（沿用 PteroAI 的處理方式）。 */
  op("fix_stuck_install", {}),
  // 切換 Egg（遊戲類型或伺服器核心，例如 Paper → NeoForge、Minecraft → Terraria）。egg 取自 server_info 的 eggs；image 不填時用該 Egg 的第一個映像。
  op("change_egg", { egg: numericId, image: Type.Optional(Type.String({ minLength: 1, maxLength: 512, pattern: "^[A-Za-z0-9][A-Za-z0-9._/:@-]*$" })) }),
  // 管理員層級的啟動設定（Application API PATCH /startup）：用戶端 API 改不了的啟動指令、不開放客戶修改的變數、是否跳過安裝腳本。
  op("update_startup_command", { startup: Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\u0000\\r\\n]+$" }) }),
  op("set_startup_environment", { key: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }), value: Type.String({ maxLength: 4096 }) }),
  op("set_skip_install_scripts", { skipScripts: Type.Boolean() })
] as const;

/** 原本的操作（逐一匯出，供產生指出欄位的錯誤說明）。 */
export const BasicOperationSchemas = [powerAction, writeFile, moveFile, startupVariable, dockerImage, reinstall, suspension] as const;

/** Model-facing mutation proposal. It never contains a provider ID or credential. */
export const MutationOperationSchema = Type.Union([
  powerAction, writeFile, moveFile, startupVariable, dockerImage, reinstall, suspension, ...ServerOperationSchemas
]);
export const MUTATION_OPERATIONS = ["power", "write_file", "move_file", "update_startup_variable", "update_docker_image", "reinstall",
  "suspend", "unsuspend", ...ServerOperationSchemas.map(schema => schema.properties.operation.const)] as const;

/** 伺服器的唯讀查詢（客戶在面板上看得到的資料）。 */
export const ServerQuerySchema = Type.Union([
  Type.Object({ topic: Type.Union([Type.Literal("details"), Type.Literal("backups"), Type.Literal("databases"), Type.Literal("schedules"),
    Type.Literal("allocations"), Type.Literal("subusers"), Type.Literal("activity"), Type.Literal("console"), Type.Literal("eggs"), Type.Literal("install_status"), Type.Literal("install_watch"), Type.Literal("panel_config")]) }, { additionalProperties: false }),
  Type.Object({ topic: Type.Literal("schedule"), schedule: numericId }, { additionalProperties: false }),
  Type.Object({ topic: Type.Literal("file_download_link"), path: filePath }, { additionalProperties: false }),
  Type.Object({ topic: Type.Literal("backup_download_link"), backup: uuid }, { additionalProperties: false })
]);
export type ServerQuery = Static<typeof ServerQuerySchema>;
export type MutationOperation = Static<typeof MutationOperationSchema>;

export const MutationProposalResponseSchema = Type.Object({
  requested: Type.Literal(true), approvalId: Type.String({ pattern: "^[0-9a-f-]{36}$" }),
  operationDigest: Type.String({ pattern: "^[0-9a-f]{64}$" }), expiresAt: Type.Integer({ minimum: 0 })
}, { additionalProperties: false });
export type MutationProposalResponse = Static<typeof MutationProposalResponseSchema>;

export const ExecuteMutationRequestSchema = Type.Object({
  approvalId: Type.String({ pattern: "^[0-9a-f-]{36}$" })
}, { additionalProperties: false });
export const ExecuteMutationResponseSchema = Type.Object({
  executed: Type.Literal(true), operation: Type.String({ minLength: 1, maxLength: 64 })
}, { additionalProperties: false });
export type ExecuteMutationRequest = Static<typeof ExecuteMutationRequestSchema>;
export type ExecuteMutationResponse = Static<typeof ExecuteMutationResponseSchema>;

export const FileListEntrySchema = Type.Object({ name: Type.String({ minLength: 1, maxLength: 191 }), directory: Type.Boolean() }, { additionalProperties: false });
export const FileListResponseSchema = Type.Object({ path: filePath, entries: Type.Array(FileListEntrySchema, { maxItems: 1000 }) }, { additionalProperties: false });
export const FileContentsResponseSchema = Type.Object({ path: filePath, content: Type.String({ maxLength: 262_144 }) }, { additionalProperties: false });
export type FileListResponse = Static<typeof FileListResponseSchema>;
export type FileContentsResponse = Static<typeof FileContentsResponseSchema>;
export const StartupVariableSchema = Type.Object({
  key: Type.String({ minLength: 1, maxLength: 128 }), value: Type.String({ maxLength: 4096 }), editable: Type.Boolean(),
  // Egg 定義的名稱、說明、預設值與驗證規則：讓 AI 照正確格式填值（例如 Forge 版本要寫 1.20.1-47.4.0）。
  name: Type.Optional(Type.String({ maxLength: 191 })), description: Type.Optional(Type.String({ maxLength: 1024 })),
  defaultValue: Type.Optional(Type.String({ maxLength: 512 })), rules: Type.Optional(Type.String({ maxLength: 300 }))
}, { additionalProperties: false });
export const StartupConfigResponseSchema = Type.Object({
  startupCommand: Type.String({ maxLength: 4096 }), dockerImages: Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 }),
  variables: Type.Array(StartupVariableSchema, { maxItems: 256 })
}, { additionalProperties: false });
export type StartupConfigResponse = Static<typeof StartupConfigResponseSchema>;
