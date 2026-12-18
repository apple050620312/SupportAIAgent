---
name: modpack-install
title: 安裝 Minecraft 模組包、整合包或切換模組載入器
summary: 客戶要裝模組包或整合包（Forge、NeoForge、Fabric、Quilt、CurseForge、Modrinth、FTB）、換成模組伺服器、或模組伺服器開不起來時
---

# 安裝模組包與整合包的作業流程

這是內部作業流程，照著做；跟客戶說明時用白話，不要整段貼給客戶。代裝的收費（例如伺服包與客戶端包價格不同）一律由真人判斷：客戶問價格或要求代裝時用 ask_staff，不要自己報價。

## 1. 先確認拿到的是什麼

1. 問清楚或查出：整合包名稱與版本、Minecraft 版本、載入器（Forge、NeoForge、Fabric、Quilt）與版本、客戶手上的是「伺服器包」還是只有「客戶端包」。
2. 檔案在伺服器上時用 list_files 看結構（壓縮檔先解壓到獨立資料夾，見第 3 步）：
   - Forge：有 `run.sh`／`run.bat`、`libraries/net/minecraftforge/forge/<MC版本>-<Forge版本>/`、`user_jvm_args.txt`，或 `forge-<版本>.jar`（1.16.5 以前）。
   - NeoForge：`libraries/net/neoforged/neoforge/<版本>/`。
   - Fabric：`fabric-server-launch.jar`、`.fabric/`；Quilt：`quilt-server-launch.jar`。
   - CurseForge 客戶端包：根目錄只有 `manifest.json`、`modlist.html`、`overrides/`，沒有啟動檔。
   - Modrinth：`modrinth.index.json`（.mrpack 解開後）。
3. 版本從檔名或 `run.sh` 裡的路徑讀，例如 `libraries/net/minecraftforge/forge/1.20.1-47.4.0/unix_args.txt` 代表 Minecraft 1.20.1、Forge 47.4.0。
4. 只有客戶端包時：伺服器端要自己挑出能在伺服器跑的模組（客戶端專用模組會讓伺服器崩潰），比較費工，先告訴客戶並用 ask_staff 請同事評估。

## 2. 設定伺服器核心（server_info 的 eggs 列出可切換的 Egg）

| 載入器 | Egg | 版本變數（照 get_startup_config 的說明與格式填） |
|---|---|---|
| Forge | 模組｜Forge 增強版 | `MC_VERSION` 填 Minecraft 版本；`FORGE_VERSION` 一定要寫成「Minecraft版本-Forge版本」，例如 `1.20.1-47.4.0`（只寫 `47.4.0` 安裝會失敗） |
| NeoForge | 模組｜NeoForge | `NEOFORGE_VERSION` 填 NeoForge 版本，例如 `20.4.194`、`21.1.77` |
| Fabric | 模組｜Fabric | `MC_VERSION`、`LOADER_VERSION`（Fabric Loader 版本）、`FABRIC_VERSION` |
| Quilt | 模組｜Quilt | `MC_VERSION` 一定要填確切版本（不能填 latest） |
| CurseForge 整合包 | 整合包｜CurseForge 通用 | `PROJECT_ID`（整合包頁面的專案 ID；客戶上傳的 server.zip 填 `zip`）、`VERSION_ID` |
| Modrinth、FTB、Technic | 對應的整合包 Egg | 依變數說明填專案與版本 |

Java 版本（update_docker_image，選 Egg 提供的映像）：1.16.5 以前 Java 8；1.17 Java 16；1.18～1.20.4 Java 17；1.20.5 以後 Java 21；更新的版本照 Egg 映像名稱的說明。

順序：
1. 先備份客戶要保留的資料（create_backup；備份額度是 0 時用 compress_files 把 world、config、mods 等壓成一個檔）。
2. change_egg 切換到對應 Egg（不會刪除檔案）。
3. update_docker_image 換成對應的 Java。
4. update_startup_variable 依上表填版本。
5. reinstall 重新安裝核心：Forge 1.17 以後的安裝腳本會下載 libraries 並在根目錄建立 `unix_args.txt` 連結；系統會在背景收安裝輸出，裝好後再接著做。安裝輸出出現 `Error downloading forge version` 或 `install failed` 就是版本填錯。

## 3. 放整合包的檔案

1. 客戶上傳的壓縮檔：先 create_folder 建一個空資料夾，把壓縮檔移進去再解壓（decompress_file），不要直接在根目錄解壓。
2. 找到伺服器包裡真正的伺服器根目錄（有 `mods`、`config` 的那一層），把那一層「裡面的內容」移到伺服器根目錄 `/`，不要多包一層資料夾。
3. 不要覆蓋重新安裝產生的 `libraries/` 與根目錄的 `unix_args.txt`；整合包自己的 `run.sh`、`run.bat`、`user_jvm_args.txt` 可以留著，但啟動由面板的啟動指令決定。
4. `/mods` 已經存在時無法直接用同名搬移：先把舊的改名保留（例如 `mods_old`），再移入新的。
5. 世界資料：整合包帶了 `world` 而伺服器上也有世界時，先問客戶要用哪一個，不要自己覆蓋。
6. 確認 `eula.txt` 是 `eula=true`（客戶需要同意 Minecraft EULA；沒有時告訴客戶並請他同意）。

## 4. 開機驗證與常見錯誤

開機（start），用 get_server_logs 看日誌直到出現 `Done (`。看到錯誤就對照：

| 日誌 | 原因與處理 |
|---|---|
| 啟動指令跑去執行 `server.jar`、或找不到 `unix_args.txt` | 根目錄沒有 `unix_args.txt`：通常是 FORGE_VERSION 格式錯，修正後重新安裝；不要自己改啟動指令繞過 |
| `UnsupportedClassVersionError`、`class file version` | Java 版本不對，照上面的對照換映像 |
| `Missing data pack`、`Failed to load datapacks` | 模組沒放齊（`/mods` 是空的或少了），回到第 3 步 |
| `Attempted to load class ... for invalid dist DEDICATED_SERVER`、`net/minecraft/client/` | 有客戶端專用模組，從 crash report 找出模組名稱，請客戶確認後移出 `mods` |
| `Mod ... requires ...`、`Missing or unsupported mandatory dependencies` | 缺前置模組或版本不合，列出缺少的模組請客戶確認來源 |
| `OutOfMemoryError`、被系統終止 | 記憶體不夠，見下方 |
| 日誌停在載入很久 | 大型整合包第一次啟動可能要好幾分鐘，等一下再查，不要急著重開 |

大型整合包（尤其上百個模組的中國大陸整合包）通常需要 12 GB 以上記憶體；方案明顯不夠時，照升級建議的規則用 product_prices 查合適的方案告訴客戶一次。

## 5. 收尾

- 開機成功後告訴客戶：用了哪個 Egg 與版本、檔案放在哪、還保留了哪些舊資料（例如 `mods_old`、備份壓縮檔），請客戶進遊戲確認。
- 臨時的解壓資料夾留著，問客戶要不要刪，不要自己刪。
