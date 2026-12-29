// Fake Apps Script boundaries for the group HTTP integration. No live I/O.
import { createHash, createHmac } from 'node:crypto';
import { doGet, doPost, issueSession } from '../../src/Code.js';

export function installGroupFixture() {
  const settings = {
    API_TOKEN: 'legacy-dummy-token', SPREADSHEET_ID: 'fake-sheet',
    SLACK_GROUP_CHANNEL_ID: 'CGROUP', SLACK_GROUP_CHANNEL_NAME: 'ai-group-test',
    SLACK_GROUP_WORKSPACE_DOMAIN: 'example.slack.com',
    SLACK_USER_TOKEN: 'dummy-slack-token', SLACK_OWNER_USER_ID: 'UOWNER',
    SLACK_MUSE_CHANNEL_ID: 'CMUSE', SLACK_INSTINCT_CHANNEL_ID: 'DINSTINCT',
    SLACK_DUET_CHANNEL_ID: 'CDUET', SLACK_DUET_REPLY_USER_ID: 'UDUET',
    DUET_NOTIFY_URL: 'https://dummy.example/notify', DUET_NOTIFY_TOKEN: 'fake-notify-key',
    MUSE_EMAIL: 'muse@example.test', GMAIL_GAS_URL: 'https://script.google.com/macros/s/FAKE/exec',
    GMAIL_GAS_API_TOKEN: 'fake-bridge-auth-token-0123456789abcdef',
  };
  const channels = {
    CGROUP: { id: 'CGROUP', name: 'ai-group-test', is_private: true },
    CMUSE: { id: 'CMUSE', name: 'muse', is_private: true },
    CDUET: { id: 'CDUET', name: 'duet', is_private: true },
    DINSTINCT: { id: 'DINSTINCT', is_im: true, user: 'UINSTINCT' },
  };
  const feeds = new Map(Object.keys(channels).map((channel) => [channel, []]));
  const writes = [];
  const calls = [];
  const files = new Map();
  const sheets = {};
  const cache = new Map();
  const cacheTtls = new Map();
  const options = {};
  let counter = 0;
  let uuid = 0;
  let flushes = 0;
  const timestamp = () => '1797670000.' + String(++counter).padStart(6, '0');
  const response = (obj, code = 200) => ({
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(obj),
  });
  function post(channel, text, thread) {
    const message = { text, user: 'UOWNER', ts: timestamp(), ...(thread ? { thread_ts: thread } : {}) };
    if (!feeds.has(channel)) throw new Error('unexpected mock write: ' + channel);
    feeds.get(channel).push(message);
    writes.push({ channel, ...message });
    return message;
  }

  function sheet() {
    const rows = [];
    return {
      rows, appendRow: (row) => rows.push([...row]),
      getLastRow: () => rows.length,
      getLastColumn: () => rows[0]?.length || 0,
      getDataRange: () => ({ getValues: () => rows.map((r) => [...r]) }),
      getRange: (r, c, h = 1, w = 1) => ({
        getValues: () => Array.from({ length: h }, (_, i) => Array.from(
          { length: w }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? '',
        )),
        setValue: (v) => { rows[r - 1][c - 1] = v; },
      }),
    };
  }

  const original = {};
  function stub(name, value) {
    original[name] = globalThis[name];
    globalThis[name] = value;
  }

  stub('ContentService', {
    MimeType: { JSON: 'application/json' },
    createTextOutput: (text) => ({ text, setMimeType() { return this; } }),
  });
  stub('PropertiesService', { getScriptProperties: () => ({
    getProperty: (key) => settings[key] || null,
    setProperty: (key, val) => { settings[key] = val; },
  }) });
  stub('SpreadsheetApp', {
    openById: () => ({
      getSheetByName: (name) => sheets[name] || null,
      insertSheet: (name) => (sheets[name] = sheet()),
    }),
    flush: () => { flushes++; },
  });
  stub('CacheService', { getScriptCache: () => ({
    get: (k) => cache.get(k),
    put: (k, v, ttl) => { cache.set(k, v); cacheTtls.set(k, ttl); },
  }) });
  stub('LockService', { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) });
  stub('Utilities', {
    getUuid: () => 'fake-0000-0000-0000-00000000000' + (++uuid),
    formatDate: (d) => d.toISOString().slice(0, 10),
    computeDigest: (_, input) => [...createHash('sha256').update(input).digest()],
    computeHmacSha256Signature: (input, secret) => [...createHmac('sha256', secret).update(input).digest()],
    base64EncodeWebSafe: (input) => Buffer.from(String(input), 'utf8').toString('base64url'),
    DigestAlgorithm: { SHA_256: 'sha256' },
    Charset: { UTF_8: 'utf8' },
  });

  function folder(children = {}) {
    const driveFiles = [];
    return {
      ...children,
      driveFiles,
      getFoldersByName: (name) => ({
        hasNext: () => Boolean(children[name]), next: () => children[name],
      }),
      createFolder: (name) => (children[name] = folder()),
      createFile: (name, content, mime) => {
        const file = {
          id: 'drive-file-' + (++uuid), name, content, mime, trashed: false,
          getId() { return this.id; },
          getName() { return this.name; },
          getBlob() { return { getDataAsString: () => this.content }; },
          setTrashed(v) { this.trashed = v; },
          setContent(v) { this.content = v; },
        };
        driveFiles.push(file);
        return file;
      },
      getFiles: () => {
        const list = driveFiles.filter((f) => !f.trashed);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => list[i++] };
      },
    };
  }
  const dest = folder({ getId: () => 'attachment-folder' });
  const folders = folder({ API: folder({ ai: dest }) });
  stub('DriveApp', {
    getRootFolder: () => folders,
    getFoldersByName: (name) => folders.getFoldersByName(name),
    createFolder: (name) => folders.createFolder(name),
    getFileById: (id) => {
      if (!files.has(id)) throw new Error('file unavailable');
      return {
        getName: () => files.get(id).name,
        getMimeType: () => files.get(id).mime,
        getParents: () => {
          let opened = false;
          return { hasNext: () => !opened, next: () => { opened = true; return dest; } };
        },
      };
    },
  });

  stub('UrlFetchApp', { fetch(url, init) {
    if (url === 'https://dummy.example/notify') {
      calls.push({ type: 'duet-wake', init });
      return response({ ok: true });
    }
    if (url === settings.GMAIL_GAS_URL) {
      calls.push({ type: 'muse-wake', body: JSON.parse(init.payload) });
      return response({ ok: true, sent: true, mode: 'live' });
    }
    if (options.zeFetch && url.startsWith('https://ze.example.test')) {
      calls.push({ type: 'ze', url, init });
      const r = options.zeFetch(url, init);
      return response(r.body, r.status || 200);
    }
    if (url === 'https://mcp.slack.com/mcp') {
      const { channel_id, message, thread_ts } = JSON.parse(init.payload).params.arguments;
      if (options.rejectRoute === channel_id) throw Error('fake connector transport failure');
      const stored = post(channel_id, message, thread_ts);
      if (options.loseRouteResult === channel_id) throw Error('fake lost connector response');
      return response({ jsonrpc: '2.0', result: { message_ts: stored.ts } });
    }
    const type = url.split('/').pop();
    const p = init.payload;
    calls.push({ type, params: p });
    if (type === 'conversations.info') return response({ ok: true, channel: channels[p.channel] });
    if (type === 'chat.postMessage') {
      options.beforeGroupPost?.(p, flushes, sheets.group_chat_records?.rows);
      const m = post(p.channel, p.text, p.thread_ts);
      if (options.loseSharedResult) throw Error('fake lost Slack response');
      return response({ ok: true, channel: p.channel, ts: m.ts });
    }
    if (type === 'conversations.replies' || type === 'conversations.history') {
      if (options.failRead === p.channel) return response({ ok: false, error: 'ratelimited' });
      const all = feeds.get(p.channel) || [];
      const inWindow = (m) => (!p.oldest || (p.inclusive === 'false' ? m.ts > p.oldest : m.ts >= p.oldest))
        && (!p.latest || (p.inclusive === 'false' ? m.ts < p.latest : m.ts <= p.latest));
      const list = type === 'conversations.replies'
        ? all.filter((m) => (m.ts === p.ts || m.thread_ts === p.ts) && inWindow(m))
        : all.filter((m) => !m.thread_ts && inWindow(m)).slice().reverse();
      const offset = p.cursor ? Number(p.cursor.replace('page', '')) : 0;
      const limit = options.pageSize || Number(p.limit);
      return response({ ok: true, channel: p.channel, messages: list.slice(offset, offset + limit),
        response_metadata: { next_cursor: offset + limit < list.length ? 'page' + (offset + limit) : '' } });
    }
    throw new Error('unexpected mock URL: ' + url);
  } });

  const { sessionToken } = issueSession();
  const api = (body, method = 'POST') => JSON.parse((method === 'GET'
    ? doGet({ parameter: { sessionToken, ...body } })
    : doPost({ postData: { contents: JSON.stringify({ sessionToken, ...body }) } })).text);

  return {
    api, sessionToken, settings, channels, feeds, writes, calls, files, sheets, cache, cacheTtls, options, folders,
    addReply: (channel, thread, text, user, extra = {}) =>
      feeds.get(channel).push({ ts: timestamp(), thread_ts: thread, text, user, ...extra }),
    clearCollectDebounce() {
      for (const key of cache.keys()) if (key.startsWith('group-collect:')) cache.delete(key);
    },
    dispose: () => Object.entries(original).forEach(([name, value]) => {
      if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
    }),
  };
}
