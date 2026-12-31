// Task 05: GAS side of the ze group store. All values are dummies;
// the ze service is a mock fetch, Slack/Drive are the group fixture.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import {
  createZeGroupClient, verifyZeCallback, zeAggregateDelivery, zeBackupSnapshot,
  zeCanonical, zeGroupConfig, zeRoomEnabled, zeVerifyBackup, zeViewerToken,
} from '../src/zeGroup.js';
import { doPost, scanGroupMentions } from '../src/Code.js';
import { installGroupFixture } from './helpers/groupFixture.js';

const SECRET = 'dummy-ze-secret-0123456789abcdef0123456789';
const ROOM = 'a'.repeat(32);
const sha256Hex = (t) => createHash('sha256').update(t).digest('hex');
const hmacHex = (secret, t) => createHmac('sha256', secret).update(t).digest('hex');
const props = (over = {}) => (key) => ({
  ZE_GROUP_ENABLED: 'true',
  ZE_GROUP_BASE_URL: 'https://ze.example.test/ze-group',
  ZE_GROUP_HMAC_SECRET: SECRET,
  ZE_GROUP_ROOMS: ROOM,
  ...over,
}[key] || null);

describe('ze config / flag', () => {
  it('is off unless explicitly enabled and fully configured', () => {
    expect(zeGroupConfig(props({ ZE_GROUP_ENABLED: '' }))).toBeNull();
    expect(zeGroupConfig(props({ ZE_GROUP_ENABLED: '1' }))).toBeNull();
    expect(zeGroupConfig(props({ ZE_GROUP_HMAC_SECRET: 'short' }))).toBeNull();
    expect(zeGroupConfig(props({ ZE_GROUP_BASE_URL: 'http://ze.example.test' }))).toBeNull();
    expect(zeGroupConfig(props({ ZE_GROUP_ROOMS: '' }))).toBeNull();
    expect(zeGroupConfig(props({ ZE_GROUP_ROOMS: 'not-a-room' }))).toBeNull();
  });

  it('enables only listed rooms, or every 32-hex room with *', () => {
    const config = zeGroupConfig(props());
    expect(zeRoomEnabled(config, ROOM)).toBe(true);
    expect(zeRoomEnabled(config, 'b'.repeat(32))).toBe(false);
    expect(zeRoomEnabled(config, 'group-uuid-0001')).toBe(false);
    const all = zeGroupConfig(props({ ZE_GROUP_ROOMS: '*' }));
    expect(zeRoomEnabled(all, 'b'.repeat(32))).toBe(true);
    expect(zeRoomEnabled(all, 'group-uuid-0001')).toBe(false);
    expect(config.browserUrl).toBe('https://ze.example.test/ze-group');
  });
});

describe('ze client signing', () => {
  const make = (fetchImpl, over = {}) => createZeGroupClient({
    config: () => zeGroupConfig(props(over)),
    fetch: fetchImpl,
    nowMs: () => 1798496000000,
    nonce: () => 'nonce-0123456789abcdef',
    hmacHex, sha256Hex,
  });

  it('signs method/path/timestamp/nonce/body digest like the RUNBOOK', () => {
    let seen;
    const client = make((url, params) => {
      seen = { url, params };
      return { status: 200, text: JSON.stringify({ ok: true, watching: true, reconcile: { ok: true, head_seq: 3 } }) };
    });
    const reply = client.watch(ROOM, 'CGROUP', '1798495730.183169');
    expect(reply.reconcile.head_seq).toBe(3);
    expect(seen.url).toBe('https://ze.example.test/ze-group/rooms/' + ROOM + '/watch');
    const body = JSON.stringify({ room_id: ROOM, channel_id: 'CGROUP', thread_ts: '1798495730.183169' });
    expect(seen.params.payload).toBe(body);
    expect(seen.params.headers['x-ze-timestamp']).toBe('1798496000');
    expect(seen.params.headers['x-ze-signature']).toBe(hmacHex(SECRET,
      zeCanonical('POST', '/rooms/' + ROOM + '/watch', 1798496000, 'nonce-0123456789abcdef', sha256Hex(body))));
  });

  it('never calls ze for a room the flag does not enable', () => {
    let calls = 0;
    const client = make(() => { calls++; throw new Error('must not fetch'); });
    expect(client.watch('b'.repeat(32), 'CGROUP', '1798495730.183169')).toBeNull();
    expect(calls).toBe(0);
  });

  it('rejects a reply carrying a body and hides failure details', () => {
    const withBody = make(() => ({ status: 200, text: JSON.stringify({ ok: true, body: 'secret text' }) }));
    expect(() => withBody.delivery(ROOM, 'gas:x', 'sent', 'msg:x')).toThrow('ze request failed');
    const failing = make(() => ({ status: 503, text: JSON.stringify({ ok: false, error: 'disabled' }) }));
    expect(() => failing.final(ROOM, 'CGROUP', '1798495730.183169')).toThrow('ze request failed');
  });

  it('aggregates delivery states monotonically', () => {
    const agg = (states) => zeAggregateDelivery(states.map((state) => ({ state })));
    expect(agg([])).toBe('sent');
    expect(agg(['pending'])).toBe('pending');
    expect(agg(['sent', 'pending'])).toBe('sent');
    expect(agg(['unknown', 'sent'])).toBe('unknown');
    expect(agg(['receipt', 'sent'])).toBe('receipt');
    expect(agg(['reply', 'receipt'])).toBe('reply');
    expect(agg(['final', 'failed'])).toBe('failed');
    expect(agg(['final', 'final'])).toBe('final');
  });
});

describe('viewer token and inbound callback', () => {
  it('mints a short-lived per-room token ze can verify with the secret', () => {
    const config = zeGroupConfig(props());
    const minted = zeViewerToken(config, ROOM, 1798496000000, hmacHex,
      (t) => Buffer.from(t, 'utf8').toString('base64url'));
    const [payload, signature] = minted.token.split('.');
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual(
      { v: 1, room: ROOM, exp: 1798496600 });
    expect(signature).toBe(hmacHex(SECRET, 'viewer\n' + ROOM + '\n1798496600'));
    expect(minted.token).not.toContain(SECRET);
    expect(zeViewerToken(config, 'b'.repeat(32), 0, hmacHex, (t) => t)).toBeNull();
  });

  const envelope = (event, over = {}) => {
    const timestamp = over.timestamp ?? 1798496000;
    const nonce = over.nonce ?? 'callback-nonce-0123456789';
    const eventJson = JSON.stringify(event);
    return {
      action: 'ze_group_callback', timestamp, nonce, event_json: eventJson,
      signature: over.signature ?? hmacHex(SECRET, zeCanonical(
        'POST', 'ze_group_callback', timestamp, nonce, sha256Hex(eventJson))),
    };
  };
  const deps = (seen = new Set()) => ({
    config: () => zeGroupConfig(props()),
    nowMs: () => 1798496000000,
    hmacHex, sha256Hex,
    claimNonce: (n) => (seen.has(n) ? false : (seen.add(n), true)),
  });

  it('accepts a signed metadata callback once', () => {
    const seen = new Set();
    const body = envelope({ type: 'head', room_id: ROOM, head_seq: 7 });
    expect(verifyZeCallback(body, deps(seen))).toMatchObject({ type: 'head', roomId: ROOM, headSeq: 7 });
    expect(verifyZeCallback(body, deps(seen))).toBeNull(); // replay
  });

  it('rejects stale, badly signed, body-carrying and unenabled callbacks', () => {
    expect(verifyZeCallback(envelope({ type: 'head', room_id: ROOM }, { timestamp: 1798495000 }), deps())).toBeNull();
    expect(verifyZeCallback(envelope({ type: 'head', room_id: ROOM }, { signature: '0'.repeat(64) }), deps())).toBeNull();
    expect(verifyZeCallback(envelope({ type: 'head', room_id: ROOM, body: 'text' }), deps())).toBeNull();
    expect(verifyZeCallback(envelope({ type: 'head', room_id: 'b'.repeat(32) }), deps())).toBeNull();
    expect(verifyZeCallback(envelope({ type: 'delete', room_id: ROOM }), deps())).toBeNull();
  });
});

describe('backup snapshot integrity', () => {
  const rows = [
    { seq: 1, room_id: ROOM, slack_ts: '1798495730.183169', body: 'one' },
    { seq: 2, room_id: ROOM, slack_ts: '1798495731.547219', body: 'two' },
  ];
  const snap = () => zeBackupSnapshot({
    roomId: ROOM, channelId: 'CGROUP', threadTs: '1798495730.183169',
    createdAt: '2026-12-29T00:00:00.000Z', headSeq: 2, messages: rows,
  }, sha256Hex);

  it('verifies its own snapshot and rejects tampering', () => {
    expect(zeVerifyBackup(snap(), ROOM, sha256Hex)).toBe(true);
    const tampered = snap();
    tampered.messages = [{ ...rows[0], body: 'changed' }, rows[1]];
    expect(zeVerifyBackup(tampered, ROOM, sha256Hex)).toBe(false);
    expect(zeVerifyBackup(snap(), 'b'.repeat(32), sha256Hex)).toBe(false);
    const reordered = snap();
    reordered.messages = [rows[1], rows[0]];
    reordered.sha256 = sha256Hex(JSON.stringify(reordered.messages));
    expect(zeVerifyBackup(reordered, ROOM, sha256Hex)).toBe(false);
  });
});

// --- integration through the group fixture ---
const MSG = 'b'.repeat(32);
let f;
const api = (data, method) => f.api({ app: 'ai', ...data }, method);
const zeCalls = () => f.calls.filter((c) => c.type === 'ze');
const zePaths = () => zeCalls().map((c) => c.url.replace('https://ze.example.test/ze-group', ''));

function enableZe(handler) {
  Object.assign(f.settings, {
    ZE_GROUP_ENABLED: 'true',
    ZE_GROUP_BASE_URL: 'https://ze.example.test/ze-group',
    ZE_GROUP_HMAC_SECRET: SECRET,
    ZE_GROUP_ROOMS: ROOM,
  });
  f.options.zeFetch = handler || ((url, init) => {
    if (url.endsWith('/watch')) return { body: { ok: true, watching: true, reconcile: { ok: true, head_seq: 1 } } };
    if (url.endsWith('/final')) return { body: { ok: true, final_at: '2026-12-29T00:00:00.000Z', reconcile: { ok: true, head_seq: 9 } } };
    if (url.endsWith('/messages') && init.method === 'post') {
      return { body: { ok: true, duplicate: true, seq: 2, delivery: 'pending', marker: null, client_message_id: 'slack:CGROUP:1797670000.000002' } };
    }
    if (url.endsWith('/delivery')) return { body: { ok: true, duplicate: false, seq: 3, delivery: 'sent', marker: 'm' } };
    return { status: 404, body: { ok: false, error: 'not found' } };
  });
}

beforeEach(() => { f = installGroupFixture(); });
afterEach(() => f.dispose());

describe('group flow with ze flag', () => {
  it('flag off: no ze call anywhere in create/send/read', () => {
    f.options.zeFetch = () => { throw new Error('must not be called'); };
    expect(api({ action: 'group_create', clientGroupId: ROOM, title: 't' }).ok).toBe(true);
    expect(api({ action: 'group_send', groupId: ROOM, clientMessageId: MSG, text: '@Muse hi' }).ok).toBe(true);
    expect(api({ action: 'group_read', groupId: ROOM }, 'GET').ok).toBe(true);
    expect(zeCalls()).toHaveLength(0);
    expect(api({ action: 'group_ze_config', groupId: ROOM }).ze).toEqual({ enabled: false });
  });

  it('watch on create, message+delivery on send, relay+final on collect', () => {
    enableZe();
    expect(api({ action: 'group_create', clientGroupId: ROOM, title: 't' }).ok).toBe(true);
    expect(zePaths()).toEqual(['/rooms/' + ROOM + '/watch']);

    const sent = api({ action: 'group_send', groupId: ROOM, clientMessageId: MSG, text: '@Muse hi' });
    expect(sent.ok).toBe(true);
    const userPost = zeCalls().find((c) => c.url.endsWith('/messages'));
    const userBody = JSON.parse(userPost.init.payload);
    expect(userBody).toMatchObject({
      room_id: ROOM, channel_id: 'CGROUP', author: 'user', body: '@Muse hi',
      client_message_id: 'gas:' + ROOM + ':' + MSG,
    });
    expect(userPost.init.headers['x-ze-signature']).toMatch(/^[a-f0-9]{64}$/);
    const delivery = zeCalls().filter((c) => c.url.endsWith('/delivery'))
      .map((c) => JSON.parse(c.init.payload));
    expect(delivery.map((d) => d.delivery)).toContain('sent');
    // ze collected first: delivery addresses the stored slack: id.
    expect(delivery[0].client_message_id).toBe('slack:CGROUP:1797670000.000002');
    // Routing records still hold no body.
    expect(JSON.stringify(f.sheets.group_chat_records.rows)).not.toContain('@Muse hi');

    const route = f.writes.find((w) => w.channel === 'CMUSE');
    f.addReply('CMUSE', route.ts, '【Muse】（本回答）done', 'UOWNER');
    f.clearCollectDebounce();
    expect(api({ action: 'group_read', groupId: ROOM }, 'GET').ok).toBe(true);
    const relayPost = zeCalls().filter((c) => c.url.endsWith('/messages'))
      .map((c) => JSON.parse(c.init.payload)).find((b) => b.author === 'muse');
    expect(relayPost).toMatchObject({ body: 'done', delivery: 'final' });
    expect(zePaths()).toContain('/rooms/' + ROOM + '/final');
  });

  it('ze failure never blocks Slack; scan retries the pending watch', () => {
    enableZe(() => ({ status: 503, body: { ok: false, error: 'disabled' } }));
    expect(api({ action: 'group_create', clientGroupId: ROOM, title: 't' }).ok).toBe(true);
    expect(api({ action: 'group_send', groupId: ROOM, clientMessageId: MSG, text: 'hello' }).ok).toBe(true);
    const records = f.sheets.group_chat_records.rows.slice(1).map((r) => JSON.parse(r[1]));
    expect(records.find((r) => r.kind === 'root').ze.watch).toBe('pending');
    expect(records.find((r) => r.kind === 'msg').ze.state).toBe('pending');

    enableZe(); // ze back
    expect(scanGroupMentions().ok).toBe(true);
    const after = f.sheets.group_chat_records.rows.slice(1).map((r) => JSON.parse(r[1]));
    expect(after.find((r) => r.kind === 'root').ze.watch).toBe('ok');
  });

  it('group_ze_config mints a token without touching Slack', () => {
    enableZe();
    api({ action: 'group_create', clientGroupId: ROOM, title: 't' });
    const slackBefore = f.calls.filter((c) => c.type.startsWith('conversations.')).length;
    const res = api({ action: 'group_ze_config', groupId: ROOM });
    expect(res.ze.enabled).toBe(true);
    expect(res.ze.baseUrl).toBe('https://ze.example.test/ze-group');
    expect(res.ze.token.split('.')).toHaveLength(2);
    expect(f.calls.filter((c) => c.type.startsWith('conversations.')).length).toBe(slackBefore);
    expect(api({ action: 'group_ze_config', groupId: 'c'.repeat(32) }).ok).toBe(false);
  });

  it('all-room rollout keeps GAS fallback until watch registration succeeds; scan registers old and failed rooms', () => {
    // Room was created before the feature flag.
    expect(api({ action: 'group_create', clientGroupId: ROOM, title: 't' }).ok).toBe(true);
    enableZe(() => ({ status: 503, body: { ok: false, error: 'unavailable' } }));
    f.settings.ZE_GROUP_ROOMS = '*';
    const before = f.calls.length;
    expect(api({ action: 'group_ze_config', groupId: ROOM }).ze).toEqual({ enabled: false });
    expect(f.calls).toHaveLength(before);
    expect(scanGroupMentions().ok).toBe(true);
    expect(api({ action: 'group_ze_config', groupId: ROOM }).ze).toEqual({ enabled: false });
    enableZe();
    f.settings.ZE_GROUP_ROOMS = '*';
    delete f.settings.GROUP_SCAN_LAST_AT_MS;
    expect(scanGroupMentions().ok).toBe(true);
    expect(api({ action: 'group_ze_config', groupId: ROOM }).ze.enabled).toBe(true);
    const count = zeCalls().filter((c) => c.url.endsWith('/watch')).length;
    delete f.settings.GROUP_SCAN_LAST_AT_MS;
    expect(scanGroupMentions().ok).toBe(true);
    expect(zeCalls().filter((c) => c.url.endsWith('/watch'))).toHaveLength(count);
  });

  it('inbound callback records head metadata and rejects replay', () => {
    enableZe();
    api({ action: 'group_create', clientGroupId: ROOM, title: 't' });
    const eventJson = JSON.stringify({ type: 'head', room_id: ROOM, head_seq: 42 });
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = 'callback-nonce-0123456789';
    const body = {
      action: 'ze_group_callback', timestamp, nonce, event_json: eventJson,
      signature: hmacHex(SECRET, zeCanonical('POST', 'ze_group_callback', timestamp, nonce, sha256Hex(eventJson))),
    };
    const post = () => JSON.parse(doPost({ postData: { contents: JSON.stringify(body) } }).text);
    expect(post()).toMatchObject({ ok: true, head_seq: 42 });
    expect(post().ok).toBe(false); // replayed nonce
    const root = f.sheets.group_chat_records.rows.slice(1).map((r) => JSON.parse(r[1]))
      .find((r) => r.kind === 'root');
    expect(root.ze.headSeq).toBe(42);
  });

  it('acknowledges authenticated callbacks to deleted rooms without changing records or calling Slack', () => {
    enableZe();
    expect(api({ action: 'group_create', clientGroupId: ROOM, title: 't' }).ok).toBe(true);
    expect(api({ action: 'group_delete', groupId: ROOM }).ok).toBe(true);
    const rows = JSON.stringify(f.sheets.group_chat_records.rows);
    const calls = f.calls.length;
    const signed = (type, nonce, roomId = ROOM) => {
      const eventJson = JSON.stringify({ type, room_id: roomId, head_seq: 44 });
      const timestamp = Math.floor(Date.now() / 1000);
      return {
        action: 'ze_group_callback', timestamp, nonce, event_json: eventJson,
        signature: hmacHex(SECRET, zeCanonical('POST', 'ze_group_callback', timestamp, nonce, sha256Hex(eventJson))),
      };
    };
    const post = (body) => JSON.parse(doPost({ postData: { contents: JSON.stringify(body) } }).text);
    const final = signed('final', 'deleted-final-0123456789');
    expect(post(final)).toEqual({ ok: true, ignored: 'deleted', room_id: ROOM, head_seq: 44 });
    expect(post(final)).toMatchObject({ ok: false, error: 'unauthorized' });
    expect(post(signed('head', 'deleted-head-0123456789'))).toMatchObject({ ok: true, ignored: 'deleted' });
    expect(post({ ...signed('final', 'deleted-forged-0123456789'), signature: '0'.repeat(64) }))
      .toMatchObject({ ok: false, error: 'unauthorized' });
    f.settings.ZE_GROUP_ROOMS = '*';
    expect(post(signed('final', 'unknown-final-0123456789', 'c'.repeat(32))))
      .toMatchObject({ ok: false, error: 'group not found' });
    expect(JSON.stringify(f.sheets.group_chat_records.rows)).toBe(rows);
    expect(f.calls).toHaveLength(calls);
    expect(api({ action: 'group_read', groupId: ROOM }, 'GET').ok).toBe(false);
  });

  it('backs up to Drive with a manifest and restores by upsert', () => {
    const rows = [1, 2].map((seq) => ({
      seq, room_id: ROOM, channel_id: 'CGROUP', slack_ts: '179849573' + seq + '.000001',
      thread_ts: '1798495730.183169', client_message_id: 'gas:m' + seq, author: 'user',
      body: 'body ' + seq, attachments: [], created_at: '2026-12-29T00:00:00.000Z',
      edited_at: null, deleted_at: null, marker: 'msg:m' + seq, delivery: 'sent',
    }));
    const posted = [];
    enableZe((url, init) => {
      if (init.method === 'get') {
        return { body: { ok: true, messages: rows, next_seq: 2, has_more: false, head_seq: 2 } };
      }
      if (url.endsWith('/messages')) {
        posted.push(JSON.parse(init.payload));
        return { body: { ok: true, duplicate: posted.length > 1, seq: 3, delivery: 'sent', marker: 'm' } };
      }
      return { body: { ok: true, watching: true, reconcile: { ok: true, head_seq: 2 } } };
    });
    api({ action: 'group_create', clientGroupId: ROOM, title: 't' });
    const backup = api({ action: 'group_ze_backup', groupId: ROOM });
    expect(backup.ok).toBe(true);
    expect(backup.backup).toMatchObject({ count: 2, headSeq: 2 });
    expect(backup.backup.sha256).toBe(sha256Hex(JSON.stringify(rows)));

    const restore = api({ action: 'group_ze_restore', groupId: ROOM });
    expect(restore).toMatchObject({ ok: true, restore: { count: 2, applied: 1, duplicates: 1, conflicts: [] } });
    expect(posted.map((p) => p.body)).toEqual(['body 1', 'body 2']);
    expect(posted[0]).not.toHaveProperty('seq');

    // Corrupt the stored snapshot: restore must post nothing.
    const roomFolder = f.folders.getFoldersByName('API').next()
      .getFoldersByName('ze-group-backups').next()
      .getFoldersByName(ROOM).next();
    roomFolder.driveFiles[0].setContent('{"v":1,"room_id":"' + ROOM + '","messages":[],"count":0,"sha256":"'
      + '0'.repeat(64) + '"}');
    const before = posted.length;
    expect(api({ action: 'group_ze_restore', groupId: ROOM }).ok).toBe(false);
    expect(posted.length).toBe(before);
  });
});
