/**
 * 代理可以請求的操作。伺服器操作依客服單的授權模式處理（唯讀不可、每次詢問、交給審核模型）；
 * staff 為 true 的操作一律由客服在管理頻道核准（例如審核訂單）。
 */
export interface ActionSpec {
  /** 給客戶與客服看的中文名稱。 */
  readonly label: string;
  /** 參數說明（給模型看）；空字串表示不需要參數。 */
  readonly params: string;
  /** 會刪除或覆寫資料、難以復原。 */
  readonly destructive?: boolean;
  /** 只能由客服核准。 */
  readonly staff?: boolean;
}

export const ACTIONS = {
  restart: { label: "重新啟動伺服器", params: "" },
  start: { label: "啟動伺服器", params: "" },
  stop: { label: "關閉伺服器", params: "" },
  kill: { label: "強制關閉伺服器", params: "" },
  send_command: { label: "在主控台執行指令", params: "command（不含斜線也可，例如 whitelist add Steve）" },
  write_file: { label: "寫入檔案", params: "path（/ 開頭）、content（完整新內容，會覆蓋整個檔案）", destructive: true },
  move_file: { label: "搬移／重新命名檔案", params: "from、to（都用 / 開頭的完整路徑）" },
  copy_file: { label: "複製檔案", params: "path（/ 開頭）" },
  delete_files: { label: "刪除檔案", params: "root（所在目錄，/ 開頭）、files（檔名清單，JSON 陣列或逗號分隔）", destructive: true },
  create_folder: { label: "建立資料夾", params: "root（上層目錄）、name" },
  compress_files: { label: "壓縮檔案", params: "root、files（檔名清單）" },
  decompress_file: { label: "解壓縮檔案", params: "root、file（壓縮檔名稱）" },
  chmod_file: { label: "修改檔案權限", params: "root、file、mode（例如 755）" },
  pull_file: { label: "從網址下載檔案到伺服器", params: "url（https）、directory（/ 開頭）、filename（選填）" },
  update_startup_variable: { label: "修改啟動參數", params: "key（環境變數名稱，取自 get_startup_config）、value（照這個變數的說明、規則與目前值或預設值的格式填，例如 Forge 版本要寫成「Minecraft版本-Forge版本」如 1.20.1-47.4.0，不是只寫 47.4.0）" },
  update_docker_image: { label: "更換 Docker 映像（例如切換 Java 版本）", params: "image（必須是 get_startup_config 列出的映像之一）" },
  reinstall: { label: "重新執行安裝腳本", params: "", destructive: true },
  rename_server: { label: "修改伺服器名稱", params: "name" },
  fix_stuck_install: { label: "修復卡在安裝腳本的伺服器", params: "" },
  create_backup: { label: "建立備份", params: "name（選填）、ignored（選填，排除的檔案）、locked（選填 true/false）" },
  delete_backup: { label: "刪除備份", params: "backup（備份 uuid）", destructive: true },
  restore_backup: { label: "還原備份", params: "backup（備份 uuid）、truncate（true 會先刪除目前所有檔案）", destructive: true },
  toggle_backup_lock: { label: "鎖定／解鎖備份", params: "backup（備份 uuid）" },
  create_database: { label: "建立資料庫", params: "database（名稱）、remote（允許連線來源，通常用 %）" },
  rotate_database_password: { label: "重設資料庫密碼", params: "database（資料庫 id）" },
  delete_database: { label: "刪除資料庫", params: "database（資料庫 id）", destructive: true },
  create_schedule: { label: "建立排程", params: "name、minute、hour、dayOfMonth、month、dayOfWeek（cron 欄位）、isActive、onlyWhenOnline（true/false）" },
  update_schedule: { label: "修改排程", params: "schedule（排程 id）以及 create_schedule 的所有欄位" },
  delete_schedule: { label: "刪除排程", params: "schedule（排程 id）" },
  run_schedule: { label: "立即執行排程", params: "schedule（排程 id）" },
  create_schedule_task: { label: "新增排程工作", params: "schedule、action（command/power/backup）、payload、timeOffset（秒）、continueOnFailure（true/false）" },
  delete_schedule_task: { label: "刪除排程工作", params: "schedule、task（工作 id）" },
  assign_allocation: { label: "新增連接埠", params: "" },
  set_primary_allocation: { label: "設定主要連接埠", params: "allocation（連接埠 id）" },
  set_allocation_notes: { label: "修改連接埠備註", params: "allocation、notes" },
  delete_allocation: { label: "移除連接埠", params: "allocation（連接埠 id）" },
  create_subuser: { label: "新增子使用者", params: "email、permissions（權限清單，例如 control.console）" },
  update_subuser: { label: "修改子使用者權限", params: "user（子使用者 uuid）、permissions" },
  delete_subuser: { label: "移除子使用者", params: "user（子使用者 uuid）" },
  change_egg: { label: "切換 Egg（遊戲類型或伺服器核心）", params: "egg（Egg id，用 server_info 的 eggs 查）、image（選填，Docker 映像）", destructive: true },
  update_startup_command: { label: "修改啟動指令（管理員層級）", params: "startup（完整啟動指令，可用 {{變數}}；先用 server_info 的 panel_config 看目前的指令與 Egg 預設）", destructive: true },
  set_startup_environment: { label: "設定啟動變數（管理員層級，含客戶不能改的變數）", params: "key（變數名稱，例如 SERVER_JARFILE）、value（照這個變數的說明、規則與目前值或預設值的格式填，例如 Forge 版本要寫成 1.20.1-47.4.0）" },
  set_skip_install_scripts: { label: "設定是否跳過安裝腳本", params: "skipScripts（true／false）" },
  accept_order: { label: "審核（接受）訂單並開通", params: "orderId（訂單 ID，取自 account_info 的 orders）", staff: true }
} as const satisfies Record<string, ActionSpec>;

export type ServerActionKind = keyof typeof ACTIONS;
export const ACTION_KINDS = Object.keys(ACTIONS) as ServerActionKind[];

export function isActionKind(value: string): value is ServerActionKind { return Object.hasOwn(ACTIONS, value); }
export function actionSpec(kind: string): ActionSpec | null { return isActionKind(kind) ? ACTIONS[kind] : null; }
export function actionLabel(kind: string): string { return actionSpec(kind)?.label ?? kind; }
/** 需要客服核准、不受客戶授權模式影響的操作。 */
export function isStaffAction(kind: string): boolean { return actionSpec(kind)?.staff === true; }
