# Discord observer shadow pilot

超大 GPT (`1527630462590128128`) runs a standalone Discord observer in the main
guild (`1209854332741222490`). It drafts only in a private, non-invitable review
thread inside each admitted ticket. Staff send approved replies themselves.
The production ticket bot continues to operate alongside the observer. The
observer uses its own Discord session for the same bot user as the management
service in the admin guild.

## Before the first live run

1. Invite 超大 GPT into the main guild with the Discord OAuth2 `bot` scope.
2. Enable **Message Content Intent** and **Server Members Intent** for the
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

   Grant **View Channel** and **Read Message History** for the opening embed
   and customer messages. Grant **Create Private Threads**, **Send Messages
   in Threads**, and **Manage Threads** for review-thread creation, staff
   invitations, draft delivery and cleanup of a thread whose audience cannot
   be verified. Keep **Send Messages** denied on the parent. A category grant
   may be ineffective when the ticket bot creates a channel with its own
   overwrites. The observer needs access when the channel is created to
   receive the opening events for auto-admission.
4. Verify staff role `1211252450066169948` and its reviewers' **View Channel**,
   **Read Message History**, and **Send Messages in Threads** permissions on
   those tickets. Reserve **Administrator** and effective **Manage Threads**
   for trusted staff and the observer. Guild ownership and these permissions
   can bypass private thread membership. Give reviewers parent access through
   the staff role so losing it also removes access to earlier drafts.

## Launch

The observer uses the existing mode-600 `.env.ticket-support` and reads its
Discord token at runtime from the mode-600 file
`~/.config/support-ai-agent/discord-bot-token`.

| Existing setting | Observer use |
| --- | --- |
| `TEST_TICKET_GUILD_ID` | Main guild ID `1209854332741222490`. |
| `SHADOW_AUTO_ADMIT` | Defaults to `true` and watches new text channels. Use `false` for an explicit list only. |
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

With Discord setup complete, run from the repository root. The wrapper
injects `SUB2API_API_KEY` for the process. On this VM, the workspace bin
directory supplies `pnpm` and `corepack`.

```bash
export PATH="$HOME/workspace/bin:$PATH"
~/workspace/run-with-sub2api-key.sh pnpm start:ticket-observer
```

On the management VM, use the existing Discord REST preload if that network
requires it. [Management activation notes](evals/teachable-loop-activation-2026-12-01.md)

```bash
NODE_OPTIONS="--import=$HOME/.config/support-ai-agent/discord-management-proxy.mjs" \
  ~/workspace/run-with-sub2api-key.sh pnpm start:ticket-observer
```

Stop the observer process to stop drafting. With auto-admission off and an
empty allowlist, the launcher exits without opening a Discord session.

## Ticket and account reads

On channel creation the observer waits up to 30 seconds for a CoffeeBot
(`1265674106771083407`) opening embed and a single customer mention. Only
messages from that customer can trigger a draft. The observer checks the
customer's direct channel permissions and the parent category again before
starting a turn and publishing the draft. A staff reply in the parent retires
the draft session. A channel closure, deletion, category move, removed opener
or Discord disconnect revokes current admission. Restart clears draft IDs.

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

In the ticket's private review thread, staff use `!draft <id> accept`,
`!draft <id> edit <replacement>`, or `!draft <id> reject`. The commands record
a score. Pending drafts are invalidated on staff takeover or closure, and
the observer attempts to remove their messages. Staff can remove stale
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
superseded loader that imports the ticket bot's baseline and shares its
token and Mongoose model. Start the observer with `pnpm start:ticket-observer`
for the current pilot. The observer requires no baseline checkout, ticket
bot token, ticket bot database, or test guild. [Deprecated loader](../scripts/run-ticket-support.ts)
