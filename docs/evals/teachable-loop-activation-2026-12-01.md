# 可教迴圈啟用與影子試跑 · 2026-12-01

## 管理群

管理群機器人 `1527630462590128128` 已連上伺服器 `1369659107375841340`，並透過 Discord API 讀取同一伺服器的文字頻道 `1577250837955350628`。確認機器人可檢視頻道、讀取歷史、發訊息和上傳附件。頻道的 `@everyone` 無檢視權限。

將 `TEACHING_DISCORD_ADMIN_ROLE_ID` 設為管理伺服器 ID。Discord.js 在已快取的成員角色中包含此 ID。`ManagementPolicy.assertStaff` 同時核對伺服器和頻道，讓有權存取管理群的人教學及回答。Adapter 與 Core 都會對批准與拒絕執行 `assertOwner`，Core 另外核對提案原始訊息及版本。 [授權政策](../../apps/support-core/src/domain/teaching-policy.ts) · [Discord adapter](../../scripts/lib/discord-management.ts) · [提案服務](../../apps/support-core/src/services/teaching-service.ts)

### 正式頻道驗證

| 項目 | 實測證據 |
| --- | --- |
| Components V2 | Discord 回讀測試卡片帶有旗標 `32768`。提案有 Container、標題、小字、fenced diff 和可用的批准／拒絕按鈕。轉述卡片有 Container 和回答按鈕。 |
| 批准 | 負責人操作提案 `1577257108749942805` 後，Discord 回讀為已批准並發布，兩個按鈕均停用。 |
| 拒絕 | 首輪兩張提案共用一篇測試文章，批准後第二張的基準版本已過期。另建獨立提案 `1577258482804064308` 複驗，負責人按拒絕後，Discord 回讀為已拒絕，兩個按鈕均停用。 |
| 回答 | 在 `1577257116962525282` 開啟並送出 modal。Discord 接受回覆，管理群收到測試草稿，原卡片的回答按鈕停用。 |
| 清理 | Discord 確認刪除四張測試卡片及兩則測試後續訊息。 |

測試使用獨立的記憶體提案、轉述及知識資料。實際 Markdown 與語意索引未寫入。另以短測試輸入驗證 sub2api `gpt-6-luna` 回應和 OpenAI `text-embedding-3-small` 向量。

### 服務操作

`support-ai-discord-management.service` 以系統層級的 systemd 單元執行 `pnpm start:discord-management`，因為此 VM 無 systemd 使用者匯流排。單元已啟用於 `default.target`，初次 Gateway Ready 為 09:35:46 UTC，執行服務重啟後於 09:38:19 UTC 再次 Ready。

```bash
systemctl status support-ai-discord-management.service --no-pager
journalctl --utc -u support-ai-discord-management.service -n 30 --no-pager
systemctl restart support-ai-discord-management.service
```

以本次啟動的 journal 紀錄確認 Discord 已重新連線。

```bash
invocation_id=$(systemctl show support-ai-discord-management.service -p InvocationID --value)
journalctl --utc "_SYSTEMD_INVOCATION_ID=$invocation_id" --grep='^Discord management ready$' --no-pager
```

單元與非機密設定放在 `~/.config/support-ai-agent/`。啟動時從既有的 0600 憑證檔讀取 Discord token 和 embeddings key，聊天金鑰沿用 `run-with-sub2api-key.sh`。同一目錄的 Node 預載模組讓 Discord REST 請求使用 VM 的出口代理。

整台 VM 重開後的自動恢復尚待驗證。`/etc` 位於 VM 的 overlay，若重建後遺失 systemd 登錄，可從保存在工作區 home 的單元檔重新啟用。

```bash
systemctl enable --now /home/hatch/.config/support-ai-agent/support-ai-discord-management.service
```

## 影子試跑

本機 Git 忽略的 `.env.ticket-support` 已設定主伺服器 `1209854332741222490`、`SHADOW_AUTO_ADMIT=true` 與以下三個分類。Discord 已確認這三個 ID 均為該伺服器的分類。

| 工單分類 | Discord ID |
| --- | --- |
| 一般客服 | `1503929149625209033` |
| 帳務支援 | `1503929210748801148` |
| 售後服務 | `1503929271301967943` |

原啟動器只按伺服器與指定工單頻道篩選。分類篩選位於獨立分支 `feat/shadow-category-admission`（`996bc3d`）。`SHADOW_AUTO_ADMIT_CATEGORY_IDS` 會在頻道建立及首次接納時核對父分類。分支程式尚未合併至 `main`。 [影子試跑操作文件](../testing-ticket-shadow.md)

授權預檢已在載入 baseline 及連線 provider 前停止。影子試跑未啟動，實際工單接納、私人審核串與草稿驗證待以下缺件到位。

- 四項授權確認 `TICKET_SUPPORT_ACK`、`TICKET_BASELINE_REVIEW_ACK`、`GETCLIENTID_REVIEW_ACK`、`PTERODACTYL_EXTERNAL_ID_ACK`。
- `TICKET_BOT_ROOT` 指向已審查、已解壓及安裝相依套件的 baseline，並備妥測試 Discord bot 與 baseline 資料庫部署設定。
- 主伺服器的審核人員 `TICKET_STAFF_USER_IDS` 與工單簽章金鑰 `TICKET_CONTEXT_KEY`。
- WHMCS 測試環境 `WHMCS_BASE_URL`、`WHMCS_API_IDENTIFIER`、`WHMCS_API_SECRET`。
- Pterodactyl 測試環境 `PTERODACTYL_BASE_URL`、`PTERODACTYL_APPLICATION_API_KEY`、`PTERODACTYL_CLIENT_API_KEY`。

離線測試覆蓋新工單接納、私人串草稿、接受／修改／拒絕，也確認客戶頻道發送路徑保持未呼叫。實際試跑須用已授權的新工單驗證。 [啟動設定](../../scripts/lib/ticket-support-setup.ts) · [工單測試](../../scripts/test/discord-ticket.test.ts)

## 測試

- `main` 通過 `pnpm build`、`pnpm test`（494 項）、`pnpm typecheck` 與 `pnpm lint`。
- 分類分支通過 `pnpm test`（496 項，含 build）、`pnpm typecheck` 與 `pnpm lint`。
