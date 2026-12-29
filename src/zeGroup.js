// GAS side of the ze group store (task 05). The ze service (dotfiles
// prototype/ze-group, RUNBOOK.md) is the canonical store for group
// bodies; GAS keeps routing state only and learns metadata back.
//
// Everything here is inert until the feature flag is on:
//   ZE_GROUP_ENABLED       exactly "true" turns the integration on
//   ZE_GROUP_BASE_URL      https base GAS calls (no trailing slash)
//   ZE_GROUP_BROWSER_URL   optional https base handed to the browser
//                          (defaults to ZE_GROUP_BASE_URL)
//   ZE_GROUP_HMAC_SECRET   shared secret, at least 32 characters,
//                          set manually in Script Properties and in
//                          the ze secrets file; never in code
//   ZE_GROUP_ROOMS         comma-separated room ids (32 hex), or "*"
//                          for every room; empty enables no room, so
//                          turning the flag on alone changes nothing
// Switching ZE_GROUP_ENABLED off (or removing a room) is the rollback:
// GAS stops calling ze and /ai reads through GAS again. Nothing in
// the old Slack path is removed.
//
// Wire contract (RUNBOOK): every GAS call carries x-ze-timestamp
// (unix seconds, ±300 s), x-ze-nonce (16-64 chars, single use) and
// x-ze-signature = hex HMAC-SHA256(secret,
//   "METHOD\nPATH?QUERY\ntimestamp\nnonce\nsha256hex(body)").
// Replies are metadata only; a reply carrying a body is rejected.

const ZE_ROOM_ID = /^[a-f0-9]{32}$/;
const ZE_NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const ZE_SIGNATURE = /^[a-f0-9]{64}$/;
const ZE_CALLBACK_TYPES = ['head', 'delivery', 'final'];
export const ZE_VIEWER_TOKEN_TTL_SECONDS = 600;

function zeBaseUrl(value) {
  const url = String(value || '').trim().replace(/\/+$/, '');
  // https everywhere; plain http only to a loopback staging mock.
  if (!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(url)
    && !/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s]*)?$/.test(url)) return '';
  if (/[?#]/.test(url)) return '';
  return url;
}

// Reads the flag/config from Script Properties through getProp.
// Returns null when the integration is off or incompletely
// configured: callers then take the old path, never a half-configured
// ze path.
export function zeGroupConfig(getProp) {
  if (String(getProp('ZE_GROUP_ENABLED') || '').trim() !== 'true') return null;
  const baseUrl = zeBaseUrl(getProp('ZE_GROUP_BASE_URL'));
  const browserUrl = zeBaseUrl(getProp('ZE_GROUP_BROWSER_URL')) || baseUrl;
  const secret = String(getProp('ZE_GROUP_HMAC_SECRET') || '');
  if (!baseUrl || !browserUrl || secret.length < 32) return null;
  const roomsRaw = String(getProp('ZE_GROUP_ROOMS') || '').trim();
  const rooms = roomsRaw === '*'
    ? '*'
    : roomsRaw.split(',').map((v) => v.trim()).filter((v) => ZE_ROOM_ID.test(v));
  if (rooms !== '*' && rooms.length === 0) return null;
  return { baseUrl, browserUrl, secret, rooms };
}

export function zeRoomEnabled(config, roomId) {
  return Boolean(config) && ZE_ROOM_ID.test(roomId || '')
    && (config.rooms === '*' || config.rooms.includes(roomId));
}

// The canonical string both sides sign. Kept in one place so the
// outbound client, the inbound callback verifier and the tests can
// never drift apart.
export function zeCanonical(method, path, timestamp, nonce, bodyDigest) {
  return [method, path, String(timestamp), nonce, bodyDigest].join('\n');
}

function zeMetadataOnly(reply) {
  // A ze reply must never hand a body back to GAS routing state.
  return reply && typeof reply === 'object' && !Array.isArray(reply)
    && !('body' in reply) && !('text' in reply) && !('messages' in reply);
}

// deps: config() -> zeGroupConfig result or null,
//       fetch(url, params) -> { status, text } (throws on transport),
//       nowMs(), nonce(), hmacHex(secret, text), sha256Hex(text)
export function createZeGroupClient(deps) {
  function call(roomId, method, path, payload) {
    const config = deps.config();
    if (!zeRoomEnabled(config, roomId)) return null;
    const body = payload == null ? '' : JSON.stringify(payload);
    const timestamp = Math.floor(deps.nowMs() / 1000);
    const nonce = deps.nonce();
    if (!ZE_NONCE.test(nonce)) throw new Error('ze nonce unavailable');
    const signature = deps.hmacHex(config.secret,
      zeCanonical(method, path, timestamp, nonce, deps.sha256Hex(body)));
    const response = deps.fetch(config.baseUrl + path, {
      method: method.toLowerCase(),
      contentType: 'application/json',
      payload: body,
      muteHttpExceptions: true,
      headers: {
        'x-ze-timestamp': String(timestamp),
        'x-ze-nonce': nonce,
        'x-ze-signature': signature,
      },
    });
    let reply;
    try { reply = JSON.parse(response.text); } catch { reply = null; }
    if (response.status < 200 || response.status >= 300 || !reply || reply.ok !== true) {
      // Fixed error word only: never echo the reply or the request.
      throw new Error('ze request failed');
    }
    return reply;
  }

  function control(roomId, what, channelId, threadTs) {
    const reply = call(roomId, 'POST', '/rooms/' + roomId + '/' + what, {
      room_id: roomId, channel_id: channelId, thread_ts: threadTs,
    });
    if (reply && !zeMetadataOnly(reply)) throw new Error('ze request failed');
    return reply;
  }

  return {
    enabledFor: (roomId) => zeRoomEnabled(deps.config(), roomId),
    // Idempotent on the ze side; registers the thread and runs a
    // full Slack read there. Metadata reply: {ok, watching, reconcile}.
    watch: (roomId, channelId, threadTs) => control(roomId, 'watch', channelId, threadTs),
    // Full read, then final; ze stops watching 15 min later. A later
    // watch (new activity in the room) must revive the watch.
    final: (roomId, channelId, threadTs) => control(roomId, 'final', channelId, threadTs),
    // One canonical message. client_message_id is idempotent and a
    // fingerprint mismatch is a 409 on the ze side, so a retry after
    // a lost response is safe. Reply is metadata only.
    message(roomId, message) {
      const reply = call(roomId, 'POST', '/rooms/' + roomId + '/messages', message);
      if (reply && !zeMetadataOnly(reply)) throw new Error('ze request failed');
      return reply;
    },
    // Metadata-only delivery callback; monotonic on the ze side.
    delivery(roomId, clientMessageId, delivery, marker) {
      const reply = call(roomId, 'POST', '/rooms/' + roomId + '/delivery', {
        room_id: roomId, client_message_id: clientMessageId, delivery, marker,
      });
      if (reply && !zeMetadataOnly(reply)) throw new Error('ze request failed');
      return reply;
    },
    // Paged read for Drive backup. This is the one call whose reply
    // carries bodies; they go straight into the backup file and are
    // never stored in GAS routing records.
    readPage(roomId, afterSeq, limit) {
      const path = '/rooms/' + roomId + '/messages?after_seq=' + afterSeq + '&limit=' + limit;
      const reply = call(roomId, 'GET', path, null);
      if (reply && (!Array.isArray(reply.messages)
        || !Number.isSafeInteger(reply.next_seq) || !Number.isSafeInteger(reply.head_seq)
        || typeof reply.has_more !== 'boolean')) throw new Error('ze request failed');
      return reply;
    },
  };
}

// Aggregate per-recipient delivery states into the single delivery
// state the ze ledger keeps for the user message row.
export function zeAggregateDelivery(deliveries) {
  const states = (deliveries || []).map((d) => d.state);
  if (states.length === 0) return 'sent';
  if (states.every((s) => s === 'final')) return 'final';
  if (states.every((s) => s === 'final' || s === 'failed')) return 'failed';
  if (states.some((s) => s === 'reply')) return 'reply';
  if (states.some((s) => s === 'receipt')) return 'receipt';
  if (states.some((s) => s === 'unknown')) return 'unknown';
  if (states.some((s) => s === 'sent')) return 'sent';
  return 'pending';
}

// Short-lived browser viewer token, minted by GAS after the owner
// session check and verified by ze with the same HMAC secret (no
// per-room token registration, nothing long-lived in the browser,
// never in a URL). Format:
//   base64url(JSON {v:1, room, exp}) + "." + hex HMAC-SHA256(secret,
//     "viewer\n" + room + "\n" + exp)
// ze side (04): recompute, compare in constant time, check exp and
// that the room matches the path; scope is read-only messages/events.
export function zeViewerToken(config, roomId, nowMs, hmacHex, base64Url) {
  if (!zeRoomEnabled(config, roomId)) return null;
  const exp = Math.floor(nowMs / 1000) + ZE_VIEWER_TOKEN_TTL_SECONDS;
  const payload = base64Url(JSON.stringify({ v: 1, room: roomId, exp }));
  const signature = hmacHex(config.secret, 'viewer\n' + roomId + '\n' + exp);
  return { token: payload + '.' + signature, expiresAt: new Date(exp * 1000).toISOString() };
}

// Inbound ze -> GAS metadata callback. Apps Script cannot read
// request headers, so the signature travels in the JSON envelope:
//   {action:"ze_group_callback", timestamp, nonce, signature,
//    event_json:"{\"type\":\"head\",\"room_id\":\"…\",\"head_seq\":N}"}
// signature = hex HMAC-SHA256(secret, canonical("POST",
//   "ze_group_callback", timestamp, nonce, sha256hex(event_json)))
// The event is metadata only; a body/text field rejects the call.
// deps: config(), nowMs(), hmacHex, sha256Hex,
//       claimNonce(nonce) -> true when first seen (replay guard)
export function verifyZeCallback(body, deps) {
  const config = deps.config();
  if (!config || !body || typeof body !== 'object') return null;
  const { timestamp, nonce, signature, event_json: eventJson } = body;
  if (!Number.isSafeInteger(timestamp)
    || Math.abs(deps.nowMs() / 1000 - timestamp) > 300) return null;
  if (!ZE_NONCE.test(nonce || '') || !ZE_SIGNATURE.test(signature || '')) return null;
  if (typeof eventJson !== 'string' || eventJson.length > 4096) return null;
  const expected = deps.hmacHex(config.secret, zeCanonical(
    'POST', 'ze_group_callback', timestamp, nonce, deps.sha256Hex(eventJson)));
  // Both are fixed-length hex; compare without early exit.
  let diff = expected.length ^ signature.length;
  for (let i = 0; i < Math.min(expected.length, signature.length); i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  if (diff !== 0) return null;
  let event;
  try { event = JSON.parse(eventJson); } catch { return null; }
  if (!event || !ZE_CALLBACK_TYPES.includes(event.type)
    || !zeRoomEnabled(config, event.room_id)
    || 'body' in event || 'text' in event) return null;
  if (event.head_seq != null && (!Number.isSafeInteger(event.head_seq) || event.head_seq < 0)) return null;
  if (!deps.claimNonce(nonce)) return null;
  return {
    type: event.type,
    roomId: event.room_id,
    headSeq: event.head_seq ?? null,
    delivery: typeof event.delivery === 'string' ? event.delivery : null,
    clientMessageId: typeof event.client_message_id === 'string' ? event.client_message_id : null,
  };
}

// Drive backup snapshot shape. sha256 covers the exact messages JSON
// so a restore can verify integrity before posting anything back.
export function zeBackupSnapshot({ roomId, channelId, threadTs, createdAt, headSeq, messages }, sha256Hex) {
  return {
    v: 1,
    room_id: roomId,
    channel_id: channelId,
    thread_ts: threadTs,
    created_at: createdAt,
    head_seq: headSeq,
    count: messages.length,
    sha256: sha256Hex(JSON.stringify(messages)),
    messages,
  };
}

export function zeVerifyBackup(snapshot, roomId, sha256Hex) {
  if (!snapshot || snapshot.v !== 1 || snapshot.room_id !== roomId
    || !Array.isArray(snapshot.messages)
    || snapshot.count !== snapshot.messages.length
    || !ZE_SIGNATURE.test(snapshot.sha256 || '')) return false;
  if (sha256Hex(JSON.stringify(snapshot.messages)) !== snapshot.sha256) return false;
  // Rows must belong to this room and be in seq order; anything else
  // is not a snapshot this code wrote.
  let seq = 0;
  for (const row of snapshot.messages) {
    if (!row || row.room_id !== roomId || !Number.isSafeInteger(row.seq) || row.seq <= seq) return false;
    seq = row.seq;
  }
  return true;
}
