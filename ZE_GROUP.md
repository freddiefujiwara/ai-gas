# ze group store: GAS connection contract (task 05)

Status: implemented behind a flag that defaults to **off**. Merging or
deploying this code changes nothing until the owner sets the script
properties below and turns the flag on for named rooms. Production
cut-over, secret placement and the nginx route are separate approved
steps (dotfiles `prototype/ze-group/RUNBOOK.md`, task 04).

The ze service is the canonical store for group bodies (append-only
JSONL, `seq` assigned by ze). GAS keeps routing state only and learns
metadata back. Slack remains the transport to the agents; nothing in
the old path is removed.

## Flag and rollback

| script property | meaning |
|---|---|
| `ZE_GROUP_ENABLED` | exactly `true` enables the integration |
| `ZE_GROUP_BASE_URL` | https base GAS calls (no trailing slash) |
| `ZE_GROUP_BROWSER_URL` | optional https base handed to `/ai` (defaults to the base) |
| `ZE_GROUP_HMAC_SECRET` | shared secret, 32+ chars; set manually here and in the ze secrets file, never in code, URLs or logs |
| `ZE_GROUP_ROOMS` | comma-separated room ids (32 hex), or `*`; empty enables no room |

Incomplete configuration is treated as off. **Rollback is switching
`ZE_GROUP_ENABLED` off (or removing a room):** GAS stops calling ze,
`/ai` reads through GAS again, and ze needs no change. The ze-side
kill switch (`enabled:false`, watch/final answer 503) is the second
layer; GAS records those calls as pending and keeps the Slack path
working.

## GAS -> ze (HMAC, metadata replies)

Every call carries `x-ze-timestamp` (unix seconds, ±300 s),
`x-ze-nonce` (16–64 chars, single use) and
`x-ze-signature = hex HMAC-SHA256(secret, "METHOD\nPATH?QUERY\ntimestamp\nnonce\nsha256hex(body)")`.
A reply carrying a body/text/messages field is rejected, except the
backup read below. Calls spend UrlFetch, so they are event-driven or
scan-bounded — never per browser reload.

| call | when GAS sends it |
|---|---|
| `POST /rooms/:room/watch` | room created, first send, Slack-direct adoption, revival after final, scan retry of a pending watch |
| `POST /rooms/:room/final` | all deliveries final/failed, group deleted, scan retry of a pending final |
| `POST /rooms/:room/messages` | user message posted to the group thread; agent reply relayed into it (author and delivery known only to GAS) |
| `POST /rooms/:room/delivery` | delivery state changes (aggregate over recipients for the user row; per-reply state for agent rows) |
| `GET /rooms/:room/messages?after_seq&limit` | Drive backup only |

`client_message_id` is `gas:<room>:<clientMessageId>` for user rows
and `gas:<relay id>` for agent rows; markers are `msg:`/`reply:` plus
the same id. Upserts are idempotent, so a retry after a lost response
is safe. If ze collected the Slack message first, the stored row
keeps its `slack:<channel>:<ts>` client id (verified against the
staging service: a delivery addressed to the `gas:` id then 404s), so
the messages reply must include the stored `client_message_id` and
GAS addresses later delivery callbacks to that id. A ze failure never blocks or repeats the Slack write: the
routing record is marked `ze.state/watch/final = pending` and
watch/final are retried by the 15-minute scan. Message rows whose
POST failed are still collected by ze from Slack; only their
author/delivery metadata may be missing until a later state change.

Two ze-side behaviours this contract relies on (task 04):

- Re-`watch` after `final` revives collection for new activity in the
  same room (a room is a long-lived conversation, not one exchange).
- A GAS-posted agent row (`author: muse|instinct|duet`) and the same
  Slack message collected later (`author: user`, because relays post
  under the owner's account) must merge by `slack_ts` without a 409
  discarding the GAS author/delivery — e.g. parse the `【Muse】`
  prefix/marker on collection, or let the GAS row win on author.

## ze -> GAS (metadata callback)

Apps Script cannot read request headers, so the signature travels in
the JSON envelope:

```json
{"action":"ze_group_callback","timestamp":0,"nonce":"…","signature":"…",
 "event_json":"{\"type\":\"head\",\"room_id\":\"…\",\"head_seq\":7}"}
```

`signature = hex HMAC-SHA256(secret, "POST\nze_group_callback\ntimestamp\nnonce\nsha256hex(event_json)")`.
Types are `head`, `delivery`, `final`; the event is metadata only (a
body/text field rejects it), the timestamp window is ±300 s and each
nonce is accepted once (CacheService, 10 min; no cache, no callback).
GAS records `headSeq`/`final` on the room record and replies
`{ok, room_id, head_seq}`. It never fabricates agent delivery state
and never reads Slack in response.

## Browser read (`/ai` -> ze)

`group_ze_config` (owner session, no Slack call, no lock) returns
`{ze:{enabled, baseUrl, roomId, token, expiresAt}, group}` or
`{ze:{enabled:false}}`. The token is short-lived (10 min), per room,
read-only, and kept in browser memory only — never in a URL or
storage:

```
token = base64url(JSON {v:1, room, exp}) + "." +
        hex HMAC-SHA256(secret, "viewer\n" + room + "\n" + exp)
```

ze verifies it with the same secret (constant-time compare, `exp`,
room must match the path) for `GET /rooms/:room/messages` and
`GET /rooms/:room/events`. This replaces per-room viewer-token
registration: no token list to maintain when rooms are created.
The browser pages `after_seq` and follows SSE head notices over a
`fetch` stream with an `Authorization: Bearer` header (EventSource
cannot set headers). CORS must allow the `/ai` origin exactly, with
preflight for `Authorization`. Any failure — flag off, token expired
and refresh failed, ze unreachable — falls back to the GAS
`group_read` path, so a reload costs zero GAS Slack calls only while
ze is healthy, and never breaks the room when it is not.

## Drive backup / restore

`group_ze_backup` (owner session, flag-gated) pages the room's ze
ledger (`limit=200`, at most 100 pages) and writes one snapshot to
Drive `API/ze-group-backups/<room>/<stamp>.json`, never shared:

```json
{"v":1,"room_id":"…","channel_id":"…","thread_ts":"…","created_at":"…",
 "head_seq":N,"count":N,"sha256":"<sha256 of the messages JSON>",
 "messages":[ …ledger rows in seq order… ]}
```

Bodies pass through GAS into the owner's Drive file only; routing
records stay body-free. Retention keeps the newest 7 per room and
trashes (never deletes) older ones. A daily trigger
(`backupZeGroups`, 04:00) is created only while the flag is on and
backs up every enabled room; one room's failure does not stop the
others and the log carries counts only.

`group_ze_restore` is manual only. It loads the newest snapshot (or
`backupId`), verifies `sha256`, room and seq order **before** the
first write — a corrupt snapshot posts nothing — then upserts rows
oldest-first and reports `{count, applied, duplicates, conflicts}`.
Restoring into a live room is safe because upserts are idempotent
and delivery is monotonic; conflicts are reported by `seq`, never
silently overwritten.

## Cut-over order (each step separately approved)

1. Merge the 04/05/06 PRs; CI green. Flag stays off.
2. Place the HMAC secret in GAS Script Properties and the ze secrets
   file (secret change); start `ze-group@production`; check `/healthz`.
3. Backfill active rooms with the 06 migration dry-run, then apply.
4. Add the nginx `/ze-group/` route (SSE: `proxy_buffering off`).
5. Set `ZE_GROUP_*` for **one** room, flag on; verify watch, browser
   read, delivery, final, backup and restore on that room.
6. Watch head_seq/conflicts/failures for 48 h before widening
   `ZE_GROUP_ROOMS` or retiring any GAS scanning.
