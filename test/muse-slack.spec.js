import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// muse-slack engine: ask posts to the owner's private Muse
// request channel, and Muse's marked thread replies are collected
// as assistant messages. All fixtures are dummy data.

const TOKEN = 'dummy-api-token';
let props;
let sheets;
let uuidCounter;
let slackPosts;
let threadMessages;
let tsCounter;
let driveFiles;
let slackFileFetches;
let slackFileResponse;
let mailPosts;
let mailFails;

function makeSheet(name) {
  return {
    name,
    rows: [],
    appendRow(row) {
      // Sheets stores a numeric-looking string as a float and
      // reads back a truncated value; mirror that here.
      this.rows.push(row.map((v) => (
        typeof v === 'string' && /^\d+\.\d+$/.test(v) ? parseFloat(v) : v
      )));
    },
    getLastRow() { return this.rows.length; },
    getLastColumn() { return this.rows.reduce((n, r) => Math.max(n, r.length), 0); },
    getDataRange() {
      const self = this;
      return { getValues: () => self.rows.map((r) => [...r]) };
    },
    getRange(row, col, numRows = 1, numCols = 1) {
      const self = this;
      return {
        setValue: (v) => { self.rows[row - 1][col - 1] = v; },
        setNumberFormat: () => {},
        getValues: () => Array.from({ length: numRows }, (_, i) => Array.from(
          { length: numCols },
          (_, j) => (self.rows[row - 1 + i] || [])[col - 1 + j] ?? '',
        )),
      };
    },
    deleteRow(row) { this.rows.splice(row - 1, 1); },
  };
}

beforeEach(() => {
  props = {
    API_TOKEN: TOKEN,
    MUSE_EMAIL: 'claude@example.com',
    SPREADSHEET_ID: 'dummy-sheet-id',
    SLACK_USER_TOKEN: 'dummy-slack-token',
    SLACK_INSTINCT_CHANNEL_ID: 'DUMMYDM',
    SLACK_MUSE_CHANNEL_ID: 'DUMMYCHANNEL',
    GMAIL_GAS_URL: 'https://script.google.com/macros/s/DUMMYEXEC/exec',
    GMAIL_GAS_API_TOKEN: 'dummy-bridge-token-0123456789abcdef',
  };
  sheets = {};
  uuidCounter = 0;
  slackPosts = [];
  threadMessages = [];
  tsCounter = 0;
  driveFiles = [];
  slackFileFetches = [];
  slackFileResponse = null;
  mailPosts = [];
  mailFails = false;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));

  global.ContentService = {
    createTextOutput: vi.fn((text) => {
      const out = { text, setMimeType: vi.fn(() => out) };
      return out;
    }),
    MimeType: { JSON: 'application/json', XML: 'application/xml' },
  };
  global.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => props[k] ?? null,
      setProperty: (k, v) => { props[k] = v; },
    }),
  };
  global.Utilities = {
    formatDate: vi.fn((date, _tz, pattern) => {
      const jst = new Date(new Date(date).getTime() + 9 * 60 * 60 * 1000);
      if (pattern === 'yyyy-MM-dd') return jst.toISOString().slice(0, 10);
      return jst.toISOString();
    }),
    getUuid: vi.fn(() => `uuid-${++uuidCounter}`),
    computeDigest: vi.fn(() => [1, 2, 3]),
    base64Encode: vi.fn(() => 'cachekey'),
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
  };
  global.SpreadsheetApp = {
    openById: vi.fn(() => ({
      getSheetByName: (name) => sheets[name] ?? null,
      insertSheet: (name) => { sheets[name] = makeSheet(name); return sheets[name]; },
    })),
    create: vi.fn(() => ({ getId: () => 'created-id', getUrl: () => 'https://example.invalid/sheet' })),
  };
  global.ScriptApp = {
    getProjectTriggers: vi.fn(() => []),
    newTrigger: vi.fn(() => ({
      timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }),
    })),
    deleteTrigger: vi.fn(),
  };
  global.LockService = {
    getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
  };
  global.CacheService = {
    getScriptCache: () => ({ get: () => null, put: vi.fn() }),
  };
  global.DriveApp = {
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
    getFoldersByName: () => ({ hasNext: () => false }),
    createFolder: () => ({
      getFoldersByName: () => ({ hasNext: () => false }),
      createFolder: () => ({
        createFile: (blob) => {
          const file = {
            id: `drive-${driveFiles.length + 1}`,
            name: blob.name,
            getId() { return this.id; },
            getName() { return this.name; },
            setSharing: vi.fn(),
          };
          driveFiles.push(file);
          return file;
        },
      }),
    }),
  };
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      const reply = (obj) => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify(obj),
      });
      if (url === 'https://mcp.slack.com/mcp') {
        // Slack's official MCP server: JSON-RPC tools/call for
        // slack_send_message, answered with a JSON text content
        // item carrying message_link and message_context.
        const rpc = JSON.parse(options.payload);
        expect(rpc.method).toBe('tools/call');
        expect(rpc.params.name).toBe('slack_send_message');
        const args = rpc.params.arguments;
        const ts = `170000000${++tsCounter}.000001`;
        slackPosts.push({
          channel: args.channel_id, text: args.message,
          thread_ts: args.thread_ts, ts,
        });
        threadMessages.push({ ts, user: 'UOWNER', text: args.message });
        return reply({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                message_link: `https://example.invalid/archives/${args.channel_id}/p${ts.replace('.', '')}`,
                message_context: { message_ts: ts, channel_id: args.channel_id },
              }),
            }],
          },
        });
      }
      if (url === 'https://slack.com/api/conversations.replies') {
        const ts = options.payload && options.payload.ts;
        if (!threadMessages.some((m) => m.ts === ts)) {
          return reply({ ok: false, error: 'thread_not_found' });
        }
        return reply({ ok: true, messages: threadMessages });
      }
      if (url === 'https://slack.com/api/auth.test') {
        return reply({ ok: true, user_id: 'UOWNER' });
      }
      if (url.startsWith('https://files.slack.com/')) {
        slackFileFetches.push({ url, headers: options.headers });
        if (slackFileResponse) return slackFileResponse;
        return {
          getResponseCode: () => 200,
          getBlob: () => ({
            name: '',
            getBytes: () => [1, 2, 3],
            setName(n) { this.name = n; },
            setContentType() {},
          }),
        };
      }
      if (url === 'https://script.google.com/macros/s/DUMMYEXEC/exec') {
        const body = JSON.parse(options.payload);
        mailPosts.push(body);
        if (mailFails) return reply({ ok: false, error: 'send_failed' });
        return reply({ ok: true, mode: 'live', sent: true });
      }
      if (url === 'https://slack.com/api/conversations.history') {
        return reply({ ok: true, messages: threadMessages });
      }
      throw new Error('unexpected fetch: ' + url);
    }),
  };
  global.Logger = { log: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
});

function post(body) {
  const out = Code.doPost({ postData: { contents: JSON.stringify(body) } });
  return JSON.parse(out.text);
}

function get(params) {
  const out = Code.doGet({ parameter: params });
  return JSON.parse(out.text);
}

describe('muse-slack conversations through the ask/answer API', () => {
  it('posts a muse-slack ask to the request channel and stores it pending', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'pending', round: 1, engine: 'muse-slack' });
    expect(slackPosts).toHaveLength(1);
    expect(slackPosts[0].channel).toBe('DUMMYCHANNEL');
    expect(slackPosts[0].text).toBe('please check');
    expect(slackPosts[0].thread_ts).toBeUndefined();

    const list = get({ token: TOKEN, action: 'list' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].engine).toBe('muse-slack');
  });

  it('collects only marked replies, with the marker stripped', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    // Muse replies under the owner's own account, marked.
    threadMessages.push({ ts: '1700000010.000002', user: 'UOWNER', text: '【Muse】the answer' });
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'the answer'],
    ]);
  });

  it('never collects the owner\'s own unmarked posts as replies', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    // Typed by the owner in the Slack thread itself, and an
    // unmarked post from anyone else: neither is a Muse reply.
    threadMessages.push({ ts: '1700000010.000009', user: 'UOWNER', text: 'typed in slack' });
    threadMessages.push({ ts: '1700000020.000009', user: 'UOTHER', text: 'someone else' });
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.status).toBe('pending');
    expect(detail.messages.map((m) => m.direction)).toEqual(['out']);
  });

  it('keeps collecting after a first marked reply (acknowledgement then answer)', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    threadMessages.push({ ts: '1700000010.000002', user: 'UOWNER', text: '【Muse】checking' });
    Code.collectReplies();
    threadMessages.push({ ts: '1700000120.000003', user: 'UOWNER', text: '【Muse】 the answer' });
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'checking'],
      ['in', 'the answer'],
    ]);
  });

  it('posts a follow-up into the same Slack thread', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'first' });
    const rootTs = slackPosts[0].ts;
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: 'follow up' });
    expect(ans).toEqual({ ok: true, id: res.id, status: 'pending', round: 2, engine: 'muse-slack' });
    expect(slackPosts).toHaveLength(2);
    expect(slackPosts[1].channel).toBe('DUMMYCHANNEL');
    expect(slackPosts[1].thread_ts).toBe(rootTs);
  });

  it('accepts the translate kind and lists it with the translate history', () => {
    const res = post({
      token: TOKEN, action: 'ask', engine: 'muse-slack', kind: 'translate', prompt: 'translate me',
    });
    expect(res.ok).toBe(true);
    expect(res.engine).toBe('muse-slack');
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
    const translates = get({ token: TOKEN, action: 'list', kind: 'translate' });
    expect(translates.requests).toHaveLength(1);
    expect(translates.requests[0].engine).toBe('muse-slack');
  });

  it('fails clearly while the channel property is unset', () => {
    delete props.SLACK_MUSE_CHANNEL_ID;
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('SLACK_MUSE_CHANNEL_ID');
    expect(slackPosts).toHaveLength(0);
  });

  it('does not need the instinct channel property', () => {
    delete props.SLACK_INSTINCT_CHANNEL_ID;
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    expect(res.ok).toBe(true);
    threadMessages.push({ ts: '1700000010.000002', user: 'UOWNER', text: '【Muse】the answer' });
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('replied');
  });

  it('sends a mail nudge on muse-slack ask and follow-up, without the request text', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'secret-ish request' });
    expect(res.ok).toBe(true);
    expect(mailPosts).toHaveLength(1);
    expect(mailPosts[0].action).toBe('bridge_send');
    expect(mailPosts[0].to).toBe('claude@example.com');
    expect(mailPosts[0].subject).toBe('zegs.slack.com の #muse に未返信のリクエストがあります');
    expect(mailPosts[0].message).toContain('未返信のスレッドに確実に返信してください');
    expect(mailPosts[0].message).toContain('新しいリクエストです。');
    expect(mailPosts[0].message).toContain(res.id);
    expect(mailPosts[0].message).not.toContain('secret-ish request');
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: 'follow up' });
    expect(ans.ok).toBe(true);
    expect(mailPosts).toHaveLength(2);
    expect(mailPosts[1].subject).toBe('zegs.slack.com の #muse に未返信のリクエストがあります');
    expect(mailPosts[1].message).toContain('会話の続きです。');
    expect(mailPosts[1].message).toContain(res.id);
    expect(mailPosts[1].message).not.toContain('follow up');
  });

  it('still accepts the request when the mail nudge fails', () => {
    mailFails = true;
    const res = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'please check' });
    expect(res.ok).toBe(true);
    expect(slackPosts).toHaveLength(1);
    expect(mailPosts).toHaveLength(1);
  });

  it('does not send a mail nudge for instinct', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    expect(res.ok).toBe(true);
    expect(mailPosts).toHaveLength(0);
  });
});

describe('Duet chat routing', () => {
  let destination;
  let routeCalls;
  let responseChannel;
  beforeEach(() => {
    props.SLACK_DUET_CHANNEL_ID = 'GDUET';
    props.SLACK_DUET_REPLY_USER_ID = 'UDUET';
    destination = { id: 'GDUET', name: 'duet', is_private: true };
    routeCalls = [];
    responseChannel = undefined;
    const previous = global.UrlFetchApp.fetch.getMockImplementation();
    global.UrlFetchApp.fetch.mockImplementation((url, options) => {
      routeCalls.push({ url, channel: options.payload && options.payload.channel, headers: options.headers });
      const reply = (data) => ({ getResponseCode: () => 200, getContentText: () => JSON.stringify(data) });
      if (url.endsWith('/conversations.info')) return reply({ ok: true, channel: destination });
      if (url.endsWith('/conversations.replies') && responseChannel) {
        return reply({ ok: true, channel: responseChannel, messages: threadMessages });
      }
      return previous(url, options);
    });
  });

  const askDuet = (extra = {}) => post({
    token: TOKEN, action: 'ask', engine: 'duet', prompt: 'hello Duet', ...extra,
  });

  it('advertises Duet only for the authenticated primary chat list with valid config', () => {
    expect(get({ token: TOKEN, action: 'list' }).capabilities).toEqual({ duet: true });
    expect(get({ token: TOKEN, action: 'list', app: 'another' }).capabilities).toBeUndefined();
    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).capabilities).toBeUndefined();
    expect(get({ action: 'list' }).capabilities).toBeUndefined();
    props.SLACK_DUET_REPLY_USER_ID = '';
    expect(get({ token: TOKEN, action: 'list' }).capabilities).toBeUndefined();
    expect(askDuet().ok).toBe(false);
    props.SLACK_DUET_REPLY_USER_ID = 'UDUET';
    props.SLACK_DUET_CHANNEL_ID = props.SLACK_MUSE_CHANNEL_ID;
    expect(askDuet().ok).toBe(false);
    expect(routeCalls).toHaveLength(0);
  });

  it('refuses translation, other apps, reserved prefixes and a mismatched destination', () => {
    expect(askDuet({ kind: 'translate' }).ok).toBe(false);
    expect(askDuet({ app: 'another' }).ok).toBe(false);
    expect(askDuet({ prompt: '【Duet】not an answer' }).ok).toBe(false);
    destination.is_private = false;
    expect(askDuet().ok).toBe(false);
    destination.is_private = true;
    destination.name = 'different-channel';
    expect(askDuet().ok).toBe(false);
    expect(routeCalls.every(({ url }) => url.endsWith('/conversations.info'))).toBe(true);
    expect(slackPosts).toHaveLength(0);
    expect(mailPosts).toHaveLength(0);
  });

  it('routes asks and answers to Duet only and preserves engine in list and detail', () => {
    const first = askDuet({ kind: 'chat' });
    expect(first).toMatchObject({ ok: true, engine: 'duet', status: 'pending' });
    expect(get({ token: TOKEN, action: 'list' }).requests[0].engine).toBe('duet');
    expect(get({ token: TOKEN, action: 'result', id: first.id, collect: '0' }).engine).toBe('duet');
    expect(post({ token: TOKEN, action: 'answer', id: first.id, text: 'more', engine: 'duet' })).toMatchObject({ ok: true, engine: 'duet', round: 2 });
    expect(slackPosts.map((message) => message.channel)).toEqual(['GDUET', 'GDUET']);
    expect(slackPosts[1].thread_ts).toBe(slackPosts[0].ts);
    expect(get({ token: TOKEN, action: 'result', id: first.id, app: 'another' }).ok).toBe(false);
    expect(mailPosts).toHaveLength(0);
    const muse = post({ token: TOKEN, action: 'ask', engine: 'muse-slack', prompt: 'muse' });
    expect(muse.ok).toBe(true);
    expect(post({ token: TOKEN, action: 'answer', id: muse.id, text: 'more', engine: 'duet' }).ok).toBe(false);
    expect(slackPosts).toHaveLength(3);
  });

  it('fetches the Duet notify URL on ask and answer, and tolerates its failure', () => {
    props.DUET_NOTIFY_URL = 'https://notify.example.test/duet/async';
    props.DUET_NOTIFY_TOKEN = 'dummy-notify-token';
    const first = askDuet();
    expect(first.ok).toBe(true);
    const notifyCalls = routeCalls.filter(({ url }) => url === props.DUET_NOTIFY_URL);
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].headers).toEqual({ 'X-Api-Token': 'dummy-notify-token' });
    expect(post({ token: TOKEN, action: 'answer', id: first.id, text: 'more', engine: 'duet' }).ok).toBe(true);
    expect(routeCalls.filter(({ url }) => url === props.DUET_NOTIFY_URL)).toHaveLength(2);
  });

  it('accepts only marked replies by the configured sender in the exact thread and channel', () => {
    props.SLACK_DUET_REPLY_USER_ID = 'UOWNER';
    const first = askDuet();
    const threadTs = slackPosts[0].ts;
    threadMessages[0].text = '【Duet】outgoing root';
    const append = (offset, extra) => threadMessages.push({
      ts: `1700000010.00000${offset}`, thread_ts: threadTs, user: 'UOWNER',
      text: '【Duet】 verified reply', ...extra,
    });
    append(1, { user: 'UOTHER' });
    append(2, { thread_ts: '1700000000.000001' });
    append(3, { channel: 'GOTHER' });
    append(4, { text: 'unmarked' });
    append(5, {});
    responseChannel = 'GOTHER';
    expect(Code.collectSlackReplies({ id: first.id, engine: 'duet' }, new Set())).toBe(false);
    responseChannel = undefined;
    const result = get({ token: TOKEN, action: 'result', id: first.id });
    expect(result.messages.filter((message) => message.direction === 'in').map((message) => message.text)).toEqual(['verified reply']);
  });
});

//
// Both routes use the Slack collector, but differ in how they verify their
// destination and replies. Exercise each through the public GAS entry points.
describe.each([
  { engine: 'muse-slack', channel: 'DUMMYCHANNEL', user: 'UOWNER', marker: '【Muse】' },
  { engine: 'duet', channel: 'GDUET', user: 'UDUET', marker: '【Duet】' },
])('$engine collection over repeated Slack reads', ({ engine, channel, user, marker }) => {
  let replyReads;
  let replyFailure;
  let logError;

  beforeEach(() => {
    // Keep the mock Slack times within the collector's retention window.
    vi.setSystemTime(new Date(1700000030 * 1000));
    props.SLACK_DUET_CHANNEL_ID = 'GDUET';
    props.SLACK_DUET_REPLY_USER_ID = 'UDUET';
    replyReads = [];
    replyFailure = null;
    logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = global.UrlFetchApp.fetch.getMockImplementation();
    global.UrlFetchApp.fetch.mockImplementation((url, options) => {
      const json = (body, status = 200) => ({
        getResponseCode: () => status,
        getContentText: () => JSON.stringify(body),
      });
      if (url === 'https://slack.com/api/conversations.info') {
        return json({
          ok: true, channel: { id: 'GDUET', name: 'duet', is_private: true },
        });
      }
      if (url === 'https://slack.com/api/conversations.replies') {
        replyReads.push({ channel: options.payload.channel, ts: options.payload.ts });
        if (replyFailure) return json({ ok: false, error: 'temporarily_unavailable' }, replyFailure);
      }
      return previous(url, options);
    });
  });

  afterEach(() => logError.mockRestore());

  const ask = () => {
    const result = post({ token: TOKEN, action: 'ask', engine, prompt: 'question' });
    expect(result).toMatchObject({ ok: true, engine, status: 'pending', round: 1 });
    return result.id;
  };

  const detail = (id, collect = '0') => get({ token: TOKEN, action: 'result', id, collect });
  const incoming = (result) => result.messages.filter(({ direction }) => direction === 'in');
  const reply = (ts, text) => ({
    ts, thread_ts: slackPosts[0].ts, channel, user, text: marker + ' ' + text,
  });

  it('collects an acknowledgment and later answers without duplicating Slack replays', () => {
    const id = ask();
    const ack = reply('1700000001.000002', 'checking');
    const firstAnswer = reply('1700000001.000003', 'done');
    threadMessages.push(ack);
    Code.collectReplies();
    expect(detail(id).status).toBe('replied');
    expect(incoming(detail(id)).map(({ text }) => text)).toEqual(['checking']);

    threadMessages.push(firstAnswer, { ...firstAnswer });
    Code.collectReplies();
    expect(incoming(detail(id)).map(({ text, round }) => [text, round])).toEqual([
      ['checking', 1], ['done', 1],
    ]);

    expect(post({ token: TOKEN, action: 'answer', engine, id, text: 'follow-up' }))
      .toMatchObject({ ok: true, status: 'pending', round: 2 });
    // A new reply may repeat the previous text; deduplication is by Slack ID.
    threadMessages.push(reply('1700000002.000002', 'done'));
    Code.collectReplies();
    Code.collectReplies();
    expect(detail(id).status).toBe('replied');
    expect(incoming(detail(id)).map(({ text, round }) => [text, round])).toEqual([
      ['checking', 1], ['done', 1], ['done', 2],
    ]);
    expect(replyReads).toEqual(Array(4).fill({ channel, ts: slackPosts[0].ts }));
  });

  it('preserves stored state during a provider outage and recovers on a later read', () => {
    const id = ask();
    threadMessages.push(reply('1700000010.000001', 'recovered'));
    replyFailure = 503;
    Code.collectReplies();
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('collectReplies failed'));
    const during = detail(id, '1');
    expect(during).toMatchObject({ ok: true, status: 'pending', engine });
    expect(during.messages.map(({ direction, text }) => [direction, text])).toEqual([
      ['out', 'question'],
    ]);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('collectSlackOnRead failed'));

    replyFailure = null;
    const recovered = detail(id, '1');
    expect(recovered.status).toBe('replied');
    expect(incoming(recovered).map(({ text }) => text)).toEqual(['recovered']);
    expect(detail(id)).toEqual(recovered);
    Code.collectReplies();
    expect(incoming(detail(id))).toHaveLength(1);
    expect(replyReads).toEqual(Array(4).fill({ channel, ts: slackPosts[0].ts }));
    expect(slackPosts).toHaveLength(1);
  });

  it('backfills a reply attachment after a transient download failure, once only', () => {
    const id = ask();
    const imageUrl = 'https://files.slack.com/files-pri/DUMMY/shot.png';
    threadMessages.push({
      ...reply('1700000010.000001', 'see image'),
      subtype: 'file_share',
      files: [{ name: 'shot.png', mimetype: 'image/png', size: 3, url_private: imageUrl }],
    });
    slackFileResponse = { getResponseCode: () => 503 };
    Code.collectReplies();
    expect(incoming(detail(id))).toMatchObject([{ text: 'see image', attachments: [] }]);
    expect(driveFiles).toHaveLength(0);

    slackFileResponse = null;
    Code.collectReplies();
    Code.collectReplies();
    expect(incoming(detail(id))).toMatchObject([{
      text: 'see image',
      attachments: [{ name: 'shot.png', fileId: 'drive-1' }],
    }]);
    expect(slackFileFetches.map(({ url }) => url)).toEqual([imageUrl, imageUrl]);
    expect(driveFiles).toHaveLength(1);
  });
});
