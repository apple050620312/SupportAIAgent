#!/bin/bash
set -euo pipefail

unit=support-ai-discord-management.service
unit_source="/home/hatch/.config/support-ai-agent/$unit"
unit_dir=/etc/systemd/system

if [[ ! -f "$unit_source" || ! -r "$unit_source" ]]; then
  printf '無法讀取已儲存的服務單元 %s。\n' "$unit_source" >&2
  exit 1
fi

# 鎖定已儲存的服務單元，避免修復程序重疊。
exec 9<"$unit_source"
/usr/bin/flock --exclusive 9

needs_enable=false
for link in "$unit_dir/$unit" "$unit_dir/default.target.wants/$unit"; do
  if [[ ! -e "$link" && ! -L "$link" ]]; then
    needs_enable=true
  elif [[ ! -L "$link" || ! "$link" -ef "$unit_source" ]]; then
    printf 'systemd 項目 %s 應為指向 %s 的符號連結。\n' "$link" "$unit_source" >&2
    exit 1
  fi
done

if [[ "$needs_enable" == true ]]; then
  /usr/bin/systemctl --no-ask-password enable "$unit_source"
elif [[ $(/usr/bin/systemctl show --property=LoadState --value "$unit") != loaded ]]; then
  # 若上次修復先中斷，重新載入 systemd 使註冊生效。
  /usr/bin/systemctl --no-ask-password daemon-reload
fi

if ! /usr/bin/systemctl is-active --quiet "$unit"; then
  printf '正在啟動 %s。\n' "$unit"
  /usr/bin/systemctl --no-ask-password start "$unit"
  /usr/bin/systemctl is-active "$unit"
fi
