# Discord observer shadow pilot

超大 GPT (`1527630462590128128`) uses one Discord client and one gateway
login for management in the admin guild (`1369659107375841340`) and ticket
observation in the main guild (`1209854332741222490`). The observer drafts
only in a private, non-invitable review thread inside each admitted ticket.
Staff send approved replies themselves. CoffeeBot still handles production
tickets.

## Before the first live run

1. Confirm 超大 GPT is in the main guild. The owner confirmed membership on
   2026-12-01.
2. Check **Message Content Intent** and **Server Members Intent** for the
   application in the Discord Developer Portal. Message Content exposes the
   ticket text, embeds and review commands. Server Members supports staff-role
   enumeration and private thread membership verification. The launcher also
   requests the standard Guilds and Guild Messages intents.
3. Verify the bot's effective permissions on newly generated text channels in
   each category, including the ticket bot's channel-specific overwrites.

   | Ticket category | ID |
   | --- | --- |
   | General | `1503929149625209033` |
   | Billing | `1503929210748801148` |
   | After-sales | `1503929271301967943` |

   授予 **View Channel** 和 **Read Message History** 以讀取開單嵌入訊息與客戶訊息。
   授予 **Create Private Threads**、**Send Messages in Threads** 和 **Manage Threads**
   以建立及查詢私人審閱討論串並發佈草稿。上層頻道維持禁止 **Send Messages**。
   客服單機器人建立頻道時若使用個別權限覆寫，類別授予的權限可能不會生效。
   觀察器須在頻道建立時就能存取，才能接收自動納入所需的開單事件。
4. Verify staff role `1211252450066169948` and its reviewers' **View Channel**,
   **Read Message History**, and **Send Messages in Threads** permissions on
   those tickets. Reserve **Administrator** and effective **Manage Threads**
   for trusted staff and the observer. Guild ownership and these permissions
   can bypass private thread membership. Give reviewers parent access through
   the staff role so losing it also removes access to earlier drafts.
5. Have the owner check and rotate the hard-coded Pterodactyl key in the
   CoffeeBot baseline and confirm the observer's configured Panel credentials
   are current.

## Start and verify the service

Run the observer through `support-ai-discord-management.service`. Its existing
wrapper runs `pnpm start:discord-management`, the unified launcher, from the
repository root. The wrapper reads the mode-600 Discord token at runtime from
`~/.config/support-ai-agent/discord-bot-token` and uses the existing sub2api key
wrapper and Discord REST preload. The standalone `pnpm start:ticket-observer`
command and `scripts/run-ticket-observer.ts` launcher were removed. Reserve
this bot token for the systemd process.

Rebuild recovery, including the scheduler job and verification steps, is
documented in the [service recovery runbook](discord-management-recovery.md).

The saved unit is `~/.config/support-ai-agent/support-ai-discord-management.service`.
Set these entries in its `[Service]` section for a live health check.

```ini
Environment=TICKET_OBSERVER_ENABLED=true
Environment=SHADOW_AUTO_ADMIT=false
Environment=SHADOW_TICKET_CHANNEL_IDS=
```

With `TICKET_OBSERVER_ENABLED=true`, the launcher loads the existing mode-600
`.env.ticket-support`. The unit's admission settings override that file. The
health check starts both adapters, checks the management text channel and all
three ticket categories, and leaves ticket admission paused.

```bash
# Restore registration if the /etc overlay was rebuilt.
systemctl enable ~/.config/support-ai-agent/support-ai-discord-management.service
systemctl daemon-reload
systemctl restart support-ai-discord-management.service
systemctl status support-ai-discord-management.service --no-pager
invocation_id=$(systemctl show support-ai-discord-management.service -p InvocationID --value)
journalctl --utc "_SYSTEMD_INVOCATION_ID=$invocation_id" \
  --grep='^Discord management ready|^Ticket observer ready' --no-pager
```

Expect `Discord management ready` with reachable channel `1577250837955350628`
and `Ticket observer ready` with the three category IDs and `Ticket admission paused`.
Those checks read channel metadata. Permissions on generated tickets and the
real opening event still need verification. To restore management-only
operation, remove `TICKET_OBSERVER_ENABLED` from the unit, reload and restart.

Once the owner clears the checklist and authorizes the live run, set
`SHADOW_AUTO_ADMIT=true` and leave `SHADOW_TICKET_CHANNEL_IDS` empty in
`.env.ticket-support` to admit new tickets in all three configured categories.
Remove both admission overrides from the unit, then repeat the reload, restart
and verification above. The observer's readiness line should end with
`Ticket admission enabled.` To pause admission again, restore both overrides
and repeat the reload and restart.

Use `SHADOW_AUTO_ADMIT=false` and `SHADOW_TICKET_CHANNEL_IDS` in
`.env.ticket-support` for a pilot limited to specific tickets.

## Observer settings

| Existing setting | Observer use |
| --- | --- |
| `TEST_TICKET_GUILD_ID` | Main guild ID `1209854332741222490`. |
| `SHADOW_AUTO_ADMIT` | Defaults to `true` and watches new text channels. `false` with an empty allowlist pauses all admission. |
| `SHADOW_AUTO_ADMIT_CATEGORY_IDS` | Required comma-separated category IDs from the table above. |
| `SHADOW_TICKET_CHANNEL_IDS` | Optional comma-separated list. When set, it limits admission to those channels. Existing listed tickets must have an identifiable pinned opening message and still grant the customer access to write. |
| `TICKET_STAFF_ROLE_IDS` | Required comma-separated reviewer role IDs. The pilot role is `1211252450066169948`. |
| `TICKET_CONTEXT_KEY` | Signs the existing 60-second ticket context. |
| `TICKET_SUPPORT_ACK`, `GETCLIENTID_REVIEW_ACK`, `PTERODACTYL_EXTERNAL_ID_ACK` | Existing support authorization, identity contract and service mapping settings. |
| `WHMCS_BASE_URL`, `WHMCS_API_IDENTIFIER`, `WHMCS_API_SECRET` | WHMCS installation URL and read credentials. |
| `PTERODACTYL_BASE_URL`, `PTERODACTYL_APPLICATION_API_KEY`, `PTERODACTYL_CLIENT_API_KEY` | Panel installation URL and the keys used for external-ID mapping and resources. The installation URL is `https://panel.coffeehost.net`. |
| `AGENT_LIVE_MODEL`, `MODEL_PROVIDER`, `MODEL_ID` | Enable the live model with `AGENT_LIVE_MODEL=1`. The pilot uses `MODEL_PROVIDER=sub2api`. `MODEL_ID` selects the model when set. |
| `SUPPORT_CORE_PORT` | Optional loopback port, default `3001`. |
| `SUPPORT_KNOWLEDGE_ROOT`, `KB_INDEX_PATH`, `EMBEDDING_PROVIDER` | Existing shared knowledge settings. Local Markdown is available without embeddings. Semantic retrieval, when configured, uses official OpenAI embeddings. |

## Ticket and account reads

On channel creation the observer waits up to 30 seconds for a CoffeeBot
(`1484835764184547368`) opening embed and a single customer mention. Only
messages from that customer can trigger a draft. The observer checks the
customer's direct channel permissions and the parent category again before
starting a turn and publishing the draft. After staff reply in the parent,
the next customer message produces another draft in the same private review
thread. A channel closure, deletion, category move, removed opener, lost
customer send permission or Discord disconnect revokes current admission.
Restart clears draft IDs.

When auto-admission is enabled without an allowlist, the startup scan can
backfill the latest unanswered customer message from an opening embed. If
staff have already answered it, the observer waits for a new customer message.
Tickets with an existing review thread or prior shadow attempt are skipped
during backfill.

Support Core binds provider reads to the authenticated Discord user. It
resolves WHMCS `GetClientID`, verifies the active client with
`GetClientsDetails`, then lists the client's products with
`GetClientsProducts`. An opener's WHMCS service link selects a server only
when it matches an owned, active Pterodactyl product. Without a service hint,
one eligible product can be selected. Multiple matches leave the server
unselected. Core rechecks ownership before resolving the service by external
ID in Pterodactyl. The observer's Pterodactyl transport accepts only GET.

The same Vercel runner retrieves shared knowledge and uses the verified
server status where available. Knowledge remains available for admitted
tickets during WHMCS lookup failure. Redacted logs and invoice reads are
unavailable in this pilot. The published Markdown and existing index are
read through Support Core. This launcher does not build embeddings.
[PteroAI capability audit](evals/pteroai-capability-audit.md)

The observer does not need the ticket bot's MongoDB. Its ticket context comes
from authenticated Discord events and the opening embed, and its admission
state lives in memory. WHMCS and Pterodactyl provide account and server data.
The offline observer test exercises the entire path with a mocked gateway,
HTTP providers and model. [Observer implementation](../scripts/lib/ticket-observer.ts)
[Offline test](../scripts/test/ticket-observer.test.ts)

## Review a draft

機器人建立私人審閱討論串後，先送出「正在初始化討論串...」，再把同一則訊息
編輯成 `<@&1211252450066169948>` 並保留在討論串內。這個順序用於避免發送提及通知。請在
`TICKET_STAFF_ROLE_IDS` 設定這個身分組。每次發佈前，觀察器會向 Discord
查詢討論串的實際成員。至少一位經驗證的客服人員已加入且可以檢視上層頻道時，
才會發佈草稿。`shadow_draft` 的 `openThread.roleMention` 記錄編輯結果，
`openThread.reviewers` 會在取得身分組名單時記錄未加入的成員 ID。
若沒有符合條件的客服人員，`publish.reviewers` 會記錄失敗及客服單頻道 ID，
並保留討論串。

In the ticket's private review thread, staff use `!draft <id> accept`,
`!draft <id> edit <replacement>`, or `!draft <id> reject`. The commands record
a score. When admission is revoked, the observer invalidates pending drafts
and attempts to remove their messages. Staff can remove stale
threads left in Discord after a process exits.

`.ticket-shadow/verdicts.jsonl` records the timestamp, ticket channel ID,
verdict, and staff ID. It excludes draft and replacement text. Report
accepted as-is, accepted with edits and rejected counts. The acceptance rate
is the sum of both accepted counts divided by the number of logged verdicts.

Run `pnpm eval:mock` for offline verification. The observer suite covers
channel creation, opener authentication, Core ownership checks, KB retrieval,
GET-only Panel calls, private thread delivery, expiry, and verdict logging.
The live Discord event shape and effective permissions still need owner
verification.

## Deprecated loader

`pnpm start:ticket-support` and `scripts/run-ticket-support.ts` retain the
superseded loader that imports CoffeeBot's baseline and uses its token and
Mongoose model. Use the unified systemd service for the current pilot. Its
observer takes ticket context from Discord events and account data from
Support Core. [Deprecated loader](../scripts/run-ticket-support.ts)
