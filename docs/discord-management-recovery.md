# Discord 管理服務復原手冊

服務單元檔儲存在 `/home/hatch/.config/support-ai-agent/support-ai-discord-management.service`。systemd 註冊與 `default.target.wants` 符號連結位於 `/etc/systemd/system` overlay，重建時可能需要恢復。系統層級的啟動服務或計時器也需在其中註冊。此環境的 systemd 使用者管理器目前未啟用。使用者服務若要在開機時執行，所需的 linger 狀態也位於同一 overlay 的 `/var/lib/systemd`。

排程器已把 `codex-version-check` 定義存於 `/home/hatch/workspace/cron.d`。透過 `findmnt -T` 確認排程目錄和復原腳本均位於獨立的 Btrfs 掛載區 `/home/hatch`。排程定義早於此環境目前的 PID 1。

## 安裝復原腳本

在 bot 執行環境的專案根目錄，把腳本安裝到服務單元檔旁，讓排程在切換專案分支時仍可使用相同路徑。

```bash
install -m 0700 scripts/ensure-discord-management-service.sh \
  /home/hatch/.config/support-ai-agent/ensure-discord-management-service.sh
```

## 排程設定

由協調器在 agent 排程器新增下列設定。工作須在有 systemd 管理權限的 bot 執行環境中執行。

```markdown
---
id: support-ai-discord-management-recovery
title: 復原 Discord 管理服務
enabled: true
mode: task
schedule:
  kind: interval
  every: 5m
  timezone: UTC
timeout_secs: 120
---
在 bot 執行環境執行一次 `/home/hatch/.config/support-ai-agent/ensure-discord-management-service.sh`。
腳本會補上缺少的 systemd 註冊或開機啟用設定，並在服務未執行時啟動。
在執行結果記錄指令輸出與結束狀態。成功時保持安靜，失敗則由下一次排程重試。
```

## 重建後的行為

1. 掛載 `/home/hatch` 後，即可讀取腳本、服務單元檔、啟動器和專案的 `.env.ticket-support`。
2. 排程器能存取執行環境後，下一次五分鐘排程會檢查兩個符號連結。若缺少連結，`systemctl enable` 會補上連結並重新載入 systemd。若有衝突項目，執行結果會顯示路徑及失敗狀態。
3. 腳本在服務未執行時啟動。啟動器載入 `.env.ticket-support`，並初始化管理 bot 與客服單觀察器。運作中的服務沿用現有程序。

維護期間若需保持服務停止，先暫停排程。

## 驗證復原

重建後先檢查第一次排程的執行結果，再確認服務狀態及此次啟動的兩則就緒日誌。

```bash
unit=support-ai-discord-management.service
systemctl is-enabled "$unit"
systemctl is-active "$unit"
systemctl show "$unit" -p MainPID -p ActiveEnterTimestamp
invocation_id=$(systemctl show "$unit" -p InvocationID --value)
management='^Discord 管理 bot 已就緒。伺服器 [0-9]+ 的管理頻道 [0-9]+ 可存取。$'
observer='^客服單觀察器已就緒。Discord 伺服器 [0-9]+，分類 [0-9, ]+，客服單納入已啟用。$'
journalctl --utc "_SYSTEMD_INVOCATION_ID=$invocation_id" \
  --grep="$management|$observer" --no-pager
```

確認服務顯示 `enabled` 與 `active`、管理頻道可存取，且觀察器日誌顯示「客服單納入已啟用」。冷啟動須等建置及 Discord 登入完成。

可用下列 Bash 指令模擬服務運作中遺失註冊。若演練提早結束，結束處理程序會嘗試恢復連結。

```bash
(
  set -eu
  unit=support-ai-discord-management.service
  saved_unit="/home/hatch/.config/support-ai-agent/$unit"
  link="/etc/systemd/system/$unit"
  systemctl is-active --quiet "$unit"
  [[ -L "$link" && "$link" -ef "$saved_unit" ]]
  invocation_id=$(systemctl show "$unit" -p InvocationID --value)
  saved_digest=$(sha256sum "$saved_unit")
  trap '[[ -L "$link" ]] || systemctl --no-ask-password enable "$saved_unit"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  unlink -- "$link"
  /home/hatch/.config/support-ai-agent/ensure-discord-management-service.sh

  [[ -L "$link" && "$link" -ef "$saved_unit" ]]
  [[ $(sha256sum "$saved_unit") == "$saved_digest" ]]
  [[ $(systemctl show "$unit" -p InvocationID --value) == "$invocation_id" ]]
  systemctl is-active "$unit"
)
```

使用相同的啟動 ID 再查一次上述日誌。
