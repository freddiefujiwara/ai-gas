import { createGroupChat } from './groupChat.js';
import {
  createZeGroupClient, verifyZeCallback, zeAggregateDelivery, zeBackupSnapshot,
  zeGroupConfig, zeRoomEnabled, zeVerifyBackup, zeViewerToken,
} from './zeGroup.js';
import {
  DEFAULT_APP,
  DEFAULT_KIND,
  DUET_ENGINE,
  LIST_LIMIT,
  MUSE_SLACK_ENGINE,
  TRANSLATE_MARKER,
  appOf,
  buildRssXml,
  engineOf,
  kindOf,
  normalizeConversationSearch,
  normalizeKind,
  previewOf,
  projectConversationDetail,
  projectConversationList,
  projectConversationRss,
  projectGroupRss,
  projectConversationSearch,
  rfc822,
  targetConversationApp,
  xmlEscape,
} from './conversationReadModel.js';

/**
 * ai-gas
 *
 * The owner's single AI gateway, merging the former muse-gas (email
 * bridge to Muse) and groq-gas (Groq prompt proxy) into one project.
 *
 * Muse side: an HTTP bridge to Muse over email. Callers (the
 * owner's home server scripts and other GAS projects) POST a request;
 * this project sends it as an email from the owner's account to
 * Muse's own mailbox (the address is managed in the MUSE_EMAIL
 * script property, never in code), collects Muse's email reply,
 * and serves it back over HTTP. Conversations can continue in the
 * same mail thread.
 *
 * Groq side: the legacy groq-gas interface is kept for its
 * callers (xuexi-gas, time-table-gas): GET ?p=<prompt>&token=... or
 * POST {"p": "...", "token": "..."} (or a raw text body) answers with
 * {"prompt": ..., "answer": ..., "cached": ...}. An optional "model"
 * field (POST body, or &model= on GET) picks the Groq model under
 * the same allowlist as ask/answer; anything else falls back to the
 * GROQ_MODEL property / the default. It authenticates
 * with the GROQ_TOKEN script property (the value the former groq-gas
 * kept in its API_TOKEN), fails closed while unset, and caches
 * answers for 6 hours. The web front end can also hold Groq
 * conversations through the ask/answer API with engine "groq": those
 * are answered synchronously and stored in the same sheets, with the
 * conversation history resent on every turn.
 *
 * API. Script callers (ze, other GAS) authenticate with the
 * API_TOKEN script property; while the property is unset, every
 * such call is refused. The web front end (/ai) instead signs in
 * with Google and exchanges the ID token for a session (below);
 * ask/answer/result/list then accept "sessionToken" in place of
 * "token". Sessions last 30 days and are stored hashed.
 *
 *   POST {token, action:"ask", prompt}
 *     -> {"ok":true,"id":"<uuid>","status":"pending"}
 *   POST {token, action:"ask", prompt, engine:"instinct"}
 *     -> {"ok":true,"id":"<uuid>","status":"pending","engine":"instinct"}
 *     Posted to the instinct agent's Slack DM; its thread replies
 *     are collected like Muse's mail replies. The optional "kind"
 *     field works as for groq below, so the translate panel can
 *     use instinct too.
 *   POST {token, action:"ask", prompt, engine:"muse-slack"}
 *     -> {"ok":true,"id":"<uuid>","status":"pending","engine":"muse-slack"}
 *     Posted to the owner's private Slack channel for Muse
 *     requests; Muse's thread replies there (they start with
 *     the marker in MUSE_SLACK_REPLY_PREFIX) are collected the
 *     same way. The mail bridge above stays as the fallback
 *     Muse route. "kind" works as for instinct.
 *   POST {token, action:"ask", prompt, engine:"groq"}
 *     -> {"ok":true,"id":"<uuid>","status":"replied","engine":"groq"}
 *     Answered by Groq on the spot; no mail is sent. An optional
 *     "model" field picks the Groq model (allowlist only; anything
 *     else falls back to the GROQ_MODEL property / the default).
 *     An optional "kind" field ("translate"; anything else reads
 *     as "chat") marks what the conversation is for: translate
 *     conversations are kept out of the default list (below) and
 *     listed with kind=translate instead. The register action
 *     accepts the same field for the conversations it stores.
 *   POST {token, action:"answer", id, text}
 *     -> {"ok":true,"id":"<uuid>","status":"pending","round":2}
 *   POST {token, action:"rename", id, title}
 *     -> {"ok":true,"id":"<uuid>","title":"..."} (empty title clears the name)
 *   POST {token, action:"delete", id}
 *     -> {"ok":true,"id":"<uuid>"} (sheet rows only; the mail thread stays)
 *   GET  ?token=...&action=result&id=<uuid>
 *     -> {"ok":true,"id":"...","status":"replied","round":1,
 *         "messages":[{"round":1,"direction":"out","text":"...","at":"...",
 *                       "attachments":[]},
 *                     {"round":1,"direction":"in","text":"...","at":"...",
 *                       "attachments":[{"name":"...","url":"...","fileId":"..."}]}]}
 *   GET  ?token=...&action=list
 *     -> {"ok":true,"requests":[{id,status,round,created_at,last_activity_at}]}
 *     Lists chats only; &kind=translate lists translate
 *     conversations instead. Conversations stored before the
 *     kind column existed are classified by the marker at the
 *     start of their first outgoing message.
 *   POST {action:"exchange_session", idToken}
 *     -> {"ok":true,"sessionToken":"...","expiresAt":"..."}
 *     The ID token is verified locally as an RS256 JWT against
 *     Google's published keys (GOOGLE_JWKS_JSON script property,
 *     then an embedded snapshot; UrlFetch is spent only on an
 *     unknown kid, to fetch and cache the rotated JWKS); only
 *     ALLOWED_EMAIL accounts (email_verified, and aud equal to
 *     the GOOGLE_CLIENT_ID script property) receive a session.
 *   POST {action:"issueShareLink", sessionToken}
 *     -> {"ok":true,"shareToken":"...","expiresAt":"..."}
 *     Issues the magic-link token for the front end's
 *     #share=<token> URL. A live web session is required. Only
 *     the token's hash and its expiry (30 days) are stored, in
 *     script properties; issuing again overwrites them, which
 *     invalidates the previous link.
 *   POST {action:"shareLogin", shareToken}
 *     -> {"ok":true,"sessionToken":"...","expiresAt":"..."}
 *     A magic-link sign-in for devices that cannot use Google
 *     sign-in: the token must match the hash stored by
 *     issueShareLink and still be inside its expiry. Fails
 *     closed while no link has been issued.
 *   GET  ?action=rss&token=<RSS_TOKEN>
 *     -> RSS 2.0 feed of Muse's replies (newest first), for the
 *     owner's feed reader so a reply is noticed quickly. Guarded by
 *     the dedicated RSS_TOKEN property only; fails closed while it
 *     is unset. The API token and web sessions do NOT open it.
 *     Each item links to its conversation's own /ai/<id> URL and
 *     is titled with the conversation's display name (the rename
 *     title when set, else the first outgoing line), matching the
 *     front end.
 *
 * Status flow: pending -> replied (a reply was collected) or timeout
 * (no reply within TIMEOUT_MINUTES of the last outgoing message).
 * Collection keeps watching a timeout request for
 * TIMEOUT_COLLECT_HOURS after its last outgoing message, and a reply
 * found inside that window moves it back to replied.
 * "answer" moves a replied/timeout request back to pending.
 *
 * "answer" never uses a bare GmailThread.reply(): that addresses the
 * thread's latest sender, so a follow-up sent while the latest message
 * was the owner's own went to the owner's inbox instead of Muse
 * (two real cases). Instead it replies to Muse's latest message
 * when one exists, and otherwise sends a new mail explicitly
 * addressed to Muse. After an answer, every thread carrying the
 * tag is marked read and archived so the exchange stays out of the
 * inbox. Because an explicitly addressed send may start a sibling
 * thread, reply collection scans ALL threads carrying the subject
 * tag, not just the first search hit.
 *
 * Reply collection runs on a 1-minute time trigger that exists ONLY
 * while at least one request is still collectable (pending, or
 * timed out inside its collection window; adaptive polling): consumer
 * accounts share a 90 min/day trigger-runtime budget across all of the
 * owner's projects, so an always-on 1-minute poll would drain it.
 *
 * Image attachments on Muse's replies are imported while
 * collecting: each image (at most 4 per message, at most 10 MB
 * each; other types are ignored) is saved into the Drive folder
 * API/ai (the shared API folder, with an ai subfolder, created
 * when missing), shared with anyone who has the link, and served
 * to the front end as an
 * https://lh3.googleusercontent.com/d/<fileId> URL (the form the
 * front end can actually render). The attachments are recorded in
 * the messages sheet as a JSON array and returned by "result".
 * A failed import never blocks the reply body. Deleting a
 * conversation, and the 30-day purge, trash its Drive files too.
 * An orphan sweep (cleanupOrphanAttachments, also runnable by
 * hand from the editor) runs every few hours over the same
 * folder: image files no message row here references go to the
 * Drive trash (never a hard delete) once they are a few hours
 * old, so an orphan is gone well within 24 hours while a file
 * whose recording is still in flight is never swept. Production
 * and staging share the API/ai folder, so when PEER_EXEC_URL /
 * PEER_API_TOKEN name the other deployment, its referenced
 * file ids are checked too and a failed peer check aborts the
 * sweep without trashing anything. Referenced files are kept
 * regardless of age here; the 30-day purge above retires them.
 * This needs the Drive scope in appsscript.json; after the scope
 * was added the owner has to re-authorize the project once, or the
 * import fails (silently) while reply text keeps working.
 *
 * Outgoing mail carries the request id in its subject,
 * "[ai-gas:<id>] ...", so the owner's Gmail filter can archive the
 * whole exchange under one label without touching other mail, and so
 * replies can be matched back to requests.
 *
 * This project reads only its own spreadsheet (the GAS-to-GAS rule:
 * each GAS reads only the sheet it owns and talks to the others over
 * their /exec APIs).
 *
 * Script properties:
 *   API_TOKEN      shared secret (generated by setup())
 *   SPREADSHEET_ID the bridge's own spreadsheet (set by setup())
 *   MUSE_EMAIL     Muse's mailbox address (required; set manually,
 *                  never in code)
 *   ALLOWED_EMAIL  the Google account(s) allowed to sign in on the
 *                  web front end, comma-separated (set manually,
 *                  never in code)
 *   GOOGLE_CLIENT_ID OAuth client id the front end signs in with
 *                  (set manually; the same client as /reader)
 *   GOOGLE_JWKS_JSON cached Google signing keys (JWKS JSON;
 *                  written automatically on key rotation, may
 *                  be seeded by hand; never set manually else)
 *   SHARE_TOKEN_HASH hash of the issued magic-link token
 *                  (written by issueShareLink, never set manually)
 *   SHARE_TOKEN_EXPIRES ISO expiry of the issued magic-link token
 *                  (written by issueShareLink)
 *   RSS_TOKEN      dedicated token for the reply RSS feed
 *                  (generated by setup())
 *   GROQ_TOKEN     token for the Groq window (set manually; the
 *                  value the former groq-gas used as its API_TOKEN,
 *                  so existing callers only change their URL)
 *   GROQ_API_KEY   the owner's Groq API key (set manually)
 *   GROQ_MODEL     optional Groq model override
 *   SLACK_USER_TOKEN Slack user token (chat:write, im:history,
 *                  im:read, files:read) for the instinct engine;
 *                  set manually, never in code. files:read is
 *                  required to download reply images from
 *                  url_private; without it Slack refuses the
 *                  download and images silently never import
 *   SLACK_INSTINCT_CHANNEL_ID the instinct agent's Slack DM
 *                  channel id; set manually, never in code
 *   SLACK_MUSE_CHANNEL_ID the private Slack channel id Muse
 *                  requests are posted to (engine "muse-slack");
 *                  set manually, never in code. Reading its
 *                  thread replies needs the groups:history user
 *                  scope on SLACK_USER_TOKEN (private channel),
 *                  on top of the instinct scopes above
 *   PEER_EXEC_URL  optional /exec URL of the other deployment
 *                  (production <-> staging) sharing API/ai; the
 *                  orphan sweep asks it which attachment
 *                  files it still references
 *   PEER_API_TOKEN the other deployment's API_TOKEN, for the
 *                  peer check above; set manually, never in code
 *   ZE_GROUP_ENABLED  exactly "true" enables the ze group store
 *                  (task 05); anything else is the old Slack path
 *   ZE_GROUP_BASE_URL https base GAS calls on ze (no trailing /)
 *   ZE_GROUP_BROWSER_URL optional https base for /ai (default base)
 *   ZE_GROUP_HMAC_SECRET shared GAS<->ze secret, 32+ chars; set
 *                  manually here and in the ze secrets file
 *   ZE_GROUP_ROOMS comma-separated room ids, or "*"; empty = none
 *
 * Run setup() once from the editor: it creates the spreadsheet and the
 * sheets, generates API_TOKEN and logs what to copy where.
 */

const TIMEOUT_MINUTES = 10;
// A timed-out request keeps being collected for this long after its
// last outgoing message: real work can take far longer than
// TIMEOUT_MINUTES, and a reply that arrives inside this window
// still belongs to the conversation.
const TIMEOUT_COLLECT_HOURS = 24;
const RETENTION_DAYS = 30;
const MAX_PROMPT_LENGTH = 4000;
// Instinct (Slack) conversations accept longer text than the Muse mail
// bridge: the same ceiling as Groq. Muse stays at MAX_PROMPT_LENGTH.
const INSTINCT_MAX_PROMPT_LENGTH = 20000;
// The Slack engines: instinct (the agent's DM) and muse-slack
// (Muse over the owner's private request channel). Both post
// through Slack's official MCP server and collect thread replies.
const SLACK_ENGINES = ['instinct', MUSE_SLACK_ENGINE, DUET_ENGINE];
const DUET_REPLY_PREFIX = '【Duet】';
// Muse's replies in the request channel are posted under the
// owner's own Slack account, so the user id cannot tell them from
// the owner's own posts; this marker at the start of the reply
// text is what identifies them. It is stripped before storing.
const MUSE_SLACK_REPLY_PREFIX = '【Muse】';
const DAILY_ASK_LIMIT = 50;
const POLL_HANDLER = 'collectReplies';
const CLEANUP_HANDLER = 'cleanupOrphanAttachments';
// One sweep trashes at most this many orphans, so a huge backlog
// cannot run into the execution time limit; the rest wait for the
// next run (or a manual re-run).
const ORPHAN_CLEANUP_MAX_PER_RUN = 500;
// An unreferenced image is swept only once it is this old, so a
// file created moments ago whose message row is not recorded yet
// is never mistaken for an orphan. With the sweep running every
// ORPHAN_CLEANUP_INTERVAL_HOURS, an orphan is trashed at most
// grace + interval after creation: well within 24 hours.
const ORPHAN_GRACE_HOURS = 6;
const ORPHAN_CLEANUP_INTERVAL_HOURS = 6;
// instinct often posts a short acknowledgement before the real
// answer, so a replied instinct request keeps being collected after
// its last activity: every pass for INSTINCT_COLLECT_MINUTES, then —
// because a long-running answer can land much later — once every
// INSTINCT_WARM_COLLECT_EVERY_MINUTES until INSTINCT_COLLECT_HOURS,
// the horizon timed-out requests already had. The throttled tail
// keeps the 1-minute trigger's Slack calls bounded; result also
// collects on read.
const INSTINCT_COLLECT_MINUTES = 15;
const INSTINCT_COLLECT_HOURS = 24;
const INSTINCT_WARM_COLLECT_EVERY_MINUTES = 10;
// result の読み取り時収集は、直近これだけの間に収集済み (1分
// トリガーまたは前回の読み取り) なら省く。返信待ちの画面は数秒
// ごとに result を呼ぶため、そのたびにシート全走査と Slack API
// が走って遅さの原因になっていた。最終収集時刻は既存の
// 'instinct_collect:<id>' キャッシュをそのまま使う。
const ON_READ_COLLECT_MIN_INTERVAL_MS = 15000;
// セッション検証の「有効」の結果だけを短時間覚える秒数。
// API を呼ぶたびの sessions シート全走査を防ぐ。無効・期限切れは
// 覚えず、その都度シートで確かめる (fail closed)。
const SESSION_VALID_CACHE_TTL_SECONDS = 60;
const SLACK_API_BASE = 'https://slack.com/api/';
const SLACK_MCP_URL = 'https://mcp.slack.com/mcp';
const REQUESTS_SHEET = 'requests';
const MESSAGES_SHEET = 'messages';
const SESSIONS_SHEET = 'sessions';
const REQUESTS_HEADERS = ['id', 'created_at', 'status', 'round', 'last_activity_at', 'title', 'engine', 'app', 'kind', 'read_at'];
const MAX_TITLE_LENGTH = 100;
const MESSAGES_HEADERS = ['id', 'round', 'direction', 'text', 'at', 'msg_id', 'attachments'];
const API_FOLDER_NAME = 'API';
const ATTACHMENTS_FOLDER_NAME = 'ai';
const GROQ_MAX_PROMPT_LENGTH = 20000;
const GROQ_CACHE_TTL_SECONDS = 21600;
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
// Models a caller may name in a "model" field: the web front end's
// model select (ask/answer) and the legacy Groq window alike.
// Anything not listed here is ignored and
// the GROQ_MODEL property (or the default above) wins, so a stale or
// hand-crafted request can never point the key at an arbitrary model.
// The list mirrors Groq's developer-accessible chat models; the
// llama-3.x models are enterprise-only and are left out on purpose.
const GROQ_ALLOWED_MODELS = [
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
];
const MAX_ATTACHMENTS_PER_MESSAGE = 4;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_VIDEOS_PER_MESSAGE = 1;
// 100 MB per video. A single POST cannot carry that: the web app's
// inbound request limit is ~50 MB (measured: a 45 MB body reaches
// doPost, a 60 MB body is rejected by Google's front end before the
// script runs) and base64 inflates the bytes by 4/3, so the front
// end sends a video in MAX_VIDEO_CHUNK_BYTES slices (action
// "upload_chunk") and the server reassembles them. The single-shot
// "upload" action keeps accepting videos for older clients, bounded
// by the same MAX_VIDEO_BYTES (in practice the request limit caps
// those far lower).
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_CHUNKS = Math.ceil(MAX_VIDEO_BYTES / MAX_VIDEO_CHUNK_BYTES);
// Chunked uploads in flight live in API/<CHUNKS_FOLDER_NAME>/<uploadId>/
// as one file per chunk; the last chunk joins them into API/ai and
// the chunk folder is trashed. Abandoned uploads are swept by
// cleanupOrphanAttachments once they are ORPHAN_GRACE_HOURS old.
const CHUNKS_FOLDER_NAME = 'ai-chunks';
// Remembers a finished uploadId briefly so a retried final chunk
// (the client retries once when a response is lost) gets the same
// attachment back instead of an error after the folder is gone.
const CHUNK_DONE_CACHE_TTL_SECONDS = 6 * 60 * 60;
const SESSIONS_HEADERS = ['token_hash', 'issued_at', 'expires_at'];
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SHARE_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TIME_ZONE = 'Asia/Tokyo';

// ---------------------------------------------------------------- props

// --- UrlFetch consumption meter ---
// Counts UrlFetchApp.fetch / fetchAll calls per Pacific Time day
// (the Apps Script UrlFetch quota resets at midnight Pacific) in
// Script Properties under urlfetch_count_YYYY-MM-DD, keeping the
// most recent 14 days. Counts are batched in memory and flushed
// to Script Properties only occasionally (see flushUrlFetchCount_),
// so metering does not add a property write to every fetch.
// Metering never breaks the caller: every failure is swallowed,
// and metering itself uses no UrlFetch. It is best-effort and may
// still undercount when a flush cannot take the script lock (its
// counts are dropped), but the exit/interval minimum is 1
// (2026-12-27: with a minimum of 20, ai-gas showed no recorded
// counts at all on a day the account-wide UrlFetch quota was
// exhausted, because most executions fetch only a few times).
// Every execution that fetched at least once therefore pays one
// Script Properties get+set at exit; that property cost is the
// accepted price for a count that can actually be trusted when
// diagnosing quota exhaustion.
// Read the counts back with action=urlfetch_stats (owner
// authentication, or the dedicated URLFETCH_STATS_TOKEN below).
const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';
const URLFETCH_COUNT_KEEP_DAYS_ = 14;
const URLFETCH_FLUSH_THRESHOLD_ = 50;
// Entry-point exit and the 10-second interval flush write only
// when at least this many counts are pending (see the best-effort
// note above). The 50-pending flush and the flush before a stats
// read (low frequency) always write, whatever the pending count.
const URLFETCH_FLUSH_MIN_PENDING_ = 1;
const URLFETCH_FLUSH_INTERVAL_MS_ = 10000;
let urlFetchCleanupDate_ = '';
// Counts accumulate in memory first; Script Properties are written
// only on flush (see flushUrlFetchCount_), so a burst of fetches in
// one execution costs one get+set per day instead of one per fetch.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSince_ = 0;

function urlFetchPacificDate_(now) {
  const date = now || new Date();
  try {
    const formatted = Utilities.formatDate(date, 'America/Los_Angeles', 'yyyy-MM-dd');
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to Intl */ }
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch (err) { /* fall through to UTC */ }
  return date.toISOString().slice(0, 10);
}

// Writes the in-memory pending counts to Script Properties: one
// get+set per pending day (normally a single day), plus the 14-day
// cleanup at most once per execution. Called when the pending
// total reaches URLFETCH_FLUSH_THRESHOLD_, when a fetch arrives at
// least URLFETCH_FLUSH_INTERVAL_MS_ after the first pending count
// (with minPending = URLFETCH_FLUSH_MIN_PENDING_ = 1, so any
// pending count is written), before
// urlFetchStats_ reads (no minPending: a stats read is low
// frequency, so it always flushes), and from
// flushUrlFetchCountOnExit_ at the exit of the main entry points.
// The get+set runs under LockService.getScriptLock() so concurrent
// executions cannot read the same current value and overwrite each
// other's addition. tryLock waits only briefly: metering must not
// stall the caller, so a flush that cannot take the lock drops
// its pending counts rather than retrying or writing unlocked.
// Where LockService is unavailable (unit tests), the write goes
// ahead unlocked instead of breaking.
function flushUrlFetchCount_(minPending) {
  try {
    if (!urlFetchPendingTotal_) return;
    if (minPending && urlFetchPendingTotal_ < minPending) return;
    const pending = urlFetchPending_;
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
    let lock = null;
    let lockAcquired = false;
    if (typeof LockService !== 'undefined' && LockService
        && typeof LockService.getScriptLock === 'function') {
      try {
        lock = LockService.getScriptLock();
      } catch (err) {
        // Lock service present but failing: drop the counts
        // instead of writing unlocked and risking an overwrite.
        return;
      }
    }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let acquired = false;
        try { acquired = lock.tryLock(500); } catch (err) { acquired = false; }
        if (!acquired) return; // drop pending; never stall the caller
        lockAcquired = true;
      }
      // alreadyHeld: the caller already holds the script lock, so
      // this execution is exclusive already. Do not release a lock
      // this flush did not take (tryLock is a no-op then, and
      // releaseLock would drop the caller's lock early).
    }
    try {
      const props = PropertiesService.getScriptProperties();
      const dates = Object.keys(pending).sort();
      dates.forEach((date) => {
        const key = URLFETCH_COUNT_PREFIX_ + date;
        const current = parseInt(props.getProperty(key), 10);
        props.setProperty(key, String((Number.isFinite(current) ? current : 0) + pending[date]));
      });
      const today = dates[dates.length - 1];
      if (urlFetchCleanupDate_ !== today) {
        urlFetchCleanupDate_ = today;
        const cutoff = new Date(today + 'T00:00:00Z');
        cutoff.setUTCDate(cutoff.getUTCDate() - (URLFETCH_COUNT_KEEP_DAYS_ - 1));
        const cutoffKey = URLFETCH_COUNT_PREFIX_ + cutoff.toISOString().slice(0, 10);
        const all = props.getProperties ? props.getProperties() : {};
        Object.keys(all || {}).forEach((k) => {
          if (/^urlfetch_count_\d{4}-\d{2}-\d{2}$/.test(k) && k < cutoffKey) {
            try { props.deleteProperty(k); } catch (err) { /* ignore */ }
          }
        });
      }
    } finally {
      if (lockAcquired) {
        try { lock.releaseLock(); } catch (err) { /* ignore */ }
      }
    }
  } catch (err) { /* metering must never break the caller */ }
}

// Entry-point exit flush: write whenever at least
// URLFETCH_FLUSH_MIN_PENDING_ (= 1) count is pending, so even a
// single-fetch execution is recorded. Only a lock-busy flush can
// still drop counts (see flushUrlFetchCount_).
function flushUrlFetchCountOnExit_() {
  try {
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_) {
      flushUrlFetchCount_();
      return;
    }
    urlFetchPending_ = {};
    urlFetchPendingTotal_ = 0;
    urlFetchPendingSince_ = 0;
  } catch (err) { /* metering must never break the caller */ }
}

function recordUrlFetch_(count) {
  try {
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return;
    const now = Date.now();
    if (urlFetchPendingTotal_ > 0 && urlFetchPendingSince_
        && now - urlFetchPendingSince_ >= URLFETCH_FLUSH_INTERVAL_MS_) {
      // Interval flush of whatever is pending (minimum is 1).
      flushUrlFetchCount_(URLFETCH_FLUSH_MIN_PENDING_);
    }
    const today = urlFetchPacificDate_();
    if (!urlFetchPendingTotal_) urlFetchPendingSince_ = now;
    urlFetchPending_[today] = (urlFetchPending_[today] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_THRESHOLD_) {
      flushUrlFetchCount_();
    }
  } catch (err) { /* metering must never break the caller */ }
}

function meteredFetch_(url, params) {
  recordUrlFetch_(1);
  return params === undefined ? UrlFetchApp.fetch(url) : UrlFetchApp.fetch(url, params);
}

function meteredFetchAll_(requests) {
  recordUrlFetch_(Array.isArray(requests) ? requests.length : 0);
  return UrlFetchApp.fetchAll(requests);
}


// ---------------------------------------------------------------- warning
// Daily UrlFetch consumption warning (50/70/85% of the 20,000/day
// account-wide limit). The evaluator is deliberately fetch-free:
// a collector outside GAS (ze) reads each GAS's urlfetch_stats and
// posts the snapshot here, so monitoring itself consumes no
// UrlFetch. Missing/failed entries are never treated as zero: the
// total is then a lower bound and the missing names are reported.
// Metering is best-effort (a lock-busy flush drops counts), so the
// total may undercount even when every entry was collected; that
// is stated in every result instead of presenting an exact total.
const URLFETCH_DAILY_LIMIT_ = 20000;
const URLFETCH_WARNING_THRESHOLDS_ = [50, 70, 85];
const URLFETCH_WARNING_PREFIX_ = 'urlfetch_warning_';

function isRealDate_(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
  if (!match) return false;
  const parsed = new Date(Date.UTC(+match[1], +match[2] - 1, +match[3]));
  return parsed.getUTCFullYear() === +match[1]
    && parsed.getUTCMonth() === +match[2] - 1
    && parsed.getUTCDate() === +match[3];
}

function evaluateUrlFetchWarning_(input) {
  const source = input && typeof input === 'object' ? input : {};
  // A shape-valid but nonexistent date (2026-12-32) must not reach
  // the claim step: it used to throw after recording the warning as
  // claimed, losing that warning forever. Fall back to Pacific today.
  const date = isRealDate_(source.date)
    ? source.date
    : urlFetchPacificDate_(source.now ? new Date(source.now) : undefined);
  const entries = Array.isArray(source.entries) ? source.entries : [];
  const validByName = {};
  const seenNames = {};
  const duplicates = [];
  entries.forEach((entry) => {
    const name = entry && typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim() : '(unknown)';
    if (seenNames[name] && duplicates.indexOf(name) === -1) duplicates.push(name);
    seenNames[name] = true;
    const count = entry ? Number(entry.count) : NaN;
    const usable = entry && !entry.error && entry.count !== null
      && entry.count !== undefined && entry.count !== ''
      && Number.isFinite(count) && count >= 0;
    if (!usable) return;
    // A duplicated snapshot entry counts once, at its largest
    // observed value (counts only grow within a Pacific day).
    if (validByName[name] === undefined || count > validByName[name]) {
      validByName[name] = count;
    }
  });
  const names = Object.keys(seenNames).sort();
  const missing = names.filter((name) => validByName[name] === undefined);
  const counted = names
    .filter((name) => validByName[name] !== undefined)
    .map((name) => ({ name, count: validByName[name] }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
  const total = counted.reduce((sum, entry) => sum + entry.count, 0);
  const crossed = URLFETCH_WARNING_THRESHOLDS_
    .filter((pct) => total >= (URLFETCH_DAILY_LIMIT_ * pct) / 100);
  const already = (Array.isArray(source.alreadyWarned) ? source.alreadyWarned : [])
    .map((value) => Number(value));
  return {
    date,
    limit: URLFETCH_DAILY_LIMIT_,
    total,
    percentOfLimit: Math.round((total / URLFETCH_DAILY_LIMIT_) * 1000) / 10,
    isLowerBound: missing.length > 0,
    mayUndercount: true,
    entries: counted,
    missing,
    duplicates,
    thresholdsCrossed: crossed,
    newWarnings: crossed.filter((pct) => already.indexOf(pct) === -1),
  };
}

// Claims each crossed threshold once per Pacific date, in Script
// Properties (no UrlFetch). Returns only the thresholds claimed by
// this call, so a repeated snapshot never re-warns. If the script
// lock cannot be taken, nothing is claimed and a later snapshot
// retries, rather than risking a duplicate warning.
function claimUrlFetchWarnings_(evaluation) {
  const crossed = evaluation && Array.isArray(evaluation.thresholdsCrossed)
    ? evaluation.thresholdsCrossed : [];
  if (!crossed.length) return [];
  let lock = null;
  let lockAcquired = false;
  if (typeof LockService !== 'undefined' && LockService
      && typeof LockService.getScriptLock === 'function') {
    try { lock = LockService.getScriptLock(); } catch (err) { return []; }
  }
  if (lock && typeof lock.tryLock === 'function') {
    let acquired = false;
    try { acquired = lock.tryLock(500); } catch (err) { acquired = false; }
    if (!acquired) return [];
    lockAcquired = true;
  }
  try {
    const props = PropertiesService.getScriptProperties();
    const claimed = [];
    crossed.forEach((pct) => {
      const key = URLFETCH_WARNING_PREFIX_ + evaluation.date + '_' + pct;
      if (!props.getProperty(key)) {
        props.setProperty(key, new Date().toISOString());
        claimed.push(pct);
      }
    });
    const cutoff = new Date(evaluation.date + 'T00:00:00Z');
    cutoff.setUTCDate(cutoff.getUTCDate() - (URLFETCH_COUNT_KEEP_DAYS_ - 1));
    const cutoffKey = URLFETCH_WARNING_PREFIX_ + cutoff.toISOString().slice(0, 10);
    const all = props.getProperties ? props.getProperties() : {};
    Object.keys(all || {}).forEach((k) => {
      if (/^urlfetch_warning_\d{4}-\d{2}-\d{2}_\d+$/.test(k) && k < cutoffKey) {
        try { props.deleteProperty(k); } catch (err) { /* ignore */ }
      }
    });
    return claimed;
  } finally {
    if (lockAcquired) {
      try { lock.releaseLock(); } catch (err) { /* ignore */ }
    }
  }
}

function doUrlFetchWarningEvaluate_(body) {
  const evaluation = evaluateUrlFetchWarning_(body);
  const claimed = claimUrlFetchWarnings_(evaluation);
  return { ok: true, ...evaluation, newWarnings: claimed };
}

function urlFetchStats_() {
  flushUrlFetchCount_();
  const counts = {};
  try {
    const props = PropertiesService.getScriptProperties();
    const all = props.getProperties ? props.getProperties() : {};
    Object.keys(all || {}).sort().forEach((k) => {
      const match = /^urlfetch_count_(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!match) return;
      const value = parseInt(all[k], 10);
      counts[match[1]] = Number.isFinite(value) ? value : 0;
    });
  } catch (err) { /* return whatever was collected */ }
  return { ok: true, counts };
}


function getProp(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function setProp(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, value);
}

function getMuseEmail() {
  const email = getProp('MUSE_EMAIL');
  if (!email) throw new Error('MUSE_EMAIL script property is not set');
  return email;
}

function isAuthorized(token) {
  const expected = getProp('API_TOKEN');
  return Boolean(expected) && Boolean(token) && token === expected;
}

// ------------------------------------------------------------- sessions

// Pass only fixed reason codes. Never pass request data or exceptions here.
function logAuthFailure(reason) {
  try {
    Logger.log('auth_failure ' + reason);
  } catch (ignored) {
    // Diagnostics must not affect the auth result.
  }
}

function sha256Hex(text) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(text),
    Utilities.Charset.UTF_8,
  );
  return bytes.map((b) => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function hmacSha256Hex_(secret, text) {
  const bytes = Utilities.computeHmacSha256Signature(String(text), String(secret));
  return bytes.map((b) => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function base64Url_(text) {
  return Utilities.base64EncodeWebSafe(String(text), Utilities.Charset.UTF_8)
    .replace(/=+$/, '');
}

// GAS -> ze client. Calls go through meteredFetch_: they spend
// UrlFetch like any other outbound call, so every call site is
// event-driven or scan-bounded, never per browser reload.
function zeClient_() {
  return createZeGroupClient({
    config: () => zeGroupConfig(getProp),
    fetch: (url, params) => {
      const init = { ...params, muteHttpExceptions: true };
      if (init.method === 'get') delete init.payload;
      const response = meteredFetch_(url, init);
      return { status: response.getResponseCode(), text: response.getContentText() };
    },
    nowMs: () => Date.now(),
    nonce: () => Utilities.getUuid().replace(/-/g, ''),
    hmacHex: hmacSha256Hex_,
    sha256Hex,
  });
}

// Pure check of a decoded ID-token payload against the configured
// account and client. Fails closed: while ALLOWED_EMAIL or
// GOOGLE_CLIENT_ID is unset, nobody passes.
function isAllowedIdTokenPayload(payload) {
  if (!payload) return false;
  const verified = payload.email_verified === true || payload.email_verified === 'true';
  if (!verified) return false;
  const allowed = String(getProp('ALLOWED_EMAIL') || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v.length > 0);
  if (allowed.length === 0 || !allowed.includes(String(payload.email || '').toLowerCase())) return false;
  const clientId = getProp('GOOGLE_CLIENT_ID');
  if (!clientId || payload.aud !== clientId) return false;
  return true;
}


// --- Google ID token (JWT) local verification ---
// Google recommends verifying ID tokens locally with its published
// keys instead of calling tokeninfo on every sign-in (tokeninfo is
// a debugging aid). Doing so also keeps sign-in working while the
// account-wide UrlFetch quota is exhausted: the keys come from the
// GOOGLE_JWKS_JSON script property (about 1 KB), then from the
// embedded snapshot below, and UrlFetch is spent only when a token
// arrives with an unknown kid (key rotation), in which case the
// fresh JWKS is fetched once and saved back to the property. If
// that fetch fails, verification fails closed; there is no
// tokeninfo fallback.
const GOOGLE_JWKS_URL_ = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS_ = ['accounts.google.com', 'https://accounts.google.com'];
// Public keys only (fetched 2026-12-28 JST), so a fresh deploy can
// verify sign-ins before GOOGLE_JWKS_JSON is seeded and even while
// UrlFetch is exhausted. Rotation is handled by the fetch above.
const EMBEDDED_GOOGLE_JWKS_ = {
  keys: [
    {
      kid: '943a3a5d7d919625a454e489b75c29adab57acba',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ',
    },
    {
      kid: '9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: '7O_xgke58DhpSDJRmIMm-u4fcgxyybcqhkKLHesjVvRuhcxYWFUDkb4elTCgEZGH35JXHK0BDZzA1IDuNdum6wnHFC9emCtE0j781ZPVdpK40qBB_tCk05iJrBaeL92Ep4AznwgCUI0ETQkZHnRcHDn2u-XDlABu1a9nfi3ZNL-JYZEBioielRWvIST64Q7EADp8VglvLQTTNcIYXYSoySBlI4YLipMwJYlw49Skac2IunodvJB6z8Z8VcZKvM87uC00CZMfi6ZuIN7Qjval66BIgamM4sJ6W6aUHDFfCiDOuEQtsXo5ItWg70fItLeTpss1_pJdxkM0nzfx6ccmQQ',
    },
  ],
};

function base64UrlDecode_(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  if (text.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

function decodeJwtJson_(part) {
  const bytes = base64UrlDecode_(part);
  if (!bytes) return null;
  try {
    const escaped = bytes
      .map((byte) => '%' + ('0' + byte.toString(16)).slice(-2))
      .join('');
    const parsed = JSON.parse(decodeURIComponent(escaped));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function parseJwks_(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return [];
    }
  }
  const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
  return keys.filter((key) => key
    && key.kty === 'RSA'
    && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256')
    && typeof key.kid === 'string' && key.kid
    && typeof key.n === 'string' && key.n
    && typeof key.e === 'string' && key.e);
}

function findJwk_(keys, kid) {
  return keys.find((key) => key.kid === kid) || null;
}

// Returns { key } on success. On an unknown kid whose JWKS fetch
// fails, returns { key: null, unavailable: true } plus the thrown
// error when the fetch itself threw, so each caller can keep its
// own return/throw semantics. Verification always fails closed:
// there is no tokeninfo fallback.
function googleSigningKey_(kid) {
  let props = null;
  try {
    props = PropertiesService.getScriptProperties();
  } catch (err) {
    props = null;
  }
  if (props) {
    const stored = findJwk_(parseJwks_(props.getProperty('GOOGLE_JWKS_JSON')), kid);
    if (stored) return { key: stored };
  }
  const embedded = findJwk_(parseJwks_(EMBEDDED_GOOGLE_JWKS_), kid);
  if (embedded) return { key: embedded };
  // Unknown kid: the keys have rotated. Fetch the current JWKS
  // once (the only UrlFetch this verification ever spends) and
  // cache it in the script property for later sign-ins.
  let res;
  try {
    res = meteredFetch_(GOOGLE_JWKS_URL_, { muteHttpExceptions: true });
  } catch (err) {
    return { key: null, unavailable: true, error: err };
  }
  if (!res || res.getResponseCode() !== 200) {
    return { key: null, unavailable: true };
  }
  const text = res.getContentText();
  const keys = parseJwks_(text);
  if (!keys.length) return { key: null, unavailable: true };
  if (props && typeof props.setProperty === 'function') {
    try {
      props.setProperty('GOOGLE_JWKS_JSON', text);
    } catch (err) { /* caching is best-effort; the key still verifies */ }
  }
  return { key: findJwk_(keys, kid) };
}

function bytesToBigInt_(bytes) {
  let value = BigInt(0);
  for (const byte of bytes) value = value * BigInt(256) + BigInt(byte);
  return value;
}

function bigIntToBytes_(value, length) {
  const bytes = new Array(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > BigInt(0); i--) {
    bytes[i] = Number(rest % BigInt(256));
    rest /= BigInt(256);
  }
  return rest === BigInt(0) ? bytes : null;
}

function modPow_(base, exponent, modulus) {
  let result = BigInt(1);
  let factor = base % modulus;
  let exp = exponent;
  while (exp > BigInt(0)) {
    if (exp % BigInt(2) === BigInt(1)) result = (result * factor) % modulus;
    exp /= BigInt(2);
    if (exp > BigInt(0)) factor = (factor * factor) % modulus;
  }
  return result;
}

// RS256 = RSASSA-PKCS1-v1_5 with SHA-256. The expected encoded
// message is built in full and compared byte for byte, so padding
// tricks have nowhere to hide.
const SHA256_DIGEST_INFO_PREFIX_ = [
  0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
  0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

function verifyRs256_(signingInput, signature, key) {
  const modulusBytes = base64UrlDecode_(key.n);
  const exponentBytes = base64UrlDecode_(key.e);
  if (!modulusBytes || !exponentBytes) return false;
  if (signature.length !== modulusBytes.length) return false;
  const modulus = bytesToBigInt_(modulusBytes);
  const exponent = bytesToBigInt_(exponentBytes);
  const signatureValue = bytesToBigInt_(signature);
  if (modulus <= BigInt(0) || exponent <= BigInt(0) || signatureValue >= modulus) {
    return false;
  }
  const encoded = bigIntToBytes_(
    modPow_(signatureValue, exponent, modulus),
    modulusBytes.length,
  );
  if (!encoded) return false;
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    signingInput,
    Utilities.Charset.UTF_8,
  ).map((byte) => byte & 0xff);
  const tail = SHA256_DIGEST_INFO_PREFIX_.concat(digest);
  const paddingLength = modulusBytes.length - tail.length - 3;
  if (paddingLength < 8) return false;
  const expected = [0x00, 0x01]
    .concat(new Array(paddingLength).fill(0xff))
    .concat([0x00], tail);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= encoded[i] ^ expected[i];
  return diff === 0;
}

// Splits and decodes a JWT without trusting it yet. Returns null
// for anything that is not a three-part RS256 token with a kid.
function parseIdTokenJwt_(idToken) {
  if (typeof idToken !== 'string' || !idToken) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const header = decodeJwtJson_(parts[0]);
  const payload = decodeJwtJson_(parts[1]);
  const signature = base64UrlDecode_(parts[2]);
  if (!header || !payload || !signature || !signature.length) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }
  return {
    header,
    payload,
    signature,
    signingInput: parts[0] + '.' + parts[1],
  };
}

// Verifies a Google ID token locally (RS256 JWT; see the JWKS
// notes above) and returns its payload, or null when the token is
// missing, malformed, expired, wrongly addressed, unverified, not
// allowlisted, or badly signed. A JWKS fetch that throws (only
// possible on an unknown kid) still propagates, as the old
// tokeninfo fetch failure did.
function verifyIdToken(idToken) {
  if (!idToken) {
    logAuthFailure('google_credential_missing');
    return null;
  }
  const parsed = parseIdTokenJwt_(idToken);
  if (!parsed) {
    logAuthFailure('google_verification_rejected');
    return null;
  }
  const { header, payload, signature, signingInput } = parsed;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (!GOOGLE_ISSUERS_.includes(payload.iss)
    || typeof payload.exp !== 'number' || payload.exp <= nowSeconds - 60
    || (payload.nbf !== undefined
      && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds + 60))
    || (payload.iat !== undefined
      && (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300))) {
    logAuthFailure('google_verification_rejected');
    return null;
  }
  const clientId = getProp('GOOGLE_CLIENT_ID');
  if (!clientId || payload.aud !== clientId) {
    logAuthFailure('google_verification_rejected');
    return null;
  }
  if (!isAllowedIdTokenPayload(payload)) {
    logAuthFailure('google_identity_rejected');
    return null;
  }
  const found = googleSigningKey_(header.kid);
  if (found.error) {
    logAuthFailure('google_verification_error');
    throw found.error;
  }
  if (found.unavailable) {
    logAuthFailure('google_service_unavailable');
    return null;
  }
  if (!found.key || !verifyRs256_(signingInput, signature, found.key)) {
    logAuthFailure('google_verification_rejected');
    return null;
  }
  return payload;
}

function issueSession() {
  try {
    const sheet = getSheet(SESSIONS_SHEET, SESSIONS_HEADERS);
    const now = new Date();
    const expires = new Date(now.getTime() + SESSION_TTL_MS);
    const token = Utilities.getUuid() + Utilities.getUuid();
    sheet.appendRow([sha256Hex(token), now.toISOString(), expires.toISOString()]);
    return { sessionToken: token, expiresAt: expires.toISOString() };
  } catch (err) {
    logAuthFailure('session_issue_error');
    throw err;
  }
}

function validateSession(token) {
  if (!token) {
    logAuthFailure('session_credential_missing');
    return false;
  }
  try {
    const hash = sha256Hex(token);
    const cacheKey = 'session_valid:' + hash;
    // キャッシュが使えない環境では毎回シートで確かめるだけ。
    try {
      if (CacheService.getScriptCache().get(cacheKey)) return true;
    } catch (ignored) {
      // キャッシュなしで続行するだけ。
    }
    const sheet = getSheet(SESSIONS_SHEET, SESSIONS_HEADERS);
    const now = Date.now();
    let expired = false;
    const valid = readRows(sheet).some((r) => {
      if (r.token_hash !== hash) return false;
      const exp = r.expires_at instanceof Date ? r.expires_at.getTime() : Date.parse(r.expires_at);
      if (!Number.isFinite(exp)) return false;
      if (exp > now) return true;
      expired = true;
      return false;
    });
    if (valid) {
      try {
        CacheService.getScriptCache().put(cacheKey, '1', SESSION_VALID_CACHE_TTL_SECONDS);
      } catch (ignored) {
        // 書けなくても結果は変わらない。
      }
    } else {
      logAuthFailure(expired ? 'session_expired' : 'session_unverified');
    }
    return valid;
  } catch (err) {
    logAuthFailure('session_check_error');
    throw err;
  }
}

// Either credential opens the API: the shared API_TOKEN (scripts)
// or a live web session token (the /ai front end).
function isAuthenticated(source) {
  if (!source) return false;
  if (isAuthorized(source.token)) return true;
  return validateSession(source.sessionToken);
}

// Owner authentication only, for urlfetch_stats: a live owner web
// session or a verifiable owner Google ID token. The shared
// API_TOKEN deliberately does not qualify: it is held by scripts
// and peer deployments, and the consumption counts are the
// owner's alone to read.
function isOwnerAuthenticated(source) {
  if (!source) return false;
  if (source.sessionToken) {
    try {
      if (validateSession(source.sessionToken)) return true;
    } catch (err) { /* fall through to the ID token */ }
  }
  if (source.idToken) {
    try {
      return Boolean(verifyIdToken(source.idToken));
    } catch (err) {
      return false;
    }
  }
  return false;
}

// The UrlFetch counts also have a dedicated stats-only token
// (URLFETCH_STATS_TOKEN script property, same pattern as
// statusboard-gas): a collector holding only that token can read
// action=urlfetch_stats without a live owner session / ID token,
// and the token opens nothing else. It fails closed while the
// property is unset; owner authentication keeps working as before.
function isUrlFetchStatsAuthorized(source) {
  return constantTimeEqual(source.token, getProp('URLFETCH_STATS_TOKEN'))
    || isOwnerAuthenticated(source);
}

// The RSS feed has its own token, like the owner's other feeds
// (weather, calendar): the API token must not double as the feed
// token, because the feed URL ends up in the reader's sheet.
function isRssAuthorized(token) {
  const expected = getProp('RSS_TOKEN');
  return Boolean(expected) && Boolean(token) && token === expected;
}

// The explore report has its own token, for the same reason as the
// RSS feed: the caller is external (a GitHub Actions workflow), so
// neither the API token nor the RSS token may double as it.
function isReportAuthorized(token) {
  const expected = getProp('REPORT_TOKEN');
  return Boolean(expected) && Boolean(token) && token === expected;
}

// Always walk the whole comparison, so it does not stop at the
// first differing character. Used on fixed-length token hashes.
function constantTimeEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !actual || !expected) return false;
  let diff = actual.length ^ expected.length;
  const length = Math.max(actual.length, expected.length);
  for (let i = 0; i < length; i++) {
    diff |= actual.charCodeAt(i % actual.length) ^ expected.charCodeAt(i % expected.length);
  }
  return diff === 0;
}

// The magic-link sign-in has its own token, separate from every
// other credential. Only its hash and expiry are stored (by
// doIssueShareLink below); it fails closed while no link has
// been issued, and an unparseable or elapsed expiry also fails
// closed.
function isShareLoginAuthorized(shareToken) {
  if (typeof shareToken !== 'string' || !shareToken) {
    logAuthFailure('share_credential_missing');
    return false;
  }
  try {
    const expires = getProp('SHARE_TOKEN_EXPIRES');
    const expiry = expires ? Date.parse(expires) : NaN;
    const notExpired = Number.isFinite(expiry) && expiry > Date.now();
    const matches = constantTimeEqual(sha256Hex(shareToken), getProp('SHARE_TOKEN_HASH'));
    if (matches && notExpired) return true;
    logAuthFailure(matches && Number.isFinite(expiry) ? 'share_expired' : 'share_unverified');
    return false;
  } catch (err) {
    logAuthFailure('share_check_error');
    throw err;
  }
}

function generateShareToken() {
  return Utilities.getUuid() + Utilities.getUuid();
}

// Issues a fresh magic-link token and returns it once. Storing
// the new hash overwrites the previous one, so reissuing
// invalidates the old link. The caller (doPost) gates this on a
// live web session.
function doIssueShareLink() {
  const shareToken = generateShareToken();
  const expiresAt = new Date(Date.now() + SHARE_LINK_TTL_MS).toISOString();
  setProp('SHARE_TOKEN_HASH', sha256Hex(shareToken));
  setProp('SHARE_TOKEN_EXPIRES', expiresAt);
  return { ok: true, shareToken, expiresAt };
}

// The caps mirror the draft limits of the gmail-gas bridge: the
// report crosses as a bridge_send draft.
const MAX_REPORT_SUBJECT_LENGTH = 160;
const MAX_REPORT_BODY_LENGTH = 4000;

// Sends a plain-text report (the daily explore findings) to the
// owner, through the Gmail bridge like every other mail ai-gas
// sends. The recipient is REPORT_TO when set, otherwise the first
// ALLOWED_EMAIL entry.
function doReport(subject, body) {
  if (typeof subject !== 'string' || !subject) throw new Error('subject is required');
  if (typeof body !== 'string' || !body) throw new Error('body is required');
  const to = reportRecipient();
  if (!to) throw new Error('report recipient is not configured');
  const sent = gmailBridgeCall('bridge_send', {
    id: 'explore-report',
    round: 1,
    to,
    subject: subject.slice(0, MAX_REPORT_SUBJECT_LENGTH),
    message: body.slice(0, MAX_REPORT_BODY_LENGTH),
  });
  if (!sent.ok || sent.sent !== true) throw new Error('Gmail bridge could not send the report');
  return { ok: true };
}

function reportRecipient() {
  const configured = getProp('REPORT_TO');
  if (configured) return configured;
  const allowed = (getProp('ALLOWED_EMAIL') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed[0] || '';
}

// ---------------------------------------------------------------- sheets

function getSpreadsheet() {
  const id = getProp('SPREADSHEET_ID');
  if (!id) throw new Error('SPREADSHEET_ID is not set; run setup() first');
  return SpreadsheetApp.openById(id);
}

// Column migrations for sheets created before a column existed
// (requests: title / engine / app / kind / read_at, messages:
// attachments). Read only the header row: this runs on every
// getSheet call, and reading the whole sheet per column made
// every API call scan all rows several times over.
function ensureColumns(sheet, names) {
  if (sheet.getLastRow() === 0) return;
  const lastColumn = sheet.getLastColumn();
  if (!lastColumn) return;
  const headerRow = sheet.getRange(1, 1, 1, lastColumn).getValues()[0] || [];
  names.forEach((name) => {
    if (headerRow.indexOf(name) >= 0) return;
    sheet.getRange(1, headerRow.length + 1).setValue(name);
    headerRow.push(name);
  });
}

function getSheet(name, headers) {
  const ss = getSpreadsheet();
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(headers);
  }
  if (name === REQUESTS_SHEET) {
    ensureColumns(sheet, ['title', 'engine', 'app', 'kind', 'read_at']);
  }
  if (name === MESSAGES_SHEET) ensureColumns(sheet, ['attachments']);
  return sheet;
}

function isSlackEngine(engine) {
  return SLACK_ENGINES.indexOf(engine) >= 0;
}

// One column's data values (header excluded), for checks that
// only need that column and should not pull every row's text.
function readColumn(sheet, headers, name) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const col = headers.indexOf(name) + 1;
  return sheet.getRange(2, col, lastRow - 1, 1).getValues().map((row) => row[0]);
}

function readRows(sheet) {
  const values = sheet.getDataRange().getValues();
  const headers = values[0];
  return values.slice(1).map((row, i) => {
    const obj = { _row: i + 2 };
    headers.forEach((h, j) => { obj[h] = row[j]; });
    return obj;
  });
}

function findRequest(id) {
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  const found = readRows(sheet).find((r) => r.id === id);
  return found ? { sheet, request: found } : { sheet, request: null };
}

function updateRequest(sheet, request, patch) {
  const headers = REQUESTS_HEADERS;
  Object.entries(patch).forEach(([key, value]) => {
    const col = headers.indexOf(key) + 1;
    if (col > 0) sheet.getRange(request._row, col).setValue(value);
  });
}

function appendMessage(id, round, direction, text, at, msgId, attachments) {
  const sheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  const stored = attachments && attachments.length ? JSON.stringify(attachments) : '';
  sheet.appendRow([id, round, direction, text, at.toISOString(), '', stored]);
  if (msgId) {
    // A Slack ts such as 1700000000.000001 has more digits than
    // Sheets keeps in a number cell: appendRow would store it as
    // a float and read back a truncated value, so thread lookup
    // by that ts fails. Write it as plain text instead.
    const cell = sheet.getRange(sheet.getLastRow(), MESSAGES_HEADERS.indexOf('msg_id') + 1);
    cell.setNumberFormat('@');
    cell.setValue(String(msgId));
  }
}

// The attachments cell holds a JSON array of {name, url, fileId};
// anything else (empty cell, pre-migration rows, broken JSON) reads
// back as no attachments.
function parseAttachments(raw) {
  if (!raw) return [];
  let parsed = null;
  try { parsed = JSON.parse(String(raw)); } catch (err) { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((a) => a && a.url)
    .map((a) => ({
      name: String(a.name || ''),
      url: String(a.url),
      fileId: String(a.fileId || ''),
      // absent on attachments stored before videos existed (= images)
      ...(a.contentType ? { contentType: String(a.contentType) } : {}),
    }));
}

function formatMessages(messageRows, id) {
  return messageRows
    .filter((m) => m.id === id)
    .map((m) => ({
      round: m.round,
      direction: m.direction,
      text: m.text,
      at: m.at instanceof Date ? m.at.toISOString() : String(m.at),
      msg_id: m.msg_id ? String(m.msg_id) : '',
      attachments: parseAttachments(m.attachments),
    }));
}

function readMessages(id) {
  const sheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  return formatMessages(readRows(sheet), id);
}

// Reads the messages sheet once; callers that handle several
// requests in one invocation pass the rows to the helpers below.
function loadMessageRows() {
  return readRows(getSheet(MESSAGES_SHEET, MESSAGES_HEADERS));
}

function collectedMsgIds(id, messageRows) {
  const rows = messageRows || loadMessageRows();
  return new Set(
    rows
      .filter((m) => m.id === id && m.direction === 'in' && m.msg_id)
      .map((m) => String(m.msg_id)),
  );
}

// ---------------------------------------------------------------- output

function jsonOut(obj) {
  const output = ContentService.createTextOutput(JSON.stringify(obj));
  output.setMimeType(ContentService.MimeType.JSON);
  return output;
}

function fail(error) {
  return jsonOut({ ok: false, error: String(error && error.message ? error.message : error) });
}

// ---------------------------------------------------------------- mail

// ------------------------------------------------------- gmail bridge

// ai-gas never touches Gmail itself: gmail-gas owns all mailbox
// work behind its internal API (send, reply, collect), reached
// through gmailBridgeCall with GMAIL_GAS_URL / GMAIL_GAS_API_TOKEN.

function gmailBridgeCall(action, fields) {
  const endpoint = getProp('GMAIL_GAS_URL');
  const token = getProp('GMAIL_GAS_API_TOKEN');
  if (typeof endpoint !== 'string' || !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(endpoint) ||
      typeof token !== 'string' || token.length < 32 || token.length > 512) {
    throw new Error('Gmail bridge is not configured');
  }
  let result;
  try {
    const response = meteredFetch_(endpoint, {
      method: 'post',
      contentType: 'text/plain;charset=UTF-8',
      payload: JSON.stringify({ action, ...fields, token }),
      muteHttpExceptions: true,
    });
    if (response.getResponseCode() !== 200) throw new Error();
    const text = response.getContentText();
    if (!text || text.length > 45000000) throw new Error();
    result = JSON.parse(text);
  } catch {
    // Do not show the URL, token, or remote response in the logs.
    throw new Error('Gmail bridge request failed');
  }
  if (result && result.ok === true && result.mode === 'live') return result;
  if (result && result.ok === false && typeof result.error === 'string') return result;
  throw new Error('Gmail bridge request failed');
}

function subjectFor(id, prompt) {
  const firstLine = String(prompt).split('\n')[0].slice(0, 50);
  return `[ai-gas:${id}] ${firstLine}`;
}

function subjectTagOf(id) {
  return `[ai-gas:${id}]`;
}

// ---------------------------------------------------------- attachments

// Attachments live in API/ai: the API folder is shared with the
// owner's other apps (each keeps its own subfolder), so look both
// levels up and create whichever is missing.
function getAttachmentsFolder() {
  const apiFolders = DriveApp.getFoldersByName(API_FOLDER_NAME);
  const api = apiFolders.hasNext() ? apiFolders.next() : DriveApp.createFolder(API_FOLDER_NAME);
  const sub = api.getFoldersByName(ATTACHMENTS_FOLDER_NAME);
  if (sub.hasNext()) return sub.next();
  return api.createFolder(ATTACHMENTS_FOLDER_NAME);
}

// Saves image attachments that arrived over the Gmail bridge as
// {name, contentType, dataBase64} into the API/ai Drive folder:
// image types only, at most MAX_ATTACHMENTS_PER_MESSAGE per message
// and MAX_ATTACHMENT_BYTES each, each file shared with anyone who
// has the link so the front end can render the lh3 URL without a
// Drive session. Failures are swallowed per attachment: a broken
// attachment must never stop the reply body from being collected.
function saveTransferredAttachments(list) {
  const saved = [];
  let folder = null;
  (list || []).forEach((item) => {
    if (saved.length >= MAX_ATTACHMENTS_PER_MESSAGE) return;
    try {
      if (!item || typeof item.dataBase64 !== 'string') return;
      const type = String(item.contentType || '');
      if (type.indexOf('image/') !== 0) return;
      const bytes = Utilities.base64Decode(item.dataBase64);
      if (bytes.length > MAX_ATTACHMENT_BYTES) return;
      if (!folder) folder = getAttachmentsFolder();
      const file = folder.createFile(Utilities.newBlob(bytes, type, String(item.name || 'image')));
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      saved.push({
        name: String(item.name || '') || file.getName() || '',
        url: 'https://lh3.googleusercontent.com/d/' + file.getId(),
        fileId: file.getId(),
      });
    } catch (err) {
      // skip this attachment, keep the rest and the reply itself
    }
  });
  return saved;
}

// Imports image files attached to an instinct Slack reply into
// the same Drive folder. Slack file URLs (url_private) need the
// user token, so the bytes are fetched here with it and re-hosted
// as anyone-with-link Drive files like the other attachments;
// neither the token nor the private Slack URL reaches the front
// end. Only files.slack.com URLs are fetched. Downloading needs
// the files:read scope on the user token; without it Slack
// refuses (or answers with a sign-in page), so failures are
// logged with the status instead of vanishing silently. A
// failure still never stops the reply body from being collected.
function saveSlackImageAttachments(files) {
  const saved = [];
  let folder = null;
  const token = getProp('SLACK_USER_TOKEN');
  if (!token) return saved;
  (files || []).forEach((file) => {
    if (saved.length >= MAX_ATTACHMENTS_PER_MESSAGE) return;
    try {
      if (!file) return;
      const type = String(file.mimetype || '');
      if (type.indexOf('image/') !== 0) return;
      if (Number(file.size || 0) > MAX_ATTACHMENT_BYTES) return;
      const url = String(file.url_private || '');
      if (!/^https:\/\/files\.slack\.com\//.test(url)) return;
      const response = meteredFetch_(url, {
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true,
      });
      const code = response.getResponseCode();
      if (code !== 200) {
        console.error('saveSlackImageAttachments: download failed with HTTP ' + code
          + ' for ' + String(file.name || 'image')
          + ' (the Slack user token needs the files:read scope)');
        return;
      }
      const headers = typeof response.getHeaders === 'function' ? response.getHeaders() : {};
      const contentType = String(headers['Content-Type'] || headers['content-type'] || '');
      if (contentType && contentType.indexOf('image/') !== 0) {
        console.error('saveSlackImageAttachments: expected an image but got '
          + contentType + ' for ' + String(file.name || 'image')
          + ' (the Slack user token needs the files:read scope)');
        return;
      }
      const blob = response.getBlob();
      if (blob.getBytes().length > MAX_ATTACHMENT_BYTES) return;
      const name = String(file.name || 'image');
      blob.setName(name);
      blob.setContentType(type);
      if (!folder) folder = getAttachmentsFolder();
      const driveFile = folder.createFile(blob);
      driveFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      saved.push({
        name,
        url: 'https://lh3.googleusercontent.com/d/' + driveFile.getId(),
        fileId: driveFile.getId(),
      });
    } catch (err) {
      console.error('saveSlackImageAttachments: ' + String(err && err.message || err));
    }
  });
  return saved;
}

// Trashes the Drive files behind a list of parsed attachments.
// Missing files (already trashed or deleted by hand) are fine.
function trashAttachmentFiles(attachments) {
  (attachments || []).forEach((a) => {
    if (!a || !a.fileId) return;
    try {
      DriveApp.getFileById(a.fileId).setTrashed(true);
    } catch (err) {
      // already gone; nothing to clean up
    }
  });
}

// ------------------------------------------------ outgoing attachments

// Images the owner attaches to a request or answer. The front end
// uploads each one first (action "upload"; videos go in slices via
// action "upload_chunk", see doUploadChunk); the file lands in the
// same API/ai folder as received images with the same sharing
// (anyone with the link can view, so the engines can open the
// link) and the same retention: it is trashed with its
// conversation, by the 30-day purge, and by the orphan sweep when
// it is never referenced by a sent message. ask/answer then name
// the uploaded files by id; the server rebuilds name and URL from
// Drive itself and checks that each file really is an unreferenced
// upload in API/ai, so a request can never point at (and later
// trash) any other Drive file.
const UPLOAD_ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
// Videos up to MAX_VIDEO_BYTES; the front end sends them chunked
// (upload_chunk) because one POST cannot carry 100 MB of base64.
const UPLOAD_ALLOWED_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'];

function doUpload(name, contentType, dataBase64) {
  const type = String(contentType || '').toLowerCase();
  const isVideo = UPLOAD_ALLOWED_VIDEO_TYPES.indexOf(type) >= 0;
  if (!isVideo && UPLOAD_ALLOWED_TYPES.indexOf(type) < 0) throw new Error('unsupported image type');
  if (typeof dataBase64 !== 'string' || !dataBase64) throw new Error('image data is empty');
  const bytes = Utilities.base64Decode(dataBase64);
  if (!bytes || !bytes.length) throw new Error('image data is empty');
  if (bytes.length > (isVideo ? MAX_VIDEO_BYTES : MAX_ATTACHMENT_BYTES)) {
    throw new Error(isVideo ? 'video is too large' : 'image is too large');
  }
  const fallback = isVideo ? 'video' : 'image';
  const cleanName = String(name || fallback).replace(/[\r\n\\/]/g, '_').slice(0, 100) || fallback;
  const file = getAttachmentsFolder().createFile(Utilities.newBlob(bytes, type, cleanName));
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return {
    ok: true,
    attachment: {
      name: cleanName,
      // lh3 serves images directly; videos get the Drive player
      // page (the front end builds the /preview embed from the id).
      url: isVideo
        ? 'https://drive.google.com/file/d/' + file.getId() + '/view'
        : 'https://lh3.googleusercontent.com/d/' + file.getId(),
      fileId: file.getId(),
      contentType: type,
    },
  };
}

// The in-flight area for chunked video uploads, API/<CHUNKS_FOLDER_NAME>.
// Created on demand like the attachments folder; when create is false a
// missing folder reads as "no uploads in flight" (the orphan sweep).
function getChunksFolder(create) {
  const apiFolders = DriveApp.getFoldersByName(API_FOLDER_NAME);
  if (!apiFolders.hasNext()) {
    if (!create) return null;
    return DriveApp.createFolder(API_FOLDER_NAME).createFolder(CHUNKS_FOLDER_NAME);
  }
  const api = apiFolders.next();
  const sub = api.getFoldersByName(CHUNKS_FOLDER_NAME);
  if (sub.hasNext()) return sub.next();
  return create ? api.createFolder(CHUNKS_FOLDER_NAME) : null;
}

function chunkNameOf(index) {
  return 'chunk-' + ('0000' + index).slice(-4);
}

// The Drive resumable-upload endpoint assembleChunkedVideo relays the
// slices through.
const DRIVE_RESUMABLE_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';

// One Drive API call authenticated with the script's own OAuth token
// (the appsscript.json scopes already include auth/drive). Never
// throws on HTTP errors; a network-level failure still throws.
function driveApiFetch(url, options) {
  const opts = Object.assign({ muteHttpExceptions: true }, options);
  opts.headers = Object.assign({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, opts.headers);
  const res = meteredFetch_(url, opts);
  return { code: res.getResponseCode(), res };
}

// Join the slices in `folder` into the finished video in API/ai.
//
// Joining ~100 MB in a JS array ran past the Apps Script memory and
// 6-minute execution limits (a byte[] in V8 is a plain array of
// numbers), so the last chunk's request died mid-assembly and the
// upload failed. This relay never holds more than one slice in
// memory: it opens a resumable upload session against the Drive API
// with the script's own OAuth token, PUTs the slices in order with
// Content-Range, and the final PUT returns the created file. A
// transient PUT failure is recovered with the documented status probe
// (an empty "bytes */total" PUT reports how far the session got)
// before one resend, so a retried slice is never written twice. Any
// other failure throws; the caller then trashes the chunk folder and
// the client restarts with a fresh uploadId.
function assembleChunkedVideo(folder, total, type, cleanName) {
  const parts = [];
  let totalBytes = 0;
  for (let i = 0; i < total; i += 1) {
    const it = folder.getFilesByName(chunkNameOf(i));
    if (!it.hasNext()) throw new Error('missing chunk ' + i);
    const f = it.next();
    if (typeof f.isTrashed === 'function' && f.isTrashed()) throw new Error('missing chunk ' + i);
    const size = f.getSize();
    if (!size) throw new Error('missing chunk ' + i);
    parts.push({ file: f, size });
    totalBytes += size;
  }
  if (totalBytes > MAX_VIDEO_BYTES) throw new Error('video is too large');

  const start = driveApiFetch(DRIVE_RESUMABLE_URL, {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      'X-Upload-Content-Type': type,
      'X-Upload-Content-Length': String(totalBytes),
    },
    payload: JSON.stringify({ name: cleanName, mimeType: type, parents: [getAttachmentsFolder().getId()] }),
  });
  if (start.code !== 200) throw new Error('video assembly failed (start): HTTP ' + start.code);
  const startHeaders = start.res.getHeaders();
  const sessionUri = startHeaders['Location'] || startHeaders['location'];
  if (!sessionUri) throw new Error('video assembly failed (start): no session uri');

  let offset = 0;
  let fileId = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const last = i === parts.length - 1;
    const end = offset + part.size - 1;
    const expected = last ? [200, 201] : [308];
    const putOptions = {
      method: 'put',
      headers: { 'Content-Range': 'bytes ' + offset + '-' + end + '/' + totalBytes },
      payload: part.file.getBlob().getBytes(),
    };
    let attempt = null;
    try {
      attempt = driveApiFetch(sessionUri, putOptions);
    } catch (err) { attempt = null; }
    if (attempt && attempt.code >= 400 && attempt.code < 500) {
      throw new Error('video assembly failed (chunk ' + i + '): HTTP ' + attempt.code);
    }
    if (!attempt || expected.indexOf(attempt.code) < 0) {
      // Transient failure (5xx or network): ask the session how far it
      // got, then resend the slice once. The probe also catches the
      // case where the final PUT had in fact completed.
      let probe = null;
      try {
        probe = driveApiFetch(sessionUri, { method: 'put', headers: { 'Content-Range': 'bytes */' + totalBytes } });
      } catch (err) { probe = null; }
      if (probe && (probe.code === 200 || probe.code === 201)) {
        attempt = probe;
      } else {
        if (!probe || probe.code !== 308) {
          throw new Error('video assembly failed (chunk ' + i + ' probe): HTTP ' + (probe ? probe.code : 'network'));
        }
        const headers = probe.res.getHeaders();
        const m = /bytes=0-(\d+)/.exec(String(headers['Range'] || headers['range'] || ''));
        const have = m ? Number(m[1]) + 1 : 0;
        if (have !== offset) throw new Error('video assembly failed (chunk ' + i + '): session out of sync');
        try {
          attempt = driveApiFetch(sessionUri, putOptions);
        } catch (err) { attempt = null; }
        if (!attempt || expected.indexOf(attempt.code) < 0) {
          throw new Error('video assembly failed (chunk ' + i + '): HTTP ' + (attempt ? attempt.code : 'network'));
        }
      }
    }
    if (last) {
      let body = null;
      try { body = JSON.parse(attempt.res.getContentText() || '{}'); } catch (err) { body = null; }
      fileId = body && body.id ? String(body.id) : '';
    }
    offset = end + 1;
  }
  if (!fileId) throw new Error('video assembly failed: no file id');
  const file = DriveApp.getFileById(fileId);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file;
}

// One slice of a chunked video upload (action "upload_chunk"). The
// front end slices the file into MAX_VIDEO_CHUNK_BYTES pieces so each
// request body stays far under the web app's ~50 MB inbound limit,
// and sends them in order; every slice lands as a file in
// API/<CHUNKS_FOLDER_NAME>/<uploadId>/ and the last one relays them
// into the finished video in API/ai (same sharing and retention as a
// single-shot upload; see assembleChunkedVideo). The chunk folder is trashed once the video is
// assembled, and also when assembly fails, so a broken upload never
// leaves half a video behind; an abandoned upload (the last chunk
// never arrives) is swept by cleanupOrphanAttachments after
// ORPHAN_GRACE_HOURS. Videos only: images are small enough for the
// single-shot "upload" action.
function doUploadChunk(body) {
  const type = String((body && body.contentType) || '').toLowerCase();
  if (UPLOAD_ALLOWED_VIDEO_TYPES.indexOf(type) < 0) throw new Error('unsupported video type');
  const uploadId = String((body && body.uploadId) || '');
  if (!/^[A-Za-z0-9-]{8,64}$/.test(uploadId)) throw new Error('invalid upload id');
  const total = Number(body && body.total);
  const index = Number(body && body.index);
  if (!Number.isInteger(total) || total < 1 || total > MAX_VIDEO_CHUNKS) throw new Error('invalid chunk count');
  if (!Number.isInteger(index) || index < 0 || index >= total) throw new Error('invalid chunk index');
  const cache = CacheService.getScriptCache();
  const doneKey = 'vidup:' + uploadId;
  // A retried final chunk after a lost response gets the finished
  // attachment back instead of failing on the trashed chunk folder.
  const done = cache.get(doneKey);
  if (done) return { ok: true, attachment: JSON.parse(done) };
  const dataBase64 = typeof (body && body.dataBase64) === 'string' ? body.dataBase64 : '';
  if (!dataBase64) throw new Error('video data is empty');
  // Bound the string before decoding: base64 is 4 chars per 3 bytes.
  if (dataBase64.length > Math.ceil(MAX_VIDEO_CHUNK_BYTES / 3) * 4 + 8) throw new Error('chunk is too large');
  const bytes = Utilities.base64Decode(dataBase64);
  if (!bytes || !bytes.length) throw new Error('video data is empty');
  if (bytes.length > MAX_VIDEO_CHUNK_BYTES) throw new Error('chunk is too large');
  const cleanName = String((body && body.name) || 'video').replace(/[\r\n\\/]/g, '_').slice(0, 100) || 'video';

  const parent = getChunksFolder(true);
  const existing = parent.getFoldersByName(uploadId);
  const folder = existing.hasNext() ? existing.next() : parent.createFolder(uploadId);
  // A retried slice overwrites its earlier copy rather than piling up.
  const chunkName = chunkNameOf(index);
  const dup = folder.getFilesByName(chunkName);
  while (dup.hasNext()) dup.next().setTrashed(true);
  folder.createFile(Utilities.newBlob(bytes, 'application/octet-stream', chunkName));

  if (index < total - 1) return { ok: true, received: index + 1, total };

  // The last slice triggers the join. Lock so a double delivery of it
  // cannot assemble the same upload twice.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('assembly busy');
  try {
    const doneNow = cache.get(doneKey);
    if (doneNow) return { ok: true, attachment: JSON.parse(doneNow) };
    try {
      const file = assembleChunkedVideo(folder, total, type, cleanName);
      const attachment = {
        name: cleanName,
        // Like a single-shot video upload: the front end builds the
        // /preview embed from the file id.
        url: 'https://drive.google.com/file/d/' + file.getId() + '/view',
        fileId: file.getId(),
        contentType: type,
      };
      cache.put(doneKey, JSON.stringify(attachment), CHUNK_DONE_CACHE_TTL_SECONDS);
      return { ok: true, attachment };
    } finally {
      // Assembled or failed, the in-flight slices are done with: an
      // error here means the client restarts with a fresh uploadId.
      folder.setTrashed(true);
    }
  } finally {
    lock.releaseLock();
  }
}

// Turns the {fileId} list of an ask/answer into verified
// {name, url, fileId} attachments. Throws on anything that is not
// an unreferenced image uploaded to API/ai.
function resolveOutgoingAttachments(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('attachments must be a list');
  if (list.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new Error('too many attachments');
  if (!list.length) return [];
  const folderId = getAttachmentsFolder().getId();
  const referenced = referencedAttachmentIds();
  const seen = new Set();
  return list.map((item) => {
    const fileId = item && typeof item.fileId === 'string' ? item.fileId : '';
    if (!fileId || seen.has(fileId) || referenced.has(fileId)) throw new Error('invalid attachment');
    seen.add(fileId);
    let file;
    try { file = DriveApp.getFileById(fileId); } catch (err) { throw new Error('invalid attachment'); }
    if (typeof file.isTrashed === 'function' && file.isTrashed()) throw new Error('invalid attachment');
    const parents = file.getParents();
    let inFolder = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === folderId) inFolder = true;
    }
    const type = String(file.getMimeType ? file.getMimeType() : '').toLowerCase();
    const isVideo = UPLOAD_ALLOWED_VIDEO_TYPES.indexOf(type) >= 0;
    if (!inFolder || (!isVideo && UPLOAD_ALLOWED_TYPES.indexOf(type) < 0)) throw new Error('invalid attachment');
    return {
      name: String(file.getName() || ''),
      url: isVideo
        ? 'https://drive.google.com/file/d/' + fileId + '/view'
        : 'https://lh3.googleusercontent.com/d/' + fileId,
      fileId,
      contentType: type,
    };
  });
}

// A message can carry one video (its size dominates a request);
// images stay bounded by MAX_ATTACHMENTS_PER_MESSAGE in total.
function checkVideoCount(attachments) {
  const videos = attachments.filter((a) => a.contentType && a.contentType.indexOf('video/') === 0);
  if (videos.length > MAX_VIDEOS_PER_MESSAGE) throw new Error('too many videos');
}

// The text an engine receives: the request plus one link per image.
// The stored message keeps the typed text only; its attachments
// column carries the images.
function textWithAttachmentLinks(text, attachments) {
  if (!attachments || !attachments.length) return text;
  // attachments stored before videos existed carry no contentType;
  // they are images.
  const isVideo = (a) => a.contentType && a.contentType.indexOf('video/') === 0;
  const images = attachments.filter((a) => !isVideo(a));
  const videos = attachments.filter(isVideo);
  let out = text;
  if (images.length) {
    out += '\n\n添付画像 (' + images.length + '枚):\n'
      + images.map((a) => a.url).join('\n');
  }
  if (videos.length) {
    out += '\n\n添付動画 (' + videos.length + '本):\n'
      + videos.map((a) => a.url).join('\n');
  }
  return out;
}

// Every Drive file id this deployment's message rows reference.
function referencedAttachmentIds() {
  const ids = new Set();
  const sheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  readRows(sheet).forEach((m) => {
    parseAttachments(m.attachments).forEach((a) => {
      if (a.fileId) ids.add(a.fileId);
    });
  });
  // Group associations are retained even while the capability is configured
  // off, or while a Slack write has an uncertain outcome.
  groupRecordRows().forEach((record) => {
    if (record.kind === 'msg') (record.attachments || []).forEach((a) => {
      if (a.fileId) ids.add(a.fileId);
    });
  });
  return ids;
}

function doAttachmentIds() {
  return { ok: true, fileIds: [...referencedAttachmentIds()] };
}

// The other deployment (production <-> staging) shares the API/ai
// folder, so its references count too. Returns null when no peer
// is configured; throws when a configured peer cannot be checked,
// so the sweep can fail closed instead of trashing files the peer
// still shows.
function peerReferencedAttachmentIds() {
  const url = getProp('PEER_EXEC_URL');
  if (!url) return null;
  const response = meteredFetch_(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      action: 'attachment_ids',
      token: getProp('PEER_API_TOKEN') || '',
    }),
    muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) {
    throw new Error('peer attachment check failed: HTTP ' + response.getResponseCode());
  }
  const body = JSON.parse(response.getContentText());
  if (!body || body.ok !== true || !Array.isArray(body.fileIds)) {
    throw new Error('peer attachment check failed: unexpected response');
  }
  return new Set(body.fileIds.map(String));
}

// Orphan sweep over API/ai, complementing the 30-day row purge
// in collectReplies: that purge only trashes files recorded in
// the sheet and only while collection runs, so files whose import
// was never recorded (or whose rows are already gone) pile up.
// Here, image files that neither this deployment nor a configured
// peer references go to the Drive trash once they are
// ORPHAN_GRACE_HOURS old, so orphans disappear within 24 hours
// of creation. Referenced files stay however old they are (the
// 30-day purge retires those), as do younger and non-image
// files. Runnable by hand from the editor; logs and returns the
// counts.
export function cleanupOrphanAttachments() {
  try { return cleanupOrphanAttachments_(); } finally { flushUrlFetchCountOnExit_(); }
}
function cleanupOrphanAttachments_() {
  const summary = {
    scanned: 0, trashed: 0, keptReferenced: 0, keptYoung: 0,
    keptNonImage: 0, errors: 0, peerChecked: false,
    chunkUploadsScanned: 0, chunkUploadsTrashed: 0, chunkUploadsKeptYoung: 0,
  };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    Logger.log('cleanupOrphanAttachments: skipped, lock busy');
    return summary;
  }
  try {
    const referenced = referencedAttachmentIds();
    const peer = peerReferencedAttachmentIds();
    if (peer) {
      summary.peerChecked = true;
      peer.forEach((id) => referenced.add(id));
    }
    const cutoff = Date.now() - ORPHAN_GRACE_HOURS * 60 * 60 * 1000;
    // Abandoned chunked uploads: an <uploadId> folder whose last
    // chunk never arrived (or whose assembly failed before the
    // cleanup there) is trashed once it is past the same grace.
    const chunksParent = getChunksFolder(false);
    if (chunksParent) {
      const uploads = chunksParent.getFolders();
      while (uploads.hasNext()) {
        const up = uploads.next();
        summary.chunkUploadsScanned += 1;
        try {
          if (up.isTrashed()) continue;
          if (up.getDateCreated().getTime() >= cutoff) {
            summary.chunkUploadsKeptYoung += 1;
            continue;
          }
          up.setTrashed(true);
          summary.chunkUploadsTrashed += 1;
        } catch (err) {
          summary.errors += 1;
        }
      }
    }
    const files = getAttachmentsFolder().getFiles();
    while (files.hasNext()) {
      if (summary.trashed >= ORPHAN_CLEANUP_MAX_PER_RUN) break;
      const file = files.next();
      summary.scanned += 1;
      try {
        if (file.isTrashed()) continue;
        if (String(file.getMimeType() || '').indexOf('image/') !== 0) {
          summary.keptNonImage += 1;
          continue;
        }
        if (referenced.has(file.getId())) {
          summary.keptReferenced += 1;
          continue;
        }
        if (file.getDateCreated().getTime() >= cutoff) {
          summary.keptYoung += 1;
          continue;
        }
        file.setTrashed(true);
        summary.trashed += 1;
      } catch (err) {
        summary.errors += 1;
      }
    }
  } finally {
    lock.releaseLock();
  }
  Logger.log('cleanupOrphanAttachments: ' + JSON.stringify(summary));
  return summary;
}

// Installs the orphan sweep trigger once, running every
// ORPHAN_CLEANUP_INTERVAL_HOURS. Called from setup() and from the
// daily purge, so an existing deployment picks it up without a
// manual step; a failure here must never break collection or
// setup.
function ensureCleanupTrigger() {
  try {
    const exists = ScriptApp.getProjectTriggers()
      .some((t) => t.getHandlerFunction() === CLEANUP_HANDLER);
    if (!exists) {
      ScriptApp.newTrigger(CLEANUP_HANDLER).timeBased()
        .everyHours(ORPHAN_CLEANUP_INTERVAL_HOURS).create();
    }
  } catch (err) {
    // next daily purge (or setup run) retries
  }
}

// ---------------------------------------------------------------- polling

// The trigger lookup is a slow Apps Script call, so a recent
// successful check is remembered in a script property and a
// pending request skips the lookup until it expires. Deleting the
// trigger always clears the memo.
const POLL_TRIGGER_MEMO_KEY = 'POLL_TRIGGER_VERIFIED_AT';
const POLL_TRIGGER_MEMO_MS = 10 * 60 * 1000;

function syncPollingTrigger(hasPending) {
  if (hasPending) {
    const verifiedAt = Number(getProp(POLL_TRIGGER_MEMO_KEY) || 0);
    if (verifiedAt && Date.now() - verifiedAt < POLL_TRIGGER_MEMO_MS) return;
  }
  const triggers = ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === POLL_HANDLER);
  if (hasPending && triggers.length === 0) {
    ScriptApp.newTrigger(POLL_HANDLER).timeBased().everyMinutes(1).create();
  } else if (!hasPending) {
    triggers.forEach((t) => ScriptApp.deleteTrigger(t));
    PropertiesService.getScriptProperties().setProperty(POLL_TRIGGER_MEMO_KEY, '');
    return;
  }
  PropertiesService.getScriptProperties().setProperty(POLL_TRIGGER_MEMO_KEY, String(Date.now()));
}

function hasPendingRequests() {
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  return readColumn(sheet, REQUESTS_HEADERS, 'status').some((status) => status === 'pending');
}

// The requests reply collection still watches: pending ones, plus
// timed-out ones whose last outgoing message is no older than
// TIMEOUT_COLLECT_HOURS. The window is measured from
// last_activity_at, which a timeout transition leaves untouched,
// so a request already in timeout when this is deployed is covered
// as long as its last outgoing message is inside the window.
function isCollectableRequest(request, now) {
  if (request.status === 'pending') return true;
  const last = request.last_activity_at instanceof Date
    ? request.last_activity_at
    : new Date(request.last_activity_at);
  const ageMs = now.getTime() - last.getTime();
  if (request.status === 'timeout') {
    return ageMs <= TIMEOUT_COLLECT_HOURS * 60 * 60 * 1000;
  }
  // instinct may post an acknowledgement first and the answer
  // minutes later, so replied is not the end of collection.
  if (request.status === 'replied' && isSlackEngine(engineOf(request))) {
    return ageMs <= INSTINCT_COLLECT_HOURS * 60 * 60 * 1000;
  }
  return false;
}

// A replied instinct request is past its every-pass window once its
// last activity is older than INSTINCT_COLLECT_MINUTES.
function isWarmInstinctRequest(request, now) {
  if (request.status !== 'replied' || !isSlackEngine(engineOf(request))) return false;
  const last = request.last_activity_at instanceof Date
    ? request.last_activity_at
    : new Date(request.last_activity_at);
  return now.getTime() - last.getTime() > INSTINCT_COLLECT_MINUTES * 60 * 1000;
}

// A warm request collects at most once every
// INSTINCT_WARM_COLLECT_EVERY_MINUTES. The last collection time lives
// in the script cache (never in the sheet); a cache miss simply means
// "collect now".
function warmCollectDue(id, now) {
  const last = Number(CacheService.getScriptCache().get('instinct_collect:' + id) || 0);
  return !last || now.getTime() - last >= INSTINCT_WARM_COLLECT_EVERY_MINUTES * 60 * 1000;
}

function noteInstinctCollected(id, now) {
  CacheService.getScriptCache().put('instinct_collect:' + id, String(now.getTime()), 21600);
}

function hasCollectableRequests() {
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  const now = new Date();
  return readRows(sheet).some((r) => isCollectableRequest(r, now));
}

// ---------------------------------------------------------------- actions


// ------------------------------------------------------------- instinct

// The instinct engine talks to the instinct agent over Slack: the
// request is posted to its DM through Slack's official MCP server
// with the owner's user token, and the agent's thread replies are
// collected as assistant messages. Sending goes through MCP
// because a chat.postMessage post carries a bot_id and instinct
// ignores it; an MCP post carries no bot_id and instinct replies.
// The Slack thread ts is kept in the outgoing message's msg_id
// cell, so no schema change is needed. Both the token and the DM
// channel id live in script properties, never in code. The Slack
// app behind the token must have MCP server access enabled.
function slackToken() {
  const token = getProp('SLACK_USER_TOKEN');
  if (!token) throw new Error('SLACK_USER_TOKEN is not set');
  return token;
}

// Where a Slack engine posts: instinct to the agent's DM,
// muse-slack to the owner's private Muse request channel.
function duetSettings() {
  const channel = String(getProp('SLACK_DUET_CHANNEL_ID') || '').trim();
  const user = String(getProp('SLACK_DUET_REPLY_USER_ID') || '').trim();
  const otherChannels = ['SLACK_MUSE_CHANNEL_ID', 'SLACK_INSTINCT_CHANNEL_ID']
    .map((property) => String(getProp(property) || '').trim());
  if (!/^[CG][A-Z0-9]+$/.test(channel) || !/^[UW][A-Z0-9]+$/.test(user)
    || otherChannels.includes(channel) || !String(getProp('SLACK_USER_TOKEN') || '').trim()) return null;
  return { channel, user };
}

function requireDuetSettings() {
  const config = duetSettings();
  if (!config) throw new Error('Duet is not configured');
  return config;
}

function requireDuetChat(kind, app) {
  if (targetConversationApp(app) !== DEFAULT_APP) throw new Error('Duet is only available in /ai');
  if (kind != null && kind !== '' && kind !== 'chat') throw new Error('Duet supports chats only');
}

function validateDuetDestination(channel) {
  let conversation;
  try {
    conversation = slackCall('conversations.info', { channel }).channel;
  } catch {
    throw new Error('Duet destination could not be verified');
  }
  if (!conversation || conversation.id !== channel || conversation.name !== DUET_ENGINE
    || conversation.is_private !== true || conversation.is_archived === true) {
    throw new Error('Duet destination could not be verified');
  }
}

function slackChannelFor(engine) {
  if (engine === DUET_ENGINE) return requireDuetSettings().channel;
  const prop = engine === MUSE_SLACK_ENGINE
    ? 'SLACK_MUSE_CHANNEL_ID' : 'SLACK_INSTINCT_CHANNEL_ID';
  const channel = getProp(prop);
  if (!channel) throw new Error(prop + ' is not set');
  return channel;
}

function slackConfig(engine) {
  return { token: slackToken(), channel: slackChannelFor(engine) };
}

// The Slack user the token belongs to. auth.test is called once and
// the id is kept in the script properties (delete
// SLACK_OWNER_USER_ID there to resolve it again).
function slackOwnerUserId() {
  const saved = getProp('SLACK_OWNER_USER_ID');
  if (saved) return saved;
  const result = slackCall('auth.test', {});
  const id = result && typeof result.user_id === 'string' ? result.user_id : '';
  if (!id) throw new Error('Slack auth.test did not return a user_id');
  setProp('SLACK_OWNER_USER_ID', id);
  return id;
}

// Internal classification is never serialized into HTTP responses or logs.
const slackRateLimits = new WeakSet();

function slackRequestError(message, rateLimited) {
  const error = new Error(message);
  if (rateLimited) slackRateLimits.add(error);
  return error;
}

// Failure classification for slackCall logs. Fixed category words
// only: the log line carries the (internal, fixed) method name, the
// category, and the HTTP status / sanitized Slack error code when
// there is one. It never carries the token, the request params, the
// response body, or the raw exception message (any of which could
// embed secrets or message text). This is what lets a quota
// exhaustion day be told apart from Slack-side rate limiting or a
// plain transport failure after the fact (2026-12-27: every
// failure collapsed into 'Slack request failed').
const SLACK_FAILURE_CATEGORIES = [
  'urlfetch_quota_exceeded', 'slack_rate_limited', 'slack_http_error',
  'slack_api_error', 'slack_invalid_response', 'slack_transport_error',
];

function isUrlFetchQuotaError_(err) {
  const message = String((err && err.message) || err || '');
  // The quota exception is localized to the account language. The
  // Japanese wording (seen in production 2026-12-27) is
  // 「1 日にサービス urlfetch を実行した回数が多すぎます。」, which the
  // English patterns alone missed, so it logged as a transport error.
  return /service invoked too many times[^.]*urlfetch/i.test(message)
    || /urlfetch[^.]*(quota|limit exceeded|too many)/i.test(message)
    || /(quota|limit exceeded)[^.]*urlfetch/i.test(message)
    || (/urlfetch/i.test(message)
      && /(多すぎ|上限|割り当て|回数)/.test(message));
}

function logSlackCallFailure_(method, category, status, code) {
  if (!SLACK_FAILURE_CATEGORIES.includes(category)) return;
  const safeMethod = /^[a-z]+\.[a-zA-Z]+$/.test(String(method || '')) ? method : 'unknown';
  const safeCode = /^[a-z0-9_]{1,64}$/.test(String(code || '')) ? code : '';
  try {
    Logger.log({
      message: 'ai_slack_call_failed ' + safeMethod + ' ' + category
        + (status ? ' status=' + status : '') + (safeCode ? ' code=' + safeCode : ''),
      method: safeMethod, category,
      ...(status ? { status } : {}), ...(safeCode ? { code: safeCode } : {}),
    });
  } catch { /* logging must not affect the request */ }
}

function slackCall(method, params) {
  const token = slackToken();
  let result;
  let status;
  let stage = 'fetch';
  try {
    const response = meteredFetch_(SLACK_API_BASE + method, {
      method: 'post',
      contentType: 'application/x-www-form-urlencoded',
      headers: { Authorization: 'Bearer ' + token },
      payload: params,
      muteHttpExceptions: true,
    });
    status = response.getResponseCode();
    if (status !== 200) throw new Error();
    stage = 'parse';
    result = JSON.parse(response.getContentText());
  } catch (err) {
    // Do not show the token or the remote response in the logs.
    const category = isUrlFetchQuotaError_(err)
      ? 'urlfetch_quota_exceeded'
      : status === 429 ? 'slack_rate_limited'
        : stage === 'parse' ? 'slack_invalid_response'
          : status ? 'slack_http_error' : 'slack_transport_error';
    logSlackCallFailure_(method, category, status, '');
    throw slackRequestError('Slack request failed',
      status === 429 || category === 'urlfetch_quota_exceeded');
  }
  if (!result || result.ok !== true) {
    const code = result && typeof result.error === 'string' ? result.error : 'unknown';
    logSlackCallFailure_(method,
      code === 'ratelimited' ? 'slack_rate_limited' : 'slack_api_error', status, code);
    throw slackRequestError('Slack request failed: ' + code, code === 'ratelimited');
  }
  return result;
}

// The MCP endpoint answers JSON-RPC, either as a plain JSON body
// or as server-sent events with one data: line per message.
function parseSlackMcpBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    const dataLines = String(body).split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line && line !== '[DONE]');
    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // keep looking at earlier events
      }
    }
    return null;
  }
}

// Finds the posted message's ts in an MCP tools/call result. The
// slack_send_message result carries it as message_ts inside a JSON
// text content item (message_context.message_ts in practice), and
// the message_link in the same text embeds it as p<seconds><micros>.
function slackMcpMessageTs(result) {
  const texts = [];
  const walk = (value) => {
    if (!value || typeof value !== 'object') return null;
    if (typeof value.message_ts === 'string' && value.message_ts) {
      return value.message_ts;
    }
    if (typeof value.text === 'string') texts.push(value.text);
    const values = Array.isArray(value) ? value : Object.values(value);
    for (const v of values) {
      const found = walk(v);
      if (found) return found;
    }
    return null;
  };
  const direct = walk(result);
  if (direct) return direct;
  for (const text of texts) {
    try {
      const found = walk(JSON.parse(text));
      if (found) return found;
    } catch {
      // not JSON text; fall through to the link form below
    }
    const link = text.match(/\/p(\d{10})(\d{6})\b/);
    if (link) return link[1] + '.' + link[2];
  }
  return '';
}

function postToSlack(engine, text, threadTs) {
  const { token, channel } = slackConfig(engine);
  if (engine === DUET_ENGINE) {
    // The reply marker is reserved so our outgoing posts cannot look like
    // Duet replies even before their Slack timestamps are stored.
    if (text.startsWith(DUET_REPLY_PREFIX)) throw new Error('Duet reply marker is reserved');
    validateDuetDestination(channel);
  }
  const args = { channel_id: channel, message: text };
  if (threadTs) args.thread_ts = threadTs;
  let parsed;
  let status;
  try {
    const response = meteredFetch_(SLACK_MCP_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
      },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slack_send_message', arguments: args },
      }),
      muteHttpExceptions: true,
    });
    status = response.getResponseCode();
    parsed = parseSlackMcpBody(response.getContentText());
  } catch {
    // Do not show the token or the remote response in the logs.
    throw slackRequestError('Slack MCP request failed', status === 429);
  }
  if (status !== 200 || !parsed || parsed.error || !parsed.result || parsed.result.isError) {
    const detail = parsed && parsed.error && typeof parsed.error.message === 'string'
      ? parsed.error.message
      : '';
    throw slackRequestError(
      'Slack MCP request failed' + (detail && engine !== DUET_ENGINE ? ': ' + detail : ''),
      status === 429 || parsed?.error?.data?.error === 'ratelimited'
        || parsed?.result?.structuredContent?.error === 'ratelimited',
    );
  }
  const ts = slackMcpMessageTs(parsed.result);
  if (!ts || (engine === DUET_ENGINE && !/^\d+\.\d{6}$/.test(ts))) {
    throw new Error('Slack MCP request failed: no ts');
  }
  return ts;
}

// The Slack ts values of this conversation's outgoing messages:
// the first is the thread root instinct replies in, the rest are
// follow-ups posted into the same thread. Collection skips all of
// them, so the owner's own posts never come back as replies.
function slackOutTs(id, messageRows) {
  const rows = messageRows || loadMessageRows();
  return rows
    .filter((m) => m.id === id && m.direction === 'out' && m.msg_id)
    .map((m) => String(m.msg_id));
}

// Rows stored before msg_id was written as text hold the Slack
// ts as a truncated float, which Slack rejects as
// thread_not_found. Recover the real root ts from the DM history
// (same whole-second part, same opening text) and repair the
// stored cell so later collection and follow-ups work.
function recoverInstinctRootTs(request, storedTs) {
  const channel = slackChannelFor(engineOf(request));
  const sheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  const outRow = readRows(sheet)
    .find((m) => m.id === request.id && m.direction === 'out' && m.msg_id);
  if (!outRow) return '';
  const history = slackCall('conversations.history', { channel, limit: '100' });
  const second = String(storedTs).split('.')[0];
  const found = (Array.isArray(history.messages) ? history.messages : [])
    .find((m) => m && typeof m.ts === 'string'
      && m.ts.split('.')[0] === second
      && String(m.text || '').startsWith(String(outRow.text || '')));
  if (!found) return '';
  const cell = sheet.getRange(outRow._row, MESSAGES_HEADERS.indexOf('msg_id') + 1);
  cell.setNumberFormat('@');
  cell.setValue(found.ts);
  return found.ts;
}

// The round a collected reply belongs to: the round of the newest
// outgoing message posted at or before the reply. Stamping every
// reply with the request's current round (the old behaviour) filed a
// slow reply to question N under round N+1 whenever the owner had
// already sent N+1, so the app showed it after the newer question.
function replyRoundFor(request, replyTs, messageRows) {
  const ts = Number(replyTs);
  let round = 0;
  (messageRows || loadMessageRows())
    .filter((m) => m.id === request.id && m.direction === 'out' && m.msg_id)
    .forEach((m) => {
      const outTs = Number(m.msg_id);
      if (Number.isFinite(outTs) && Number.isFinite(ts) && outTs <= ts) {
        round = Math.max(round, Number(m.round || 1));
      }
    });
  return round || Number(request.round || 1);
}

// The reply text a Slack thread message carries for this engine,
// or null when the message is not a reply at all. instinct replies
// come from the agent's own user, so anything not written by the
// owner counts. Muse's muse-slack replies are posted under the
// owner's own account, so only the marker prefix counts (the
// owner's own follow-ups typed in Slack have no marker and are
// never mistaken for replies); the marker is stripped.
function slackReplyText(engine, m, ownerId, duetUser) {
  const text = String((m && m.text) || '');
  if (engine === DUET_ENGINE) {
    if (!duetUser || !m || m.user !== duetUser || !text.startsWith(DUET_REPLY_PREFIX)) return null;
    const reply = text.slice(DUET_REPLY_PREFIX.length).replace(/^[ \t]+/, '');
    return reply.trim() ? reply : null;
  }
  if (engine === MUSE_SLACK_ENGINE) {
    if (!text.startsWith(MUSE_SLACK_REPLY_PREFIX)) return null;
    return text.slice(MUSE_SLACK_REPLY_PREFIX.length).replace(/^[ \t]+/, '');
  }
  if (m && m.user && m.user === ownerId) return null;
  return text;
}

// Collects a Slack engine's thread replies for one request.
// Returns true when at least one new reply was stored.
function collectSlackReplies(request, seen, messageRows) {
  const engine = engineOf(request);
  const outTs = slackOutTs(request.id, messageRows);
  if (outTs.length === 0) return false;
  const duet = engine === DUET_ENGINE ? requireDuetSettings() : null;
  const channel = duet ? duet.channel : slackChannelFor(engine);
  if (duet) {
    if (!/^\d+\.\d{6}$/.test(outTs[0]) || kindOf(request) !== 'chat'
      || appOf(request) !== DEFAULT_APP) return false;
    validateDuetDestination(channel);
  }
  // Fail closed: without a verified owner id we cannot tell the
  // owner's own posts from real replies, so collect nothing this
  // pass. The error marks the request and the next pass retries, so
  // a temporary auth.test outage delays replies instead of dropping
  // them or re-ingesting the owner's own messages.
  let ownerId;
  try {
    if (!duet) ownerId = slackOwnerUserId();
  } catch (err) {
    throw new Error('Slack owner identity check failed: ' + ((err && err.message) || err));
  }
  let result;
  try {
    result = slackCall('conversations.replies', {
      channel, ts: outTs[0], limit: '100',
    });
  } catch (err) {
    // Duet only accepts exact stored thread timestamps. Never search
    // channel history for another possible match.
    if (duet) throw new Error('Duet thread could not be read');
    if (!String(err && err.message).includes('thread_not_found')) throw err;
    const rootTs = recoverInstinctRootTs(request, outTs[0]);
    if (!rootTs) throw err;
    outTs[0] = rootTs;
    result = slackCall('conversations.replies', {
      channel, ts: rootTs, limit: '100',
    });
  }
  if (duet && (result.channel != null && result.channel !== channel)) return false;
  // The backfill lookup reuses the caller's shared sheet snapshot
  // when there is one, so collecting many requests in one pass does
  // not re-read the messages sheet once per request.
  const storedByTs = {};
  (messageRows || loadMessageRows())
    .filter((m) => m.id === request.id && m.direction === 'in' && m.msg_id)
    .forEach((m) => { storedByTs[String(m.msg_id)] = m; });
  let gotReply = false;
  (Array.isArray(result.messages) ? result.messages : []).forEach((m) => {
    if (!m || typeof m.ts !== 'string') return;
    if (outTs.indexOf(m.ts) >= 0) return;
    if (m.subtype && m.subtype !== 'file_share') return;
    // A message the owner wrote himself — typed in Slack directly, or
    // posted from /ai a moment before its sheet row landed — is not
    // an incoming reply (slackReplyText decides per engine).
    if (duet && (m.thread_ts !== outTs[0]
      || (m.channel != null && m.channel !== channel)
      || (m.channel_id != null && m.channel_id !== channel)
      || !/^\d+\.\d{6}$/.test(m.ts)
      || Number(m.ts) <= Number(outTs[0]))) return;
    const text = slackReplyText(engine, m, ownerId, duet && duet.user);
    if (text === null) return;
    const files = Array.isArray(m.files) ? m.files : [];
    if (seen.has(m.ts)) {
      // Replies collected before Slack images were imported have
      // no attachments stored; backfill them on a later collect.
      const stored = storedByTs[m.ts];
      if (stored && files.length && parseAttachments(stored.attachments).length === 0) {
        const attachments = saveSlackImageAttachments(files);
        if (attachments.length) {
          getSheet(MESSAGES_SHEET, MESSAGES_HEADERS)
            .getRange(stored._row, MESSAGES_HEADERS.indexOf('attachments') + 1)
            .setValue(JSON.stringify(attachments));
          stored.attachments = JSON.stringify(attachments);
          gotReply = true;
        }
      }
      return;
    }
    if (!text.trim() && files.length === 0) return;
    seen.add(m.ts);
    const round = replyRoundFor(request, m.ts, messageRows);
    const at = new Date(Number(m.ts) * 1000);
    const attachments = saveSlackImageAttachments(files);
    appendMessage(request.id, round, 'in', text, at, m.ts, attachments);
    // Keep the caller's snapshot current so a read that collected
    // replies can answer from it without re-reading the sheet.
    if (messageRows) {
      messageRows.push({
        id: request.id, round, direction: 'in', text,
        at: at.toISOString(), msg_id: m.ts,
        attachments: attachments && attachments.length ? JSON.stringify(attachments) : '',
      });
    }
    gotReply = true;
  });
  return gotReply;
}

function collectInstinctReplies(request, seen, messageRows) {
  return collectSlackReplies(request, seen, messageRows);
}

// Best-effort collection when a Slack conversation is read, so
// opening it shows the latest thread replies even after the
// polling window has closed. Failures (Slack not configured yet,
// network) leave the stored state untouched.
// Returns { request, messageRows } when collection ran, so the
// caller can answer from that snapshot instead of re-reading both
// sheets; null when it did not run (lock busy, not instinct, or a
// failure), in which case the caller reads stored state itself.
function collectSlackOnRead(id, app) {
  // 直近で収集済みなら今回は保存済みの状態をそのまま返す
  // (呼び出し側は null を受けるとシートの内容で応答する)。
  // キャッシュが読めない環境では従来どおり毎回収集を試みる。
  try {
    const lastCollect = Number(CacheService.getScriptCache().get('instinct_collect:' + id) || 0);
    if (lastCollect && Date.now() - lastCollect < ON_READ_COLLECT_MIN_INTERVAL_MS) return null;
  } catch (ignored) {
    // キャッシュなしで続行するだけ。
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return null;
  try {
    const { sheet, request } = findRequest(id);
    if (!request || !isSlackEngine(engineOf(request))) return null;
    if (engineOf(request) === DUET_ENGINE && targetConversationApp(app) !== DEFAULT_APP) return null;
    const messageRows = loadMessageRows();
    const seen = collectedMsgIds(id, messageRows);
    noteInstinctCollected(id, new Date());
    if (collectSlackReplies(request, seen, messageRows)) {
      const now = new Date().toISOString();
      updateRequest(sheet, request, {
        status: 'replied', last_activity_at: now,
      });
      request.status = 'replied';
      request.last_activity_at = now;
      syncPollingTrigger(true);
    }
    return { request, messageRows };
  } catch (err) {
    // read stays available with whatever is already stored; the
    // error is logged (message only, never tokens or payloads)
    console.error('collectSlackOnRead failed: ' + errorMessage(err));
    return null;
  } finally {
    lock.releaseLock();
  }
}

function checkDailyAskLimit(sheet) {
  const today = Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd');
  const todaysCount = readColumn(sheet, REQUESTS_HEADERS, 'created_at').filter((value) => {
    const created = value instanceof Date ? value : new Date(value);
    return Utilities.formatDate(created, TIME_ZONE, 'yyyy-MM-dd') === today;
  }).length;
  if (todaysCount >= DAILY_ASK_LIMIT) throw new Error('daily ask limit reached');
}

// Best-effort mail nudge for muse-slack sends: Muse's mailbox
// notices new mail as it arrives, so a short "check #muse" mail
// can beat the periodic Slack check. Slack stays the source of
// truth (the request text is not included), and a mail failure
// never fails the request itself.
function notifyClaudeSlackByMail(id, isNew) {
  try {
    const sent = gmailBridgeCall('bridge_send', {
      id: 'muse-slack-notify',
      round: 1,
      to: getMuseEmail(),
      subject: 'zegs.slack.com の #muse に未返信のリクエストがあります',
      message: 'zegs.slack.com の #muse を確認の上、未返信のスレッドに確実に返信してください。\n'
        + (isNew ? '新しいリクエストです。' : '会話の続きです。')
        + '\n会話ID: ' + id,
    });
    if (!sent.ok || sent.sent !== true) throw new Error('Gmail bridge could not send the notification');
  } catch (err) {
    console.error('notifyClaudeSlackByMail failed: ' + errorMessage(err));
  }
}

// Best-effort wake-up for Duet: the checker on the owner's home
// server only runs when its notify URL (DUET_NOTIFY_URL property,
// never in code) is fetched. Slack stays the source of truth and a
// notify failure never fails the request itself.
function notifyDuet() {
  try {
    const url = String(getProp('DUET_NOTIFY_URL') || '').trim();
    if (!/^https:\/\//.test(url)) return;
    const token = String(getProp('DUET_NOTIFY_TOKEN') || '').trim();
    meteredFetch_(url, {
      method: 'get',
      muteHttpExceptions: true,
      headers: token ? { 'X-Api-Token': token } : {},
    });
  } catch (err) {
    console.error('notifyDuet failed: ' + errorMessage(err));
  }
}

function doSlackAsk(engine, text, kind, attachments) {
  if (engine === DUET_ENGINE) requireDuetChat(kind);
  const sent = textWithAttachmentLinks(text, attachments);
  if (sent.length > INSTINCT_MAX_PROMPT_LENGTH) throw new Error('prompt is too long');
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  checkDailyAskLimit(sheet);
  const ts = postToSlack(engine, sent, '');
  const now = new Date();
  const id = Utilities.getUuid();
  sheet.appendRow([id, now.toISOString(), 'pending', 1, now.toISOString(), '', engine, DEFAULT_APP, normalizeKind(kind)]);
  appendMessage(id, 1, 'out', text, now, ts, attachments);
  syncPollingTrigger(true);
  if (engine === MUSE_SLACK_ENGINE) notifyClaudeSlackByMail(id, true);
  if (engine === DUET_ENGINE) notifyDuet();
  return { ok: true, id, status: 'pending', round: 1, engine };
}

function doInstinctAsk(text, kind, attachments) {
  return doSlackAsk('instinct', text, kind, attachments);
}

function doSlackAnswer(sheet, request, body, attachments) {
  const engine = engineOf(request);
  const sent = textWithAttachmentLinks(body, attachments);
  if (sent.length > INSTINCT_MAX_PROMPT_LENGTH) throw new Error('text is too long');
  const outTs = slackOutTs(request.id);
  if (engine === DUET_ENGINE) {
    requireDuetChat(request.kind, appOf(request));
    if (!outTs.length || !/^\d+\.\d{6}$/.test(outTs[0])) throw new Error('Duet thread is unavailable');
  }
  const ts = postToSlack(engine, sent, outTs.length ? outTs[0] : '');
  const now = new Date();
  const round = Number(request.round || 1) + 1;
  updateRequest(sheet, request, { status: 'pending', round, last_activity_at: now.toISOString() });
  appendMessage(request.id, round, 'out', body, now, ts, attachments);
  syncPollingTrigger(true);
  if (engine === MUSE_SLACK_ENGINE) notifyClaudeSlackByMail(request.id, false);
  if (engine === DUET_ENGINE) notifyDuet();
  return { ok: true, id: request.id, status: 'pending', round, engine };
}

function doInstinctAnswer(sheet, request, body, attachments) {
  return doSlackAnswer(sheet, request, body, attachments);
}

function doAsk(prompt, engine, model, kind, attachmentList, app) {
  if (engine === DUET_ENGINE) {
    requireDuetChat(kind, app);
    requireDuetSettings();
  }
  const text = String(prompt || '').trim();
  if (!text) throw new Error('prompt is empty');
  if (engine === 'groq') {
    if (attachmentList && attachmentList.length) throw new Error('attachments are not supported for groq');
    return doGroqAsk(text, model, kind);
  }
  const attachments = resolveOutgoingAttachments(attachmentList);
  checkVideoCount(attachments);
  if (isSlackEngine(engine)) return doSlackAsk(engine, text, kind, attachments);
  const wire = textWithAttachmentLinks(text, attachments);
  if (wire.length > MAX_PROMPT_LENGTH) throw new Error('prompt is too long');

  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  checkDailyAskLimit(sheet);

  const now = new Date();
  const id = Utilities.getUuid();
  const sent = gmailBridgeCall('bridge_send', {
    id, round: 1, to: getMuseEmail(), subject: subjectFor(id, text), message: wire,
  });
  if (!sent.ok || sent.sent !== true) throw new Error('Gmail bridge could not send the request');
  sheet.appendRow([id, now.toISOString(), 'pending', 1, now.toISOString(), '', 'muse', DEFAULT_APP, normalizeKind(kind)]);
  appendMessage(id, 1, 'out', text, now, '', attachments);
  syncPollingTrigger(true);
  return { ok: true, id, status: 'pending' };
}

// A Groq conversation is answered on the spot: the Groq call runs
// BEFORE anything is stored, so a failed call leaves no rows behind.
// The exchange is then written to the same sheets as a Muse
// conversation, already in the replied state. The response carries
// the answer itself, so the front can show it without a second
// round trip to the result action (which stays as the fallback).
function doGroqAsk(text, model, kind) {
  if (text.length > GROQ_MAX_PROMPT_LENGTH) throw new Error('prompt is too long');
  const result = fetchGroqCompletion([{ role: 'user', content: text }], model);
  if (result.status !== 'success') throw new Error(result.content);
  const id = storeGroqExchange(text, result.content, DEFAULT_APP, kind);
  return { ok: true, id, status: 'replied', round: 1, engine: 'groq', answer: result.content };
}

// Writes one completed Groq exchange (a prompt and its answer) as
// a new conversation in the replied state and returns its id. The
// storage format is shared by doGroqAsk (the answer comes from the
// Groq call made here) and doRegister (the client called Groq
// itself and reports the exchange), so both look the same in the
// list and the history.
function storeGroqExchange(text, answerText, app, kind) {
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  const now = new Date();
  const id = Utilities.getUuid();
  sheet.appendRow([id, now.toISOString(), 'replied', 1, now.toISOString(), '', 'groq', app, normalizeKind(kind)]);
  appendMessage(id, 1, 'out', text, now, '');
  appendMessage(id, 1, 'in', answerText, new Date(), '');
  return id;
}

// Appends one completed Groq exchange as the next round of an
// existing Groq conversation and returns the new round number.
function appendGroqExchange(sheet, request, text, answerText) {
  const now = new Date();
  const round = Number(request.round || 1) + 1;
  appendMessage(request.id, round, 'out', text, now, '');
  appendMessage(request.id, round, 'in', answerText, new Date(), '');
  updateRequest(sheet, request, { status: 'replied', round, last_activity_at: now.toISOString() });
  return round;
}

// Hands the owner's Groq API key to a logged-in client, so the
// front can call Groq directly (and register the result through
// doRegister) instead of waiting on a server-side round trip. The
// doPost dispatch gates this on a live web session only: the shared
// API token must not be enough to pull the key out.
function doGroqKey() {
  const apiKey = getProp('GROQ_API_KEY');
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  return { ok: true, apiKey };
}

// Registers a Groq exchange the client completed itself. Without
// an id it becomes a new conversation (the translate panel's
// shape); with the id of an existing Groq conversation the pair is
// appended as its next round, so the stored messages keep stacking
// in order (the client resends the history to Groq itself and
// passes only the newest exchange here). The model is accepted for
// symmetry with ask but, as there, is not stored. The caller may
// name its app (default: the web front's); the value is recorded
// on the request, and list / result keep each app's conversations
// separate. Appending to an existing conversation keeps that
// conversation's app; naming a different one is refused. A kind
// named for a new conversation is recorded the same way as in
// ask; appending keeps the conversation's own kind.
function doRegister(body) {
  const engine = body.engine || 'groq';
  if (engine !== 'groq') throw new Error('register only supports groq conversations');
  const text = String(body.prompt || '').trim();
  if (!text) throw new Error('prompt is empty');
  if (text.length > GROQ_MAX_PROMPT_LENGTH) throw new Error('prompt is too long');
  const answerText = String(body.answer || '');
  if (!answerText.trim()) throw new Error('answer is empty');
  const namedApp = body.app == null ? '' : String(body.app).trim();
  if (namedApp && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(namedApp)) {
    throw new Error('app is invalid');
  }
  if (!body.id) {
    const app = namedApp || DEFAULT_APP;
    const id = storeGroqExchange(text, answerText, app, body.kind);
    return { ok: true, id, status: 'replied', round: 1, engine: 'groq', app };
  }
  const { sheet, request } = findRequest(body.id);
  if (!request) throw new Error('request not found');
  if (engineOf(request) !== 'groq') throw new Error('not a groq conversation');
  const app = appOf(request);
  if (namedApp && namedApp !== app) throw new Error('app does not match the conversation');
  const round = appendGroqExchange(sheet, request, text, answerText);
  return { ok: true, id: request.id, status: 'replied', round, engine: 'groq', app };
}

// A follow-up on a Groq conversation: Groq itself is stateless, so
// the stored history is resent as the messages array with the new
// text appended. As with doGroqAsk, the call runs first and nothing
// is stored when it fails.
function doGroqAnswer(sheet, request, body, model) {
  if (body.length > GROQ_MAX_PROMPT_LENGTH) throw new Error('text is too long');
  const history = readMessages(request.id).map((m) => ({
    role: m.direction === 'out' ? 'user' : 'assistant',
    content: String(m.text || ''),
  }));
  history.push({ role: 'user', content: body });
  const result = fetchGroqCompletion(history, model);
  if (result.status !== 'success') throw new Error(result.content);
  const round = appendGroqExchange(sheet, request, body, result.content);
  return { ok: true, id: request.id, status: 'replied', round, engine: 'groq' };
}

function doAnswer(id, text, model, attachmentList, context = {}) {
  const body = String(text || '').trim();
  if (!body) throw new Error('text is empty');
  const { sheet, request } = findRequest(id);
  if (!request) throw new Error('request not found');
  const engine = engineOf(request);
  if (context.engine === DUET_ENGINE && engine !== DUET_ENGINE) {
    throw new Error('Duet conversation not found');
  }
  if (engine === DUET_ENGINE) {
    if (context.engine && context.engine !== DUET_ENGINE) throw new Error('Duet conversation not found');
    requireDuetChat(context.kind, context.app);
    requireDuetChat(request.kind, appOf(request));
    requireDuetSettings();
  }
  if (engineOf(request) === 'groq') {
    if (attachmentList && attachmentList.length) throw new Error('attachments are not supported for groq');
    return doGroqAnswer(sheet, request, body, model);
  }
  const attachments = resolveOutgoingAttachments(attachmentList);
  checkVideoCount(attachments);
  if (isSlackEngine(engineOf(request))) return doSlackAnswer(sheet, request, body, attachments);
  const wire = textWithAttachmentLinks(body, attachments);
  if (wire.length > MAX_PROMPT_LENGTH) throw new Error('text is too long');
  const round = Number(request.round || 1) + 1;
  // The bridge replies to Muse's newest message when one exists
  // and falls back to a new addressed mail otherwise, then marks
  // the threads read and archived.
  const firstOut = readMessages(id).find((m) => m.direction === 'out');
  const baseSubject = firstOut ? subjectFor(id, firstOut.text) : subjectTagOf(id);
  const sent = gmailBridgeCall('bridge_reply', {
    id, round, museEmail: getMuseEmail(), subject: 'Re: ' + baseSubject, message: wire,
  });
  if (!sent.ok || sent.sent !== true) {
    throw new Error(sent.error === 'thread_not_found' ? 'mail thread not found' : 'Gmail bridge could not send the answer');
  }
  const now = new Date();
  updateRequest(sheet, request, { status: 'pending', round, last_activity_at: now.toISOString() });
  appendMessage(id, round, 'out', body, now, '', attachments);
  syncPollingTrigger(true);
  return { ok: true, id, status: 'pending', round };
}

// collect=false (the app's fast first read) skips the Slack
// round trip so a stored conversation opens at sheet speed; the
// app then reads again without it to pick up fresh replies.
function doResult(id, app, collect) {
  const collected = (collect !== false && String(collect) !== '0' && String(collect) !== 'false')
    ? collectSlackOnRead(id, app)
    : null;
  const request = collected ? collected.request : findRequest(id).request;
  if (!request) throw new Error('request not found');
  // A conversation is only visible to its own app; without an app
  // parameter the caller is the web front, which sees its own
  // ('ai') conversations and the pre-app legacy rows.
  if (appOf(request) !== targetConversationApp(app)) throw new Error('request not found');
  // The detail opens whatever the kind: kind only decides which
  // list a conversation appears in.
  const messages = collected ? formatMessages(collected.messageRows, id) : readMessages(id);
  return projectConversationDetail(request, messages);
}

// The read model sees snapshots only; the handlers own Sheets access.
function doList(app, kind, groupSession = false) {
  const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  const messages = loadMessageRows();
  const requests = projectConversationList(readRows(sheet), messages, app, kind);
  const duet = targetConversationApp(app) === DEFAULT_APP
    && (kind == null || kind === '' || kind === 'chat') && duetSettings();
  const capabilities = {};
  if (duet) capabilities.duet = true;
  let merged = requests;
  if (groupSession && targetConversationApp(app) === DEFAULT_APP
    && (kind == null || kind === '' || kind === 'chat') && groupCapability()) {
    capabilities.groupChat = true;
    // Group conversations are one kind of request: they ride in the
    // same list (engine 'group'), newest activity first, same cap.
    merged = [...requests, ...groupRequestRows()]
      .sort((a, b) => String(b.last_activity_at).localeCompare(String(a.last_activity_at)))
      .slice(0, LIST_LIMIT);
  }
  return { ok: true, requests: merged, ...(Object.keys(capabilities).length ? { capabilities } : {}) };
}

function doSearch(q, app, kind) {
  // Reject invalid searches before opening either Sheet.
  const needle = normalizeConversationSearch(q);
  const messages = loadMessageRows();
  const requests = readRows(getSheet(REQUESTS_SHEET, REQUESTS_HEADERS));
  return { ok: true, requests: projectConversationSearch(requests, messages, needle, app, kind) };
}

function doRename(id, title) {
  const name = String(title == null ? '' : title).trim();
  if (name.length > MAX_TITLE_LENGTH) throw new Error('title is too long');
  const { sheet, request } = findRequest(id);
  if (!request) throw new Error('request not found');
  // Renaming is not activity: last_activity_at is left untouched.
  updateRequest(sheet, request, { title: name });
  return { ok: true, id: request.id, title: name };
}

// The owner opened the conversation: its replies up to now are read.
// The RSS feed stops listing Instinct replies once they are read.
// Not activity: last_activity_at is left untouched.
function doMarkRead(id) {
  const { sheet, request } = findRequest(id);
  if (!request) throw new Error('request not found');
  const at = new Date().toISOString();
  updateRequest(sheet, request, { read_at: at });
  return { ok: true, id: request.id, read_at: at };
}

function doDeleteRequest(id) {
  const { sheet, request } = findRequest(id);
  if (!request) {
    // A group conversation deletes through the same action as a
    // normal request (tombstone; the Slack thread stays).
    try {
      doGroupAction({ action: 'group_delete', groupId: id });
      return { ok: true, id };
    } catch { throw new Error('request not found'); }
  }
  const messagesSheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  const messageRows = readRows(messagesSheet).filter((m) => m.id === id);
  // The conversation's imported attachment files go to the Drive
  // trash together with the rows; the mail thread itself is kept.
  messageRows.forEach((m) => trashAttachmentFiles(parseAttachments(m.attachments)));
  messageRows
    .map((m) => m._row)
    .sort((a, b) => b - a)
    .forEach((row) => messagesSheet.deleteRow(row));
  sheet.deleteRow(request._row);
  syncPollingTrigger(hasCollectableRequests());
  return { ok: true, id: request.id };
}

// Bulk delete: every conversation of one app and kind, with its
// messages and imported attachment files. The front end's list is
// capped at LIST_LIMIT rows, so a per-id "delete all" driven from
// the screen can never reach older rows and they come back on the
// next load; this action removes the whole kind server-side in one
// call and reports how many conversations went away. Locked so a
// concurrent collect/ask cannot interleave with the row deletes;
// rows come out from the bottom so row numbers stay valid.
function doDeleteAll(app, kind) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('delete busy');
  try {
    const target = targetConversationApp(app);
    const wanted = normalizeKind(kind);
    const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
    const messagesSheet = getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
    const requests = readRows(sheet);
    const messageRows = readRows(messagesSheet);
    // The same first-outgoing map the read model builds, so pre-kind
    // rows classify by the translate marker exactly as in list.
    const firstOutgoing = new Map();
    messageRows.forEach((m) => {
      if (m.direction === 'out' && !firstOutgoing.has(m.id)) {
        firstOutgoing.set(m.id, String(m.text || ''));
      }
    });
    const doomed = requests.filter(
      (r) => appOf(r) === target && kindOf(r, firstOutgoing.get(r.id)) === wanted,
    );
    // Group conversations sit in the same chat list, so a chat
    // delete-all tombstones them too (Slack threads stay).
    const doomedGroups = wanted === DEFAULT_KIND && target === DEFAULT_APP
      ? tombstoneAllGroups() : 0;
    if (doomed.length === 0) return { ok: true, kind: wanted, deleted: doomedGroups };
    const doomedIds = new Set(doomed.map((r) => r.id));
    const doomedMessages = messageRows.filter((m) => doomedIds.has(m.id));
    doomedMessages.forEach((m) => trashAttachmentFiles(parseAttachments(m.attachments)));
    doomedMessages
      .map((m) => m._row)
      .sort((a, b) => b - a)
      .forEach((row) => messagesSheet.deleteRow(row));
    doomed
      .map((r) => r._row)
      .sort((a, b) => b - a)
      .forEach((row) => sheet.deleteRow(row));
    syncPollingTrigger(hasCollectableRequests());
    return { ok: true, kind: wanted, deleted: doomed.length + doomedGroups };
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- rss

// Group reply bodies live in the Slack group thread, not in the
// record sheet, so fetch the relayed texts for the newest group
// replies. A Slack failure only drops the body text, never the
// whole feed.
function groupRssItems() {
  const settings = groupConfig();
  if (!settings) return [];
  let records;
  try { records = groupRecordRows(); } catch { return []; }
  const roots = new Map(records
    .filter((r) => r.kind === 'root' && r.channel === settings.channel && r.ts && !r.deleted)
    .map((r) => [r.id, r]));
  const wanted = records
    .filter((r) => r.kind === 'reply' && r.ts && r.state !== 'receipt' && roots.has(r.groupId))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 20);
  const texts = new Map();
  const byGroup = new Map();
  wanted.forEach((r) => {
    if (!byGroup.has(r.groupId)) byGroup.set(r.groupId, new Set());
    byGroup.get(r.groupId).add(r.ts);
  });
  byGroup.forEach((tsSet, groupId) => {
    const root = roots.get(groupId);
    let cursor = '';
    try {
      for (let page = 0; page < 10 && tsSet.size; page++) {
        const result = slackCall('conversations.replies', {
          channel: settings.channel, ts: root.ts, limit: '50',
          ...(cursor ? { cursor } : {}),
        });
        (result.messages || []).forEach((m) => {
          if (tsSet.has(m.ts)) { texts.set(m.ts, String(m.text || '')); tsSet.delete(m.ts); }
        });
        cursor = result.response_metadata?.next_cursor || '';
        if (!cursor) break;
      }
    } catch { /* body text only; the item still appears */ }
  });
  return projectGroupRss(
    records.filter((r) => r.kind !== 'root' || r.channel === settings.channel),
    texts,
  );
}

function doRss() {
  const rows = loadMessageRows();
  const requests = readRows(getSheet(REQUESTS_SHEET, REQUESTS_HEADERS));
  const items = projectConversationRss(requests, rows, Date.now(), groupRssItems());
  const output = ContentService.createTextOutput(buildRssXml(items));
  output.setMimeType(ContentService.MimeType.XML);
  return output;
}

// ---------------------------------------------------------------- collect

function errorMessage(err) {
  return String(err && err.message ? err.message : err).slice(0, 200);
}

export function collectReplies() {
  try { return collectReplies_(); } finally { flushUrlFetchCountOnExit_(); }
}
function collectReplies_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const sheet = getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
    const requests = readRows(sheet);
    const now = new Date();
    let anyCollectable = false;
    const messageRows = loadMessageRows();

    requests.forEach((request) => {
      if (!isCollectableRequest(request, now)) return;
      // One failing request must not stop the others; it stays
      // collectable and is retried on the next pass.
      try {
      const seen = collectedMsgIds(request.id, messageRows);
      let gotReply = false;
      if (isSlackEngine(engineOf(request))) {
        // Past the every-pass window a replied request collects only
        // once every INSTINCT_WARM_COLLECT_EVERY_MINUTES; it stays
        // collectable, so the trigger bookkeeping below still runs.
        if (!isWarmInstinctRequest(request, now) || warmCollectDue(request.id, now)) {
          gotReply = collectSlackReplies(request, seen, messageRows);
          noteInstinctCollected(request.id, now);
        }
      } else {
      const result = gmailBridgeCall('bridge_replies', {
        id: request.id, round: Number(request.round || 1), museEmail: getMuseEmail(), seen: [...seen],
      });
      if (!result.ok || !Array.isArray(result.replies)) {
        throw new Error('Gmail bridge could not collect replies');
      }
      result.replies.forEach((reply) => {
        if (!reply || typeof reply.id !== 'string' || seen.has(reply.id)) return;
        seen.add(reply.id);
        const attachments = saveTransferredAttachments(reply.attachments);
        appendMessage(request.id, Number(request.round || 1), 'in', String(reply.message || ''), new Date(reply.receivedAt), reply.id, attachments);
        gotReply = true;
      });
      }
      let status = request.status;
      if (gotReply) {
        updateRequest(sheet, request, { status: 'replied', last_activity_at: now.toISOString() });
        status = 'replied';
      } else if (request.status === 'pending') {
        const last = request.last_activity_at instanceof Date
          ? request.last_activity_at
          : new Date(request.last_activity_at);
        if (now.getTime() - last.getTime() > TIMEOUT_MINUTES * 60 * 1000) {
          updateRequest(sheet, request, { status: 'timeout' });
          status = 'timeout';
        }
      }
      // Whatever is still collectable after this pass (a pending
      // request, or a timed-out one inside its window, including
      // one that timed out just now) keeps the polling trigger.
      if (isCollectableRequest({ ...request, status }, now)) anyCollectable = true;
      } catch (err) {
        console.error('collectReplies failed for request ' + request.id + ': ' + errorMessage(err));
        anyCollectable = true;
      }
    });

    purgeOldRows(now);
    ensureGroupScanTrigger();
    syncPollingTrigger(anyCollectable || hasCollectableRequests());
  } finally {
    lock.releaseLock();
  }
}

function purgeOldRows(now) {
  const today = Utilities.formatDate(now, TIME_ZONE, 'yyyy-MM-dd');
  if (getProp('LAST_PURGE_DATE') === today) return;
  setProp('LAST_PURGE_DATE', today);
  ensureCleanupTrigger();
  const cutoff = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  [REQUESTS_SHEET, MESSAGES_SHEET].forEach((name) => {
    const headers = name === REQUESTS_SHEET ? REQUESTS_HEADERS : MESSAGES_HEADERS;
    const sheet = getSheet(name, headers);
    const dateCol = name === REQUESTS_SHEET ? 'created_at' : 'at';
    const rows = readRows(sheet);
    // delete from the bottom so row numbers stay valid
    rows.slice().reverse().forEach((r) => {
      const when = r[dateCol] instanceof Date ? r[dateCol] : new Date(r[dateCol]);
      if (when.getTime() < cutoff) {
        // Purged replies take their imported Drive files with them.
        if (name === MESSAGES_SHEET) trashAttachmentFiles(parseAttachments(r.attachments));
        sheet.deleteRow(r._row);
      }
    });
  });
}

// ------------------------------------------------------------- groq

// The Groq window keeps its own token (GROQ_TOKEN) so a caller of
// one window never gains the other: the Groq token cannot send mail
// as the owner, and the API token cannot spend the Groq key. Fails
// closed while GROQ_TOKEN is unset.
function isGroqAuthorized(providedToken) {
  const expected = getProp('GROQ_TOKEN');
  return (
    Boolean(expected) &&
    typeof providedToken === 'string' &&
    providedToken === expected
  );
}

function validateGroqRequest(prompt, providedToken) {
  if (typeof prompt !== 'string' || !prompt) {
    return "Parameter 'p' is required.";
  }
  if (!isGroqAuthorized(providedToken)) {
    return 'Unauthorized.';
  }
  if (prompt.length > GROQ_MAX_PROMPT_LENGTH) {
    return 'Prompt is too long.';
  }
  return null;
}

function buildCacheKey(prompt) {
  // Hash the whole prompt: truncating the encoded prompt itself makes
  // long prompts that share a prefix (e.g. templated instructions)
  // collide on the same cache key.
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    prompt,
    Utilities.Charset.UTF_8,
  );
  return 'groq_' + Utilities.base64Encode(digest);
}

function parseCachedResponse(cachedResponse) {
  if (!cachedResponse) {
    return null;
  }
  try {
    const parsed = JSON.parse(cachedResponse);
    if (
      parsed &&
      parsed.status === 'success' &&
      typeof parsed.content === 'string' &&
      parsed.content
    ) {
      return parsed;
    }
  } catch (e) {
    return null;
  }
  return null;
}

// The model for one Groq call: an explicitly requested model wins
// only when it is on the allowlist; otherwise the GROQ_MODEL script
// property (kept so a retired model can be swapped without a code
// change), then the built-in default.
function resolveGroqModel(requested) {
  if (typeof requested === 'string' && GROQ_ALLOWED_MODELS.includes(requested)) {
    return requested;
  }
  return getProp('GROQ_MODEL') || GROQ_DEFAULT_MODEL;
}

// One Groq chat completion for a messages array. Returns
// {status: "success" | "error", content} and never throws: transport
// and upstream failures come back as the error content.
function fetchGroqCompletion(messages, requestedModel) {
  const apiKey = getProp('GROQ_API_KEY');
  const model = resolveGroqModel(requestedModel);
  const payload = {
    model,
    messages,
    temperature: 0.7,
  };
  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  };
  try {
    const response = meteredFetch_(GROQ_API_URL, options);
    const json = JSON.parse(response.getContentText());
    const content = json?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content) {
      return { status: 'success', content };
    }
    const upstreamMessage = json?.error?.message;
    const errorMessage =
      typeof upstreamMessage === 'string' && upstreamMessage
        ? upstreamMessage
        : 'Unexpected response format';
    return { status: 'error', content: errorMessage };
  } catch (e) {
    return { status: 'error', content: errorText_(e) };
  }
}

function callGroq(prompt, requestedModel) {
  return fetchGroqCompletion([{ role: 'user', content: prompt }], requestedModel);
}

// The legacy single-prompt answer, with the 6-hour script cache.
// An explicitly requested model is allowlist-checked downstream in
// resolveGroqModel; when one is given it also namespaces the cache
// key, so an answer cached under one model is never served for a
// request naming another. Without an explicit model the key is
// exactly what it has always been.
function answerPrompt(prompt, useCache, requestedModel) {
  const cache = CacheService.getScriptCache();
  const hasExplicitModel =
    typeof requestedModel === 'string' && GROQ_ALLOWED_MODELS.includes(requestedModel);
  const cacheKey = hasExplicitModel
    ? buildCacheKey(requestedModel + '\n' + prompt)
    : buildCacheKey(prompt);
  const cachedResponse = useCache ? cache.get(cacheKey) : null;
  let result = parseCachedResponse(cachedResponse);
  const isCached = result !== null;
  if (!result) {
    result = callGroq(prompt, requestedModel);
    if (result.status === 'success') {
      cache.put(cacheKey, JSON.stringify(result), GROQ_CACHE_TTL_SECONDS);
    }
  }
  return {
    prompt,
    answer: result.content,
    cached: isCached,
  };
}

function errorText_(e) {
  try {
    return e.toString();
  } catch (ignored) {
    return 'Unknown error';
  }
}

// ---------------------------------------------------------------- group chat

const GROUP_RECORDS_SHEET = 'group_chat_records';
const GROUP_RECORD_HEADERS = ['key', 'record_json'];
const GROUP_ACTIONS = ['group_list', 'group_create', 'group_read', 'group_snapshot', 'group_send', 'group_delete', 'group_ze_config', 'group_ze_backup', 'group_ze_restore'];
const GROUP_SLACK_ENGINES = { muse: MUSE_SLACK_ENGINE, instinct: 'instinct', duet: DUET_ENGINE };

function isGroupAction(action) {
  return GROUP_ACTIONS.includes(action);
}

function groupConfig() {
  const channel = String(getProp('SLACK_GROUP_CHANNEL_ID') || '').trim();
  const name = String(getProp('SLACK_GROUP_CHANNEL_NAME') || '').trim();
  const domain = String(getProp('SLACK_GROUP_WORKSPACE_DOMAIN') || '').trim();
  const duet = duetSettings();
  const muse = String(getProp('SLACK_MUSE_CHANNEL_ID') || '').trim();
  const instinct = String(getProp('SLACK_INSTINCT_CHANNEL_ID') || '').trim();
  const duetNotify = String(getProp('DUET_NOTIFY_URL') || '').trim();
  if (!duet || !/^[CG][A-Z0-9]+$/.test(channel) || !/^[a-z0-9_-]{1,80}$/.test(name)
    || !/^[a-z0-9-]+\.slack\.com$/.test(domain) || !/^[CG][A-Z0-9]+$/.test(muse)
    || !/^D[A-Z0-9]+$/.test(instinct) || !/^https:\/\//.test(duetNotify)
    || new Set([channel, muse, instinct, duet.channel]).size !== 4) return null;
  return { channel, name, domain, routes: {
    muse: { channel: muse }, instinct: { channel: instinct }, duet: { channel: duet.channel, user: duet.user },
  } };
}

function privateGroupChannel(channel, conversation) {
  return conversation && conversation.id === channel && conversation.is_private === true
    && conversation.is_archived !== true && conversation.is_shared !== true
    && conversation.is_ext_shared !== true && conversation.is_org_shared !== true
    && conversation.is_pending_ext_shared !== true && conversation.is_member !== false;
}

function verifyGroup(settings) {
  const target = slackCall('conversations.info', { channel: settings.channel }).channel;
  if (!privateGroupChannel(settings.channel, target) || target.name !== settings.name) {
    throw new Error('configured private group channel could not be verified');
  }
}

function verifyGroupRoute(recipient, route) {
  if (recipient === 'duet') {
    validateDuetDestination(route.channel);
    return { user: route.user };
  }
  const info = slackCall('conversations.info', { channel: route.channel }).channel;
  if (recipient === 'muse' && privateGroupChannel(route.channel, info) && info.name === 'muse') {
    return { user: slackOwnerUserId() };
  }
  if (recipient === 'instinct' && info?.id === route.channel && info.is_im === true
    && /^[UW][A-Z0-9]+$/.test(info.user || '') && info.user !== slackOwnerUserId()) {
    return { user: info.user };
  }
  throw new Error('configured group recipient could not be verified');
}

// List visibility is not authorization: the capability flag only
// decides whether the group entry and rows show in the owner's list.
// A transient Slack failure must not make the whole feature vanish
// (2026-12-22: intermittent Slack errors hid the group for hours),
// so a complete, well-formed config is enough to show it. The
// verification still runs (cached: success 6 hours, the CacheService
// maximum; failure 60 seconds so lists do not hammer Slack) purely
// to log classified failures. Actual group actions
// (create/read/send/delete) keep their own fresh live verification
// and stay fail-closed; if Slack is down they surface a real error
// instead of the feature silently disappearing.
const GROUP_CAPABILITY_OK_TTL_SECONDS = 21600;
const GROUP_CAPABILITY_FAIL_TTL_SECONDS = 60;
const GROUP_CAPABILITY_STAGES = ['capability_group', 'capability_muse', 'capability_instinct', 'capability_duet'];
const GROUP_CAPABILITY_OUTCOMES = ['upstream_rate_limited', 'upstream_unavailable', 'verification_failed'];

// Same allowlisted shape as groupDiagnostics below: fixed stage and
// outcome words only, never the underlying error or any identifier.
function logGroupCapabilityFailure(stage, error) {
  const outcome = slackRateLimits.has(error)
    ? 'upstream_rate_limited'
    : /could not be verified/.test(String(error?.message || ''))
      ? 'verification_failed'
      : 'upstream_unavailable';
  if (!GROUP_CAPABILITY_STAGES.includes(stage) || !GROUP_CAPABILITY_OUTCOMES.includes(outcome)) return;
  try {
    Logger.log({
      message: 'ai_group_diagnostic list ' + stage + ' ' + outcome,
      action: 'list', stage, outcome,
    });
  } catch { /* diagnostics must not affect the request */ }
}

function groupCapability() {
  const settings = groupConfig();
  if (!settings) return false;
  const key = 'group-ready:' + settings.channel + ':' + settings.name + ':'
    + Object.values(settings.routes).map((r) => r.channel).join(':');
  let cache;
  try { cache = CacheService.getScriptCache(); } catch { /* optional */ }
  try {
    // Either cached outcome means "recently checked": show the group
    // without touching Slack again until the entry expires.
    if (cache?.get(key)) return true;
  } catch { /* a broken cache just means verify fresh */ }
  let stage = 'capability_group';
  try {
    verifyGroup(settings);
    for (const [recipient, route] of Object.entries(settings.routes)) {
      stage = 'capability_' + recipient;
      verifyGroupRoute(recipient, route);
    }
  } catch (error) {
    logGroupCapabilityFailure(stage, error);
    try { cache?.put(key, '0', GROUP_CAPABILITY_FAIL_TTL_SECONDS); } catch { /* optional */ }
    // Stale-while-error: config is present, so keep the group
    // visible; actions will fail closed with a real error.
    return true;
  }
  try { cache?.put(key, '1', GROUP_CAPABILITY_OK_TTL_SECONDS); } catch { /* optional */ }
  return true;
}

function groupRecordRows() {
  if (!getProp('SPREADSHEET_ID')) return [];
  const sheet = getSpreadsheet().getSheetByName(GROUP_RECORDS_SHEET);
  // Fail closed if corrupt: never treat existing attachment refs as absent.
  return sheet ? readRows(sheet).map((row) => ({ ...JSON.parse(row.record_json), _row: row._row })) : [];
}

const GROUP_DIAGNOSTIC_STAGES = [
  'lock', 'request', 'room_post', 'shared_post', 'recipient_dispatch', 'reply_collection',
];
const GROUP_DIAGNOSTIC_OUTCOMES = ['lock_busy', 'upstream_rate_limited', 'submission_unconfirmed'];

// Log each fixed action/stage/outcome at most once per request. Never serialize
// the request, its output, a client-supplied field, or the underlying error.
function groupDiagnostics(action) {
  const seen = new Set();
  return (stage, outcome) => {
    if (!isGroupAction(action) || !GROUP_DIAGNOSTIC_STAGES.includes(stage)
      || !GROUP_DIAGNOSTIC_OUTCOMES.includes(outcome)) return;
    const key = stage + ':' + outcome;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      Logger.log({ message: 'ai_group_diagnostic ' + action + ' ' + stage + ' ' + outcome, action, stage, outcome });
    } catch { /* diagnostics must not affect the request */ }
  };
}

function newGroupHandler(diagnose) {
  let snapshot;
  const records = () => (snapshot || (snapshot = groupRecordRows()));
  return createGroupChat({
    config: groupConfig,
    reportRateLimit: (stage, error) => {
      if (slackRateLimits.has(error)) diagnose(stage, 'upstream_rate_limited');
    },
    reportUnconfirmed: (stage) => diagnose(stage, 'submission_unconfirmed'),
    verify: verifyGroup,
    verifyRoute: verifyGroupRoute,
    load: (kind, id) => {
      if (kind === 'roots') return records().filter((row) => row.kind === 'root');
      if (kind === 'groupRows') return records().filter((row) => row.groupId === id);
      return records().find((row) => row.kind === kind && row.id === id);
    },
    save: (record) => {
      const sheet = getSheet(GROUP_RECORDS_SHEET, GROUP_RECORD_HEADERS);
      const { _row, ...payload } = record;
      const json = JSON.stringify(payload);
      if (_row) sheet.getRange(_row, 2).setValue(json);
      else {
        const rows = records();
        sheet.appendRow([record.kind + ':' + record.id, json]);
        record._row = sheet.getLastRow();
        rows.push(record);
      }
      // Commit the intent before calling Slack, not at script exit.
      if (typeof SpreadsheetApp.flush === 'function') SpreadsheetApp.flush();
    },
    now: () => new Date().toISOString(),
    owner: slackOwnerUserId,
    call: slackCall,
    fingerprint: sha256Hex,
    sendRoute: (name, text) => postToSlack(GROUP_SLACK_ENGINES[name], text, ''),
    nudge: (name, id) => {
      if (name === 'muse') notifyClaudeSlackByMail(id, true);
      if (name === 'duet') notifyDuet();
    },
    checkLimit: () => {
      const today = Utilities.formatDate(new Date(), TIME_ZONE, 'yyyy-MM-dd');
      if (records().filter((r) => r.kind === 'msg' && Utilities.formatDate(
        new Date(r.createdAt), TIME_ZONE, 'yyyy-MM-dd',
      ) === today).length >= DAILY_ASK_LIMIT) throw new Error('daily group message limit reached');
    },
    resolveAttachments: (list) => {
      const attachments = resolveOutgoingAttachments(list);
      checkVideoCount(attachments);
      return attachments;
    },
    attachmentLinks: textWithAttachmentLinks,
    readAgentReply: (name, message, route) => {
      if (message.user !== route.user) return null;
      const raw = String(message.text || '');
      const label = ({ muse: 'Muse', instinct: 'Instinct', duet: 'Duet' })[name];
      const receiptMarker = '【' + label + '・受付】';
      if (raw.startsWith(receiptMarker)) return { state: 'receipt', text: raw.slice(receiptMarker.length).trim() };
      const marker = '【' + label + '】';
      if (name !== 'instinct' && !raw.startsWith(marker)) return null;
      const text = (raw.startsWith(marker) ? raw.slice(marker.length) : raw).trim();
      if (!text) return null;
      if (text.startsWith('（受付）')) return { state: 'receipt', text: text.slice(4).trim() };
      if (text.startsWith('（本回答）')) return { state: 'final', text: text.slice(5).trim() };
      return { state: 'reply', text };
    },
    ze: zeClient_(),
    zeAggregateDelivery,
    shouldCollect: (id) => {
      try {
        const cache = CacheService.getScriptCache();
        const key = 'group-collect:' + id;
        if (cache.get(key)) return false;
        cache.put(key, '1', 8);
      } catch { /* no cache, still safe */ }
      return true;
    },
    collectOffset: (id, count, batch) => {
      try {
        const cache = CacheService.getScriptCache();
        const key = 'group-offset:' + id;
        const offset = (Number(cache.get(key)) || 0) % count;
        cache.put(key, String((offset + batch) % count), 1800);
        return offset;
      } catch { return 0; }
    },
  });
}

// Group rooms projected into the request-list shape (engine 'group').
// Status/round/last_reply_id use the same vocabulary as normal
// conversations so the list row and unread logic need no group case:
// outstanding deliveries -> 'pending', a reply with nothing
// outstanding -> 'replied', record-only (no mentions) -> 'sent'.
function groupRequestRows() {
  const settings = groupConfig();
  if (!settings) return [];
  const records = groupRecordRows();
  return records
    .filter((row) => row.kind === 'root' && row.channel === settings.channel && row.ts && !row.deleted)
    .map((row) => {
      const msgs = records.filter((r) => r.kind === 'msg' && r.groupId === row.id)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const replies = records.filter((r) => r.kind === 'reply' && r.groupId === row.id && r.ts)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const deliveries = msgs.flatMap((m) => m.deliveries || []);
      const outstanding = deliveries.some((d) => !['final', 'reply', 'failed'].includes(d.state));
      const status = outstanding ? 'pending' : replies.length ? 'replied' : 'sent';
      const lastReply = replies[replies.length - 1];
      const activity = [row.updatedAt, ...msgs.map((m) => m.createdAt), ...replies.map((r) => r.createdAt)]
        .filter(Boolean).sort().pop() || row.updatedAt;
      return {
        id: row.id,
        title: row.title,
        engine: 'group',
        app: DEFAULT_APP,
        kind: DEFAULT_KIND,
        preview: '',
        status,
        round: Math.max(1, msgs.length),
        created_at: msgs[0]?.createdAt || row.updatedAt,
        last_activity_at: activity,
        ...(status === 'replied' && lastReply ? { last_reply_id: String(lastReply.ts || lastReply.id) } : {}),
      };
    });
}

function tombstoneAllGroups() {
  const settings = groupConfig();
  if (!settings) return 0;
  const sheet = getSheet(GROUP_RECORDS_SHEET, GROUP_RECORD_HEADERS);
  let count = 0;
  groupRecordRows().forEach((row) => {
    if (row.kind !== 'root' || row.channel !== settings.channel || row.deleted) return;
    const { _row, ...payload } = row;
    payload.deleted = true;
    payload.deletedAt = new Date().toISOString();
    sheet.getRange(_row, 2).setValue(JSON.stringify(payload));
    count += 1;
  });
  return count;
}

// --- ze group store actions (task 05) ---
// group_ze_config is the browser's entry to reading from ze: owner
// session (checked by the caller), no Slack call, no lock, and a
// short-lived per-room viewer token. Flag off, room not enabled or
// room unknown all answer enabled:false / not found so /ai stays on
// the old group_read path. That is also the rollback.
function zeRoomRecord_(args) {
  const settings = groupConfig();
  if (!settings) return { settings: null, room: null };
  const room = groupRecordRows().find((row) => row.kind === 'root'
    && row.id === args.groupId && row.channel === settings.channel && row.ts && !row.deleted);
  return { settings, room: room || null };
}

function doGroupZeConfig(args) {
  const { room } = zeRoomRecord_(args);
  if (!room) throw new Error('group not found');
  const config = zeGroupConfig(getProp);
  // A rollout flag alone does not mean ze has registered/backfilled the room.
  // Keep the Slack/GAS reader available while the signed watch is being retried.
  if (!zeRoomEnabled(config, room.id) || room.ze?.watch !== 'ok') return { ok: true, ze: { enabled: false } };
  const minted = zeViewerToken(config, room.id, Date.now(), hmacSha256Hex_, base64Url_);
  return {
    ok: true,
    ze: {
      enabled: true, baseUrl: config.browserUrl, roomId: room.id,
      token: minted.token, expiresAt: minted.expiresAt,
    },
    group: { id: room.id, title: room.title, updatedAt: room.updatedAt },
  };
}

const ZE_BACKUP_FOLDER = 'ze-group-backups';
const ZE_BACKUP_KEEP = 7;
const ZE_BACKUP_MAX_PAGES = 100;

function zeBackupFolder_(roomId, create) {
  const apiFolders = DriveApp.getFoldersByName(API_FOLDER_NAME);
  const api = apiFolders.hasNext() ? apiFolders.next()
    : (create ? DriveApp.createFolder(API_FOLDER_NAME) : null);
  if (!api) return null;
  const subs = api.getFoldersByName(ZE_BACKUP_FOLDER);
  const sub = subs.hasNext() ? subs.next() : (create ? api.createFolder(ZE_BACKUP_FOLDER) : null);
  if (!sub) return null;
  const rooms = sub.getFoldersByName(roomId);
  if (rooms.hasNext()) return rooms.next();
  return create ? sub.createFolder(roomId) : null;
}

function zeBackupFiles_(folder) {
  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) files.push(it.next());
  return files.sort((a, b) => String(b.getName()).localeCompare(String(a.getName())));
}

// Snapshot one room's ze ledger into Drive (API/ze-group-backups/
// <room>/<stamp>.json, never shared). Bodies pass through GAS into
// the owner's Drive file only; routing records stay body-free.
// Explicit action or the daily trigger below; both flag-gated.
function doGroupZeBackup(args) {
  const { settings, room } = zeRoomRecord_(args);
  if (!room) throw new Error('group not found');
  const client = zeClient_();
  if (!client.enabledFor(room.id)) throw new Error('ze group is not enabled for this room');
  const messages = [];
  let afterSeq = 0;
  let headSeq = 0;
  for (let page = 0; page < ZE_BACKUP_MAX_PAGES; page++) {
    const reply = client.readPage(room.id, afterSeq, 200);
    if (!reply) throw new Error('ze group is not enabled for this room');
    messages.push(...reply.messages);
    headSeq = reply.head_seq;
    afterSeq = reply.next_seq;
    if (!reply.has_more) break;
    if (page === ZE_BACKUP_MAX_PAGES - 1) throw new Error('ze backup too large');
  }
  const createdAt = new Date().toISOString();
  const snapshot = zeBackupSnapshot({
    roomId: room.id, channelId: settings.channel, threadTs: room.ts,
    createdAt, headSeq, messages,
  }, sha256Hex);
  const folder = zeBackupFolder_(room.id, true);
  const name = createdAt.replace(/[:.]/g, '-') + '.json';
  const file = folder.createFile(name, JSON.stringify(snapshot), 'application/json');
  // Retention: keep the newest few, trash (never delete) the rest.
  zeBackupFiles_(folder).slice(ZE_BACKUP_KEEP).forEach((old) => old.setTrashed(true));
  return {
    ok: true,
    backup: {
      id: file.getId(), name, createdAt, headSeq,
      count: snapshot.count, sha256: snapshot.sha256,
    },
  };
}

// Restore a Drive snapshot into ze by idempotent upsert, oldest
// first. Integrity (sha256, room, seq order) is verified before the
// first write; a corrupt snapshot posts nothing. Manual only.
function doGroupZeRestore(args) {
  const { room } = zeRoomRecord_(args);
  if (!room) throw new Error('group not found');
  const client = zeClient_();
  if (!client.enabledFor(room.id)) throw new Error('ze group is not enabled for this room');
  const folder = zeBackupFolder_(room.id, false);
  const files = folder ? zeBackupFiles_(folder) : [];
  const file = args.backupId
    ? files.find((f) => f.getId() === args.backupId)
    : files[0];
  if (!file) throw new Error('ze backup not found');
  let snapshot;
  try { snapshot = JSON.parse(file.getBlob().getDataAsString()); } catch { snapshot = null; }
  if (!zeVerifyBackup(snapshot, room.id, sha256Hex)) throw new Error('ze backup is corrupt');
  let applied = 0;
  let duplicates = 0;
  const conflicts = [];
  for (const row of snapshot.messages) {
    const { seq, ...message } = row;
    try {
      const reply = client.message(room.id, message);
      if (reply?.duplicate) duplicates++; else applied++;
    } catch { conflicts.push(seq); }
  }
  return {
    ok: conflicts.length === 0,
    restore: { backupId: file.getId(), count: snapshot.count, applied, duplicates, conflicts },
  };
}

// Inbound ze -> GAS metadata callback (see zeGroup.js for the
// envelope). Records head/final metadata on the room only; it never
// fabricates agent delivery state and never reads Slack.
function doZeGroupCallback(body) {
  const event = verifyZeCallback(body, {
    config: () => zeGroupConfig(getProp),
    nowMs: () => Date.now(),
    hmacHex: hmacSha256Hex_,
    sha256Hex,
    claimNonce: (nonce) => {
      try {
        const cache = CacheService.getScriptCache();
        const key = 'ze-callback-nonce:' + nonce;
        if (cache.get(key)) return false;
        cache.put(key, '1', 600);
        return true;
      } catch { return false; } // no replay guard, no callback
    },
  });
  if (!event) throw new Error('unauthorized');
  const settings = groupConfig();
  const room = settings && groupRecordRows().find((row) => row.kind === 'root'
    && row.id === event.roomId && row.channel === settings.channel);
  if (!room) throw new Error('group not found');
  // A durable tombstone means this room will never consume further callbacks.
  // Acknowledge authenticated retries without reviving or modifying the room.
  if (room.deleted) return { ok: true, ignored: 'deleted', room_id: event.roomId, head_seq: event.headSeq };
  const sheet = getSheet(GROUP_RECORDS_SHEET, GROUP_RECORD_HEADERS);
  const { _row, ...payload } = room;
  payload.ze = {
    ...payload.ze,
    ...(event.headSeq != null ? { headSeq: event.headSeq } : {}),
    ...(event.type === 'final' ? { final: 'ok' } : {}),
    callbackAt: new Date().toISOString(),
  };
  sheet.getRange(_row, 2).setValue(JSON.stringify(payload));
  return { ok: true, room_id: event.roomId, head_seq: event.headSeq };
}

const ZE_BACKUP_HANDLER = 'backupZeGroups';
function ensureZeBackupTrigger() {
  try {
    if (!zeGroupConfig(getProp)) return;
    const exists = ScriptApp.getProjectTriggers()
      .some((t) => t.getHandlerFunction() === ZE_BACKUP_HANDLER);
    if (!exists) {
      ScriptApp.newTrigger(ZE_BACKUP_HANDLER).timeBased().everyDays(1).atHour(4).create();
    }
  } catch { /* trigger setup must not break requests */ }
}

// Daily Drive backup of every flag-enabled room. Inert while the
// flag is off; one room's failure never stops the others, and the
// log carries counts only.
export function backupZeGroups() {
  try {
    const config = zeGroupConfig(getProp);
    if (!config) return { ok: true, backedUp: 0, skipped: true };
    let backedUp = 0;
    let failed = 0;
    for (const row of groupRecordRows()) {
      if (row.kind !== 'root' || !row.ts || row.deleted || !zeRoomEnabled(config, row.id)) continue;
      try { doGroupZeBackup({ groupId: row.id }); backedUp++; } catch { failed++; }
    }
    Logger.log({ message: 'ai_ze_backup backedUp=' + backedUp + ' failed=' + failed });
    return { ok: failed === 0, backedUp, failed };
  } finally { flushUrlFetchCountOnExit_(); }
}

function doGroupAction(args) {
  if ((args.app != null && args.app !== '' && args.app !== DEFAULT_APP)
    || (args.kind != null && args.kind !== '' && args.kind !== 'chat')) {
    throw new Error('group chats are only available in /ai');
  }
  if (args.action === 'group_ze_config') return doGroupZeConfig(args);
  const diagnose = groupDiagnostics(args.action);
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    diagnose('lock', 'lock_busy');
    throw new Error('group chat busy');
  }
  try {
    ensureGroupScanTrigger();
    ensureZeBackupTrigger();
    if (args.action === 'group_ze_backup') return doGroupZeBackup(args);
    if (args.action === 'group_ze_restore') return doGroupZeRestore(args);
    return newGroupHandler(diagnose)(args.action, args);
  } catch (error) {
    if (slackRateLimits.has(error)) diagnose('request', 'upstream_rate_limited');
    throw error;
  } finally {
    lock.releaseLock();
  }
}

// Slack-direct group mentions (@Duet/@Instinct/@Muse/@all posted in #team
// threads, not via /ai) are adopted by a periodic scan into the same
// delivery pipeline. The scan runs at most once per
// GROUP_SCAN_INTERVAL_MINUTES (15) minutes: each run costs at least
// one conversations.info plus one thread read per recent room (up
// to GROUP_WORK_PER_READ), plus route reads for outstanding
// deliveries, so the old 5-minute cadence was a steady UrlFetch
// drain even with no new mentions (2026-12-27 quota exhaustion).
// New triggers are created at 15 minutes. A trigger created earlier
// at 5 minutes cannot be inspected or retimed from code (the
// Trigger API exposes no interval), and this code deliberately does
// not delete/recreate project triggers; instead the last-scan
// timestamp in Script Properties throttles actual scans to the
// 15-minute cadence whatever the trigger interval is. The throttle
// threshold is one minute short of the interval so a genuine
// 15-minute trigger is not skipped to 30 minutes by clock jitter.
// To also stop the empty 5-minute wake-ups, delete the
// scanGroupMentions trigger in the Apps Script editor (Triggers
// page) and let ensureGroupScanTrigger recreate it at 15 minutes,
// or edit its interval there.
const GROUP_SCAN_HANDLER = 'scanGroupMentions';
const GROUP_SCAN_INTERVAL_MINUTES = 15;
const GROUP_SCAN_MIN_INTERVAL_MS = (GROUP_SCAN_INTERVAL_MINUTES - 1) * 60 * 1000;
const GROUP_SCAN_LAST_AT_PROPERTY = 'GROUP_SCAN_LAST_AT_MS';
function ensureGroupScanTrigger() {
  try {
    if (!groupConfig()) return;
    const exists = ScriptApp.getProjectTriggers()
      .some((t) => t.getHandlerFunction() === GROUP_SCAN_HANDLER);
    if (!exists) {
      ScriptApp.newTrigger(GROUP_SCAN_HANDLER).timeBased()
        .everyMinutes(GROUP_SCAN_INTERVAL_MINUTES).create();
    }
  } catch { /* trigger setup must not break requests */ }
}
// True (and stamps the attempt) when a scan may run now. The stamp
// is written before scanning, so a failing scan (Slack down, quota
// exhausted) also waits the full interval instead of retrying on
// every trigger wake-up.
function claimGroupScanSlot_() {
  try {
    const nowMs = Date.now();
    const last = Number(getProp(GROUP_SCAN_LAST_AT_PROPERTY));
    if (Number.isFinite(last) && last > 0 && nowMs - last < GROUP_SCAN_MIN_INTERVAL_MS) {
      return false;
    }
    setProp(GROUP_SCAN_LAST_AT_PROPERTY, String(nowMs));
    return true;
  } catch {
    // Properties unavailable: fall back to the trigger cadence
    // rather than silently disabling mention adoption.
    return true;
  }
}
export function scanGroupMentions() {
  try {
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(1000)) return { ok: false, adopted: 0 };
    try {
      if (!claimGroupScanSlot_()) return { ok: true, adopted: 0, skipped: true };
      return newGroupHandler(groupDiagnostics('group_read'))('group_scan', {});
    } finally { lock.releaseLock(); }
  } catch (err) {
    console.error('scanGroupMentions failed: ' + errorMessage(err));
    return { ok: false, adopted: 0 };
  } finally { flushUrlFetchCountOnExit_(); }
}

// ---------------------------------------------------------------- HTTP

export function doGet(e) {
  try { return doGet_(e); } finally { flushUrlFetchCountOnExit_(); }
}
function doGet_(e) {
  const params = (e && e.parameter) || {};
  // A GET without an action is the legacy Groq window (its callers
  // pass ?p=<prompt>&token=...); the Muse side always names an
  // action (result / list / rss).
  if (!params.action) {
    const error = validateGroqRequest(params.p, params.token);
    if (error) return jsonOut({ error });
    return jsonOut(answerPrompt(params.p, params.cache !== 'no', params.model));
  }
  try {
    if (params.action === 'rss') {
      if (!isRssAuthorized(params.token)) return fail(new Error('unauthorized'));
      return doRss();
    }
    if (params.action === 'urlfetch_stats') {
      if (!isUrlFetchStatsAuthorized(params)) return fail(new Error('unauthorized'));
      return jsonOut(urlFetchStats_());
    }
    if (!isAuthenticated(params)) return fail(new Error('unauthorized'));
    if (params.action === 'result') return jsonOut(doResult(params.id, params.app, params.collect));
    if (isGroupAction(params.action)) {
      if (!validateSession(params.sessionToken)) return fail(new Error('unauthorized'));
      if (params.action !== 'group_list' && params.action !== 'group_read') return fail(new Error('POST required'));
      return jsonOut(doGroupAction(params));
    }
    if (!isAuthenticated(params)) return fail(new Error('unauthorized'));
    if (params.action === 'list') return jsonOut(doList(params.app, params.kind,
      Boolean(params.sessionToken) && !isAuthorized(params.token)));
    if (params.action === 'search') return jsonOut(doSearch(params.q, params.app, params.kind));
    return fail(new Error('unknown action'));
  } catch (err) {
    return fail(err);
  }
}

export function doPost(e) {
  try { return doPost_(e); } finally { flushUrlFetchCountOnExit_(); }
}
function doPost_(e) {
  const contents = (e && e.postData && e.postData.contents) || '';
  const params = (e && e.parameter) || {};
  let body;
  try {
    body = JSON.parse(contents);
  } catch (err) {
    body = undefined;
  }
  const isPlainObject =
    body !== null && typeof body === 'object' && !Array.isArray(body);
  // A JSON object naming an action belongs to the Muse side.
  if (isPlainObject && body.action) {
    try {
      if (body.action === 'exchange_session') {
        const identity = verifyIdToken(body.idToken);
        if (!identity) return fail(new Error('unauthorized'));
        return jsonOut({ ok: true, ...issueSession() });
      }
      if (body.action === 'issueShareLink') {
        // Session-only, like groqKey: only the signed-in owner
        // may mint a magic link, never the shared API token.
        if (!validateSession(body.sessionToken)) return fail(new Error('unauthorized'));
        return jsonOut(doIssueShareLink());
      }
      if (body.action === 'shareLogin') {
        if (!isShareLoginAuthorized(body.shareToken)) return fail(new Error('unauthorized'));
        return jsonOut({ ok: true, ...issueSession() });
      }
      if (body.action === 'report') {
        if (!isReportAuthorized(body.token)) return fail(new Error('unauthorized'));
        return jsonOut(doReport(body.subject, body.body));
      }
      if (body.action === 'groqKey') {
        // Session-only, stricter than the gate below: handing out
        // the Groq API key requires a logged-in web session, never
        // the shared API token alone.
        if (!validateSession(body.sessionToken)) return fail(new Error('unauthorized'));
        return jsonOut(doGroqKey());
      }
      if (body.action === 'ze_group_callback') {
        return jsonOut(doZeGroupCallback(body));
      }
      if (isGroupAction(body.action)) {
        if (!validateSession(body.sessionToken)) return fail(new Error('unauthorized'));
        return jsonOut(doGroupAction(body));
      }
      if (body.action === 'urlfetch_stats') {
        if (!isUrlFetchStatsAuthorized(body)) return fail(new Error('unauthorized'));
        return jsonOut(urlFetchStats_());
      }
      if (body.action === 'urlfetch_warning_evaluate') {
        if (!isUrlFetchStatsAuthorized(body)) return fail(new Error('unauthorized'));
        return jsonOut(doUrlFetchWarningEvaluate_(body));
      }
      if (!isAuthenticated(body)) return fail(new Error('unauthorized'));
      if (body.action === 'ask') return jsonOut(doAsk(body.prompt, body.engine, body.model, body.kind, body.attachments, body.app));
      if (body.action === 'upload') return jsonOut(doUpload(body.name, body.contentType, body.dataBase64));
      if (body.action === 'upload_chunk') return jsonOut(doUploadChunk(body));
      if (body.action === 'register') return jsonOut(doRegister(body));
      if (body.action === 'answer') return jsonOut(doAnswer(body.id, body.text, body.model, body.attachments, body));
      if (body.action === 'rename') return jsonOut(doRename(body.id, body.title));
      if (body.action === 'mark_read') return jsonOut(doMarkRead(body.id));
      if (body.action === 'delete') return jsonOut(doDeleteRequest(body.id));
      if (body.action === 'delete_all') return jsonOut(doDeleteAll(body.app, body.kind));
      if (body.action === 'attachment_ids') return jsonOut(doAttachmentIds());
      return fail(new Error('unknown action'));
    } catch (err) {
      return fail(err);
    }
  }
  // Everything else is the legacy Groq window. An unparseable body
  // (and a JSON null, whose fields cannot be read) is treated as a
  // raw-text prompt, exactly as groq-gas did; any other JSON body
  // goes through the {p | prompt, token} form, where missing or
  // deformed fields validate as a missing prompt.
  if (body === undefined || body === null) {
    const error = validateGroqRequest(contents, params.token);
    if (error) return jsonOut({ error });
    return jsonOut(answerPrompt(contents, true));
  }
  const prompt = isPlainObject ? body.p || body.prompt || '' : '';
  const providedToken = isPlainObject ? body.token || params.token : params.token;
  const error = validateGroqRequest(prompt, providedToken);
  if (error) return jsonOut({ error });
  return jsonOut(answerPrompt(prompt, true, isPlainObject ? body.model : undefined));
}

// ---------------------------------------------------------------- setup

export function setup() {
  if (!getProp('API_TOKEN')) {
    setProp('API_TOKEN', Utilities.getUuid() + Utilities.getUuid());
  }
  if (!getProp('RSS_TOKEN')) {
    setProp('RSS_TOKEN', Utilities.getUuid() + Utilities.getUuid());
  }
  if (!getProp('SPREADSHEET_ID')) {
    const ss = SpreadsheetApp.create('ai-gas');
    setProp('SPREADSHEET_ID', ss.getId());
    Logger.log('Created spreadsheet: ' + ss.getUrl());
  }
  getSheet(REQUESTS_SHEET, REQUESTS_HEADERS);
  getSheet(MESSAGES_SHEET, MESSAGES_HEADERS);
  getSheet(SESSIONS_SHEET, SESSIONS_HEADERS);
  ensureCleanupTrigger();
  Logger.log('API_TOKEN: ' + getProp('API_TOKEN'));
  Logger.log('RSS_TOKEN: ' + getProp('RSS_TOKEN'));
  Logger.log('SPREADSHEET_ID: ' + getProp('SPREADSHEET_ID'));
  Logger.log('MUSE_EMAIL: ' + getMuseEmail());
  Logger.log('ALLOWED_EMAIL set: ' + Boolean(getProp('ALLOWED_EMAIL')));
  Logger.log('GOOGLE_CLIENT_ID set: ' + Boolean(getProp('GOOGLE_CLIENT_ID')));
  Logger.log('GROQ_TOKEN set: ' + Boolean(getProp('GROQ_TOKEN')));
  Logger.log('GROQ_API_KEY set: ' + Boolean(getProp('GROQ_API_KEY')));
  Logger.log('GROQ_MODEL: ' + (getProp('GROQ_MODEL') || GROQ_DEFAULT_MODEL));
}

export { ensureColumns, readColumn, doUpload, doUploadChunk, getChunksFolder, assembleChunkedVideo, DRIVE_RESUMABLE_URL, MAX_VIDEO_CHUNK_BYTES, MAX_VIDEO_CHUNKS, CHUNKS_FOLDER_NAME, CHUNK_DONE_CACHE_TTL_SECONDS, resolveOutgoingAttachments, textWithAttachmentLinks, UPLOAD_ALLOWED_TYPES, gmailBridgeCall, doAsk, doAnswer, doResult, doList, doRename, doDeleteRequest, doDeleteAll, previewOf, MAX_TITLE_LENGTH, doRss, buildRssXml, xmlEscape, rfc822, isRssAuthorized, isAuthorized, isAuthenticated, isOwnerAuthenticated, isAllowedIdTokenPayload, verifyIdToken, issueSession, validateSession, sha256Hex, subjectFor, syncPollingTrigger, hasPendingRequests, hasCollectableRequests, purgeOldRows, ensureCleanupTrigger, referencedAttachmentIds, peerReferencedAttachmentIds, doAttachmentIds, CLEANUP_HANDLER, ORPHAN_CLEANUP_MAX_PER_RUN, ORPHAN_GRACE_HOURS, ORPHAN_CLEANUP_INTERVAL_HOURS, saveTransferredAttachments, saveSlackImageAttachments, parseAttachments, trashAttachmentFiles, getAttachmentsFolder, API_FOLDER_NAME, ATTACHMENTS_FOLDER_NAME, MAX_ATTACHMENTS_PER_MESSAGE, MAX_ATTACHMENT_BYTES, MAX_VIDEOS_PER_MESSAGE, MAX_VIDEO_BYTES, UPLOAD_ALLOWED_VIDEO_TYPES, checkVideoCount, TIMEOUT_MINUTES, TIMEOUT_COLLECT_HOURS, RETENTION_DAYS, MAX_PROMPT_LENGTH, INSTINCT_MAX_PROMPT_LENGTH, DAILY_ASK_LIMIT, SESSION_TTL_MS, isGroqAuthorized, validateGroqRequest, answerPrompt, callGroq, fetchGroqCompletion, buildCacheKey, parseCachedResponse, doGroqAsk, doGroqAnswer, doInstinctAsk, doInstinctAnswer, doSlackAsk, doSlackAnswer, isSlackEngine, MUSE_SLACK_ENGINE, MUSE_SLACK_REPLY_PREFIX, slackReplyText, collectSlackReplies, slackCall, parseSlackMcpBody, slackMcpMessageTs, collectInstinctReplies, isCollectableRequest, INSTINCT_COLLECT_MINUTES, INSTINCT_COLLECT_HOURS, INSTINCT_WARM_COLLECT_EVERY_MINUTES, ON_READ_COLLECT_MIN_INTERVAL_MS, SESSION_VALID_CACHE_TTL_SECONDS, doGroqKey, doRegister, storeGroqExchange, appendGroqExchange, engineOf, appOf, DEFAULT_APP, kindOf, normalizeKind, TRANSLATE_MARKER, GROQ_MAX_PROMPT_LENGTH, GROQ_DEFAULT_MODEL, GROQ_ALLOWED_MODELS, resolveGroqModel, doReport, isReportAuthorized, reportRecipient, isShareLoginAuthorized, doIssueShareLink, SHARE_LINK_TTL_MS, meteredFetch_, meteredFetchAll_, recordUrlFetch_, urlFetchPacificDate_, urlFetchStats_, flushUrlFetchCount_, flushUrlFetchCountOnExit_, URLFETCH_FLUSH_MIN_PENDING_, GROUP_SCAN_INTERVAL_MINUTES, GROUP_SCAN_MIN_INTERVAL_MS, GROUP_SCAN_LAST_AT_PROPERTY, ensureGroupScanTrigger, claimGroupScanSlot_, isUrlFetchQuotaError_, evaluateUrlFetchWarning_, claimUrlFetchWarnings_, doUrlFetchWarningEvaluate_, doGroupZeConfig, doGroupZeBackup, doGroupZeRestore, doZeGroupCallback, ensureZeBackupTrigger, ZE_BACKUP_HANDLER, hmacSha256Hex_, URLFETCH_DAILY_LIMIT_, URLFETCH_WARNING_THRESHOLDS_ };
