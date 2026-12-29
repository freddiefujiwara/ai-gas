# ai-gas

The owner's single AI gateway: one Apps Script Web App with two
windows, merged from the former muse-gas and groq-gas.

- **Muse window** — an HTTP bridge to Muse over email. Callers
  POST a request; this project sends it as an email from the owner's
  account to Muse's own mailbox (the address is managed in the
  `MUSE_EMAIL` script property, never in code), collects
  Muse's email reply, and serves it back over HTTP. Conversations
  can continue in the same mail thread.
- **Groq window** — a prompt proxy answering with the owner's Groq
  API key, keeping the exact interface the former groq-gas served to
  its callers (xuexi-gas, time-table-gas).

See `DESIGN.md` for the design and the decisions behind it.

## Duet chat setup

Duet is a fourth /ai chat recipient (not available for translation). The
authenticated primary chat list advertises `capabilities.duet: true`
only when the existing Slack token and both Duet properties are configured.
Set these script properties only after the destination and sender have been
verified independently:

- `SLACK_DUET_CHANNEL_ID`: ID of the private `#duet` channel, distinct from
  the existing Muse and Instinct destinations. The token needs permission
  to look up the private channel, post, and read its threads. Sending and
  collecting verify the channel ID, name and privacy through Slack.
- `SLACK_DUET_REPLY_USER_ID`: Slack user identity that authors replies in
  that channel. Every reply must begin with `【Duet】` and contain text; the
  prefix is reserved and rejected in outgoing chat requests even if the
  reply author uses the same Slack identity. Replies are only accepted
  from the configured sender in the stored thread. Duet is excluded from
  the legacy Muse RSS feed.

- `DUET_NOTIFY_URL` (optional): HTTPS URL fetched (best effort) after a
  Duet ask/answer is posted to Slack, to wake the Duet checker. The
  request text is never included. `DUET_NOTIFY_TOKEN` (optional) is sent
  as the `X-Api-Token` header when set.

Start via `action: "ask", engine: "duet", kind: "chat"`; for follow-ups
use the stored ID with `action: "answer", engine: "duet"`. With missing
configuration or an unexpected destination, the API never routes to
another engine or channel. Do not print or commit property values.

## Muse window API

Every call needs the `API_TOKEN` script property, or a web session
token issued by `exchange_session` or `shareLogin` (see below). While the property is
unset, every call is refused.

| Call | Body / params | Returns |
| --- | --- | --- |
| POST | `{token, action:"ask", prompt}` | `{ok, id, status:"pending"}` |
| POST | `{token, action:"ask", prompt, engine:"groq"}` | `{ok, id, status:"replied", engine:"groq"}` — answered by Groq on the spot, no mail |
| POST | `{token, action:"ask", prompt, engine:"instinct"}` | `{ok, id, status:"pending", engine:"instinct"}` — posted to the instinct agent's Slack DM; thread replies are collected like mail replies (chat only) |
| POST | `{token, action:"ask", prompt, engine:"muse-slack"}` | `{ok, id, status:"pending", engine:"muse-slack"}` — posted to the owner's private Slack channel for Muse requests; Muse's thread replies there (marked `【Muse】`) are collected the same way. The mail route stays as the fallback |
| POST | `{token, action:"upload", name, mimeType, data}` | `{ok, attachment:{fileId, name, url, contentType}}` — saves a base64 image (png/jpeg/webp/gif, max 10 MB) or video (mp4/quicktime/webm, max 100 MB) into `API/ai` shared as ANYONE_WITH_LINK/VIEW; `url` is the lh3 link for images and the Drive player page for videos. One POST can carry only ~50 MB of base64, so videos over ~35 MB must use `upload_chunk` instead |
| POST | `{token, action:"upload_chunk", uploadId, index, total, name, contentType, dataBase64}` | Slices of a chunked video upload (mp4/quicktime/webm, max 100 MB in total, max 8 MiB per slice before base64). Each slice lands in `API/ai-chunks/<uploadId>/`; the last slice (`index = total-1`) relays them through a Drive resumable upload into the finished file in `API/ai` (one slice in memory at a time; a transient PUT failure is recovered via the resumable status probe and one resend) and answers like `upload`, intermediate slices answer `{ok, received, total}`. The chunk folder is trashed after assembly and on failure; abandoned uploads are swept by the orphan cleanup after 6 hours. A retried final slice returns the finished attachment again |
| POST | `{token, action:"answer", id, text}` | `{ok, id, status, round}` (Groq conversations resend their stored history) |

`ask` and `answer` also accept `attachments:[{fileId}]` (max 4 in total,
at most 1 video, each an unreferenced upload from `action:"upload"` in
`API/ai`). The text sent to the engine then carries a `添付画像 (N枚):`
block with the lh3 links and a `添付動画 (N本):` block with the Drive
links (the links count toward the prompt length cap; Groq refuses
attachments).
| POST | `{token, action:"rename", id, title}` | `{ok, id, title}` (max 100 chars; empty clears the name) |
| POST | `{token, action:"mark_read", id}` | `{ok, id, read_at}` (the owner opened the conversation; Instinct replies stop showing in the RSS feed. Not activity) |
| POST | `{token, action:"delete", id}` | `{ok, id}` (removes the sheet rows and trashes the conversation's attachment files; the mail thread itself is not deleted) |
| POST | `{token, action:"delete_all", kind}` | `{ok, kind, deleted}` (removes every conversation of the kind — `chat` when omitted — for the calling app, beyond the 20-row list cap, with its messages and attachment files; `app` scopes like `list`) |
| GET | `?token=...&action=result&id=...` | request status, `engine`, `title` + full message history; each message carries `attachments` (imported reply images as `{name, url, fileId}`, empty when none) |
| GET | `?token=...&action=list` | recent requests with `engine`, `title` and a `preview` (first outgoing line, max 50 chars; no full message bodies) |
| POST | `{action:"exchange_session", idToken}` | `{ok, sessionToken, expiresAt}` — Google ID token exchange for the web front end; the token is verified locally as an RS256 JWT (see Setup); only `ALLOWED_EMAIL` accounts pass |
| POST | `{action:"issueShareLink", sessionToken}` | `{ok, shareToken, expiresAt}` — issues the magic-link token for the front end's `#share=<token>` URL; a live web session is required, the link lasts 30 days, and reissuing invalidates the previous link |
| POST | `{action:"shareLogin", shareToken}` | `{ok, sessionToken, expiresAt}` — magic-link sign-in; only the currently issued, unexpired share token passes |
| GET | `?action=search&token=<API_TOKEN>&q=<text>[&app=][&kind=]` | `{ok, requests}`: conversations whose message text contains q (case-insensitive substring, max 100 chars), newest first, list shape plus `matches` and `snippet` |
| GET/POST | `?action=urlfetch_stats&token=<URLFETCH_STATS_TOKEN>` | UrlFetch daily consumption counts (`{ok, counts}`); the dedicated stats-only token (script property, fails closed while unset) or owner session / ID token; the API token does not open it, and the stats token opens nothing else |
| GET | `?action=rss&token=<RSS_TOKEN>` | RSS 2.0 feed of replies (newest first, max 20). Muse replies always; Instinct replies only while unread; Groq excluded |

The RSS feed uses its own `RSS_TOKEN` script property (generated by
`setup()`); the API token does not open it. Each item links to its
conversation's own thread URL (`https://freddiefujiwara.com/ai/<id>`)
and is titled with the conversation's display name.

Requests and messages are kept in this project's own spreadsheet
(sheets `requests` / `messages` / `sessions`) for 30 days. Reply
collection runs on a 1-minute time trigger that exists only while a
request is pending. Image attachments on Muse's replies are
imported into the Drive folder `API/ai` and served as lh3 URLs.
Deleting a conversation and the 30-day purge trash its files. An
orphan sweep (`cleanupOrphanAttachments`, installed by `setup()`
and the daily purge; also runnable by hand from the editor) runs
every 6 hours over `API/ai` and trashes image files that no
message row references once they are 6 hours old, so orphans are
gone well within 24 hours while a just-created file whose row is
not recorded yet is never swept. Counts are logged. Production
and staging share the folder: set `PEER_EXEC_URL` /
`PEER_API_TOKEN` to the other deployment so its references are
checked too (a failed peer check aborts the sweep).

## Groq window API

Authenticates with the `GROQ_TOKEN` script property — a different
token from `API_TOKEN`, so neither window's callers gain the other.
Fails closed while unset. Answers are cached for 6 hours.

| Call | Body / params | Returns |
| --- | --- | --- |
| GET | `?p=<prompt>&token=<GROQ_TOKEN>` (`&cache=no` skips the cache) | `{prompt, answer, cached}` |
| POST | `{p \| prompt, token}` JSON body, token also accepted as a query parameter | `{prompt, answer, cached}` |
| POST | raw text body, `?token=<GROQ_TOKEN>` | `{prompt, answer, cached}` |

The model is the `GROQ_MODEL` script property (default
`openai/gpt-oss-120b`); the key is `GROQ_API_KEY`. Prompts are capped
at 20,000 characters.

## Setup

Run `setup()` once from the editor: it generates `API_TOKEN` and
`RSS_TOKEN` and creates the spreadsheet (unless `SPREADSHEET_ID` is
already set). Set the remaining properties by hand: `ALLOWED_EMAIL`,
`GOOGLE_CLIENT_ID`, `GROQ_TOKEN`, `GROQ_API_KEY`, `MUSE_EMAIL`,
`SLACK_USER_TOKEN` and `SLACK_INSTINCT_CHANNEL_ID` (the instinct
engine's Slack user token and DM channel id; the Slack app behind
the token needs MCP server access enabled, as instinct ignores
chat.postMessage posts, and the user token needs the `files:read`
scope or reply images cannot be downloaded from Slack), and
`SLACK_MUSE_CHANNEL_ID` (the muse-slack engine's private request
channel id; reading its thread replies needs the `groups:history`
user scope on the same token)
(Muse's mailbox address, required), and optionally `GROQ_MODEL`.
The ID token is verified locally as an RS256 JWT against Google's published signing keys: the `GOOGLE_JWKS_JSON` script property first, then an embedded public-key snapshot. UrlFetch is spent only when a token arrives with an unknown `kid` (key rotation), to fetch `https://www.googleapis.com/oauth2/v3/certs` once and cache it in `GOOGLE_JWKS_JSON`; if that fetch fails, verification fails closed. There is no tokeninfo call, so sign-in keeps working while the UrlFetch quota is exhausted.
Magic-link sign-in needs no manual property setup:
`issueShareLink` stores the issued token's hash and expiry in
`SHARE_TOKEN_HASH` / `SHARE_TOKEN_EXPIRES`.

### Web authentication diagnostics

Look for `auth_failure` in the Apps Script execution logs. The fixed
`google_*`, `share_*`, and `session_*` codes distinguish sign-in and
session failures without recording credentials, links, identities,
request data, or exception details. Expiry is reported only for a
matching link or session with a known, elapsed expiry; an unverified
link may have been replaced, but the reason cannot be determined from
that request. These logs do not change client responses.

## Development

- `npm test` — vitest with coverage
- `npm run build` — bundle `src/` into `dist/` for clasp
- `src/Code.js` owns Apps Script services and entry points.
  `src/conversationReadModel.js` builds list, search, detail, and RSS
  responses from stored rows. The build inlines that module before the
  entry file so clasp still deploys one classic `Code.gs` script.
- CI deploys branch pushes to the staging project and `main` to
  production (secrets: `CLASPRC_JSON`, `DEPLOYMENT_ID`,
  `STAGING_SCRIPT_ID`, `STAGING_DEPLOYMENT_ID`).

## Gmail bridge

ai-gas never touches Gmail itself. All mail work (sending asks and
follow-ups, collecting replies, the explore report) goes through
gmail-gas's internal bridge API: set the gmail-gas web app URL in
`GMAIL_GAS_URL` and a matching `GMAIL_GAS_API_TOKEN` in Script
Properties, and keep `BRIDGE_MODE=live` on the gmail-gas side.
Without that configuration the mail actions fail closed. Do not put
secrets in source, URLs, or logs.

## /ai group chat (disabled until configured)

Group chat is separate from the individual routes and does not change legacy
chat, translation, or RSS. It is available only to signed-in `/ai` web
sessions (including sessions exchanged through an existing magic link),
not to the generic API token. The standard chat list advertises
`capabilities.groupChat` after confirming the dedicated channel and all three
configured routes. Every group action revalidates the dedicated channel.
Unconfigured, archived, shared, or mismatched destinations are rejected.

Required script properties: the existing Muse, Instinct, and Duet Slack
settings (including Duet's notify URL) plus `SLACK_GROUP_CHANNEL_ID`,
`SLACK_GROUP_CHANNEL_NAME` (the exact name, without `#`) and
`SLACK_GROUP_WORKSPACE_DOMAIN` (for example `example.slack.com`). Use a
distinct owner-accessible **private, unshared** group channel. It must not
be reused as any individual route. Creating the channel, editing script
properties, and verifying real Slack permissions are deployment-owner steps;
merging code does not itself configure or enable any of them.

The backing conversation is one Slack thread per group. Only an authenticated
composer send can fan out: no mention records only, a supported mention
dispatches to that user, and `@all` sends once to each of Muse, Instinct,
and Duet. Each message/recipient has a separate existing-route parent.
The route gets the original request, group thread link and exact Slack IDs.
Slack history is reference material, not a second instruction stream.
Replies are tied to the verified source/thread, relayed once and marked
`receipt`, `reply` (completion unknown), or `final`. The legacy Duet watcher
should send a single final result rather than an acknowledgement-only reply.
Uncertain writes are matched by a durable correlation marker; an absent
match is **not** evidence to send the same external operation again.

Group uploads reuse the existing Drive upload and attachment IDs. Slack stores
the links, not additional file copies. Those existing uploads use link-access
sharing, and any existing client transforms or media limits still apply;
do not use that mode for files that should not be accessible to link holders.
No new sharing grants are added by this group backend, and private native
Slack reply attachments are not exported into Drive. The separate
`group_chat_records` journal retains referenced attachments across orphan
cleanup and stores routing, groups and attachment references, not message
text. Group deletion and retirement of retained group files are not in v1;
only independently expired/unreferenced uploads are handled by existing cleanup.

Actions: `group_list` and `group_read` (GET or POST), `group_create` and
`group_send` (POST). Creation takes `title, clientGroupId`; delivery takes
`groupId, clientMessageId, text, attachments: [{fileId}]`. The same
authenticated client ID must be preserved across uncertain attempts.
Reads page oldest-first with `nextCursor` and only cursorless reads poll
for replies. On reads, up to three recent recipient threads are checked
per pass with a short cache throttle/rotation. v1 collects for up to 48 hours,
and keeps a final result's thread eligible for a further 15 minutes.
No live Slack, Drive visibility, media comprehension, or deployment
verification is implied by the mocked test suite.

Group failures can produce an Apps Script log line
`ai_group_diagnostic <action> <stage> <outcome>`, also available as structured
fields where Cloud Logging is enabled:
`lock_busy` is script lock contention, `upstream_rate_limited` is a Slack
rate-limit status/code, and `submission_unconfirmed` means a saved write
intent has no confirmed Slack acknowledgement. The last outcome is not
evidence that Slack did or did not receive the operation; it never authorizes
an automatic retry. A recovered acknowledgement is not logged as
unconfirmed. Logs are deduplicated within each request and contain no
message bodies, provider responses, credentials, or identifiers.
If the production web app's execution logs are not visible, Cloud project
and log access must be configured separately; this change grants no access.

## ze group store (task 05, flag off by default)

The GAS side of the ze canonical group store lives in `src/zeGroup.js`
with the contract in [ZE_GROUP.md](ZE_GROUP.md): HMAC-signed
watch/final/messages/delivery callbacks with metadata-only replies, a
signed ze→GAS metadata callback, short-lived per-room browser viewer
tokens for reading from ze, and Drive backup/restore of the ze ledger.
It is inert until `ZE_GROUP_ENABLED=true` and `ZE_GROUP_ROOMS` names a
room; switching the flag off is the rollback to the Slack-only path
above. The UrlFetch warning evaluator also rejects nonexistent dates
(such as `2026-12-32`) by falling back to the Pacific date, so a bad
snapshot date can no longer claim and lose a threshold warning.
