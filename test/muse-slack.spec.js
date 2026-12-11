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
    SLACK_DOT_CHANNEL_ID: 'DUMMYDOTCHANNEL',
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

describe('dot-slack conversations through the ask/answer API', () => {
  it('posts only to the configured Dot channel and collects only marked replies, once', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'dot-slack', prompt: 'check Dot' });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'pending', round: 1, engine: 'dot-slack' });
    expect(slackPosts).toHaveLength(1);
    expect(slackPosts[0].channel).toBe('DUMMYDOTCHANNEL');
    const rootTs = slackPosts[0].ts;
    threadMessages.push(
      { ts: '1700000010.000002', user: 'UOWNER', text: 'owner follow-up' },
      { ts: '1700000010.000003', user: 'UOWNER', text: '【Muse】wrong engine' },
      { ts: '1700000010.000004', user: 'UOWNER', text: 'quote 【Dot】not a prefix' },
      { ts: '1700000010.000005', user: 'UDOT', text: '【Dot】 Dot answer' },
    );
    Code.collectReplies();
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'check Dot'], ['in', 'Dot answer'],
    ]);
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: 'follow up' });
    expect(ans.engine).toBe('dot-slack');
    expect(slackPosts[1]).toMatchObject({ channel: 'DUMMYDOTCHANNEL', thread_ts: rootTs });
    expect(mailPosts).toHaveLength(0);
  });

  it('does not fall back to other destinations when the Dot channel is missing or shared', () => {
    for (const channel of [undefined, props.SLACK_MUSE_CHANNEL_ID, props.SLACK_INSTINCT_CHANNEL_ID]) {
      props.SLACK_DOT_CHANNEL_ID = channel;
      const result = post({ token: TOKEN, action: 'ask', engine: 'dot-slack', prompt: 'stop' });
      expect(result.ok).toBe(false);
    }
    expect(slackPosts).toHaveLength(0);
  });
});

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
    expect(mailPosts[0].subject).toContain('#muse');
    expect(mailPosts[0].message).toContain(res.id);
    expect(mailPosts[0].message).not.toContain('secret-ish request');
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: 'follow up' });
    expect(ans.ok).toBe(true);
    expect(mailPosts).toHaveLength(2);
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
