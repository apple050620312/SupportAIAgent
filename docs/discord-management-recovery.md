# Discord management service recovery

The saved unit lives at `/home/hatch/.config/support-ai-agent/support-ai-discord-management.service`.
Its registration and `default.target.wants` links live in `/etc/systemd/system`
on the cell root overlay. A rebuild can replace that overlay. A systemd boot
unit or timer would need its own registration there, and systemd user
services would need a user manager at boot. This cell's user manager is
inactive and its linger state would live on the same overlay under
`/var/lib/systemd`.

The agent scheduler already stores the `codex-version-check` definition
under `/home/hatch/workspace/cron.d`. `findmnt -T` showed that directory and
the recovery script on the Btrfs-backed `/home/hatch` volume, separate from
the root overlay. The job definition predates the current cell's PID 1.

## Install the recovery script

From the repository checkout in the bot's runtime cell, install the script
beside the saved unit. This keeps the scheduler command stable across branch
switches.

```bash
install -m 0700 scripts/ensure-discord-management-service.sh \
  /home/hatch/.config/support-ai-agent/ensure-discord-management-service.sh
```

## Agent scheduler job

Have the orchestrator create this definition in the agent scheduler. Run the
task in the bot's runtime cell with systemd administration privileges.

```markdown
---
id: support-ai-discord-management-recovery
title: Recover the Discord management service
enabled: true
mode: task
schedule:
  kind: interval
  every: 5m
  timezone: UTC
timeout_secs: 120
---
Run `/home/hatch/.config/support-ai-agent/ensure-discord-management-service.sh`
once in the bot's runtime cell. It restores missing systemd registration or
boot enablement and starts the service if inactive. Record the command's
output and exit status in the run result. Keep successful runs silent and
let the next scheduled run retry failures.
```

## After a rebuild

1. The cell mounts `/home/hatch`, which contains the script, unit, launcher,
   and the repository's `.env.ticket-support`.
2. On the next five-minute tick once the scheduler can reach the cell, the
   script checks both symlinks. When either is missing, `systemctl enable`
   recreates the missing links and reloads the system manager. A conflicting
   entry causes a failed run with its path in the output.
3. The script starts the service if inactive. The existing launcher loads
   `.env.ticket-support` and initializes both Discord adapters. A running
   service keeps its current process.

Suspend the job during maintenance that requires the service to stay stopped.

## Verify recovery

After a rebuild, check the first scheduled run's result. Then check the
service and read both readiness lines from the current invocation.

```bash
unit=support-ai-discord-management.service
systemctl is-enabled "$unit"
systemctl is-active "$unit"
systemctl show "$unit" -p MainPID -p ActiveEnterTimestamp
invocation_id=$(systemctl show "$unit" -p InvocationID --value)
management='^Discord management ready in guild [0-9]+\. Channel [0-9]+ reachable\.$'
observer='^Ticket observer ready in draft-only shadow mode for guild [0-9]+\. Categories [0-9, ]+\. Ticket admission enabled\.$'
journalctl --utc "_SYSTEMD_INVOCATION_ID=$invocation_id" \
  --grep="$management|$observer" --no-pager
```

Expect `enabled`, `active`, a reachable management channel, and `Ticket
observer ready` with `Ticket admission enabled`. Allow time for the launcher
to finish its build and Discord login after a cold start.

To simulate a missing registration while the service is running, use this
Bash drill. The exit trap restores the link if the drill exits before repair.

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

Repeat the journal check above for the same invocation.
