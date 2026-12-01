#!/bin/bash
set -euo pipefail

unit=support-ai-discord-management.service
unit_source="/home/hatch/.config/support-ai-agent/$unit"
unit_dir=/etc/systemd/system

if [[ ! -f "$unit_source" || ! -r "$unit_source" ]]; then
  printf 'Cannot read the saved unit at %s.\n' "$unit_source" >&2
  exit 1
fi

# Serialize overlapping repair attempts using the saved unit as the lock.
exec 9<"$unit_source"
/usr/bin/flock --exclusive 9

needs_enable=false
for link in "$unit_dir/$unit" "$unit_dir/default.target.wants/$unit"; do
  if [[ ! -e "$link" && ! -L "$link" ]]; then
    needs_enable=true
  elif [[ ! -L "$link" || ! "$link" -ef "$unit_source" ]]; then
    printf 'Unexpected systemd entry at %s. Expected a symlink to %s.\n' "$link" "$unit_source" >&2
    exit 1
  fi
done

if [[ "$needs_enable" == true ]]; then
  /usr/bin/systemctl --no-ask-password enable "$unit_source"
elif [[ $(/usr/bin/systemctl show --property=LoadState --value "$unit") != loaded ]]; then
  # A previous repair may have been interrupted before systemd reloaded.
  /usr/bin/systemctl --no-ask-password daemon-reload
fi

if ! /usr/bin/systemctl is-active --quiet "$unit"; then
  printf 'Starting %s.\n' "$unit"
  /usr/bin/systemctl --no-ask-password start "$unit"
  /usr/bin/systemctl is-active "$unit"
fi
