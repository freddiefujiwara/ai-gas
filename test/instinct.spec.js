import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// instinct engine: ask posts to the Slack DM, thread replies are
// collected as assistant messages. All fixtures are dummy data.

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
  };
  sheets = {};
  uuidCounter = 0;
  slackPosts = [];
  threadMessages = [];
  tsCounter = 0;
  driveFiles = [];
  slackFileFetches = [];
  slackFileResponse = null;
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

describe('instinct conversations through the ask/answer API', () => {
  it('posts an instinct ask to the Slack DM and stores it pending', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'pending', round: 1, engine: 'instinct' });
    expect(slackPosts).toHaveLength(1);
    expect(slackPosts[0].channel).toBe('DUMMYDM');
    expect(slackPosts[0].text).toBe('please check');
    expect(slackPosts[0].thread_ts).toBeUndefined();

    const list = get({ token: TOKEN, action: 'list' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].engine).toBe('instinct');
  });

  it('lists the newest incoming message id per conversation', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    let list = get({ token: TOKEN, action: 'list' });
    expect(list.requests[0].last_reply_id).toBe('');
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'ack' });
    Code.collectReplies();
    threadMessages.push({ ts: '1700000020.000003', user: 'UINSTINCT', text: 'answer' });
    Code.collectReplies();
    list = get({ token: TOKEN, action: 'list' });
    expect(list.requests[0].id).toBe(res.id);
    expect(list.requests[0].last_reply_id).toBe('1700000020.000003');
  });

  it('accepts up to 20000 characters for instinct ask and answer, and rejects more', () => {
    const long = 'あ'.repeat(20000);
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: long });
    expect(res.ok).toBe(true);
    expect(slackPosts[0].text).toHaveLength(20000);
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: long });
    expect(ans.ok).toBe(true);
    expect(slackPosts).toHaveLength(2);
    expect(post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: long + 'x' }).error).toMatch(/too long/);
    expect(post({ token: TOKEN, action: 'answer', id: res.id, text: long + 'x' }).error).toMatch(/too long/);
    expect(slackPosts).toHaveLength(2);
  });

  it('keeps the Muse limit at 4000 characters', () => {
    expect(Code.MAX_PROMPT_LENGTH).toBe(4000);
    expect(Code.INSTINCT_MAX_PROMPT_LENGTH).toBe(20000);
  });

  it('collects thread replies, including the answer after an acknowledgement', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'checking' });
    Code.collectReplies();
    let detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'checking'],
    ]);

    // the real answer lands minutes later, after the acknowledgement
    threadMessages.push({ ts: '1700000120.000003', user: 'UINSTINCT', text: 'the answer' });
    Code.collectReplies();
    detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'checking'],
      ['in', 'the answer'],
    ]);
  });

  it('never collects a message the owner typed in Slack as a reply', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    // The owner answers in the Slack thread itself (not from /ai),
    // so this ts is none of the outgoing ones.
    threadMessages.push({ ts: '1700000010.000009', user: 'UOWNER', text: 'typed in slack' });
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('pending');
    expect(detail.messages.map((m) => m.direction)).toEqual(['out']);
    // The owner id comes from auth.test once and is then cached in
    // the script properties.
    expect(props.SLACK_OWNER_USER_ID).toBe('UOWNER');
    const authCalls = global.UrlFetchApp.fetch.mock.calls
      .filter((c) => c[0] === 'https://slack.com/api/auth.test');
    expect(authCalls).toHaveLength(1);

    // A real instinct reply in the same thread is still collected.
    threadMessages.push({ ts: '1700000020.000009', user: 'UINSTINCT', text: 'real answer' });
    Code.collectReplies();
    const after = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(after.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'real answer'],
    ]);
    // Still no second auth.test: the cached owner id was reused.
    expect(global.UrlFetchApp.fetch.mock.calls
      .filter((c) => c[0] === 'https://slack.com/api/auth.test')).toHaveLength(1);
  });


  it('collects on result read even without the polling trigger', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'the answer' });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'the answer'],
    ]);
  });

  it('files a late reply under the round of the question it follows', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'first' });
    // the owner sends round 2 before the answer to round 1 is collected
    post({ token: TOKEN, action: 'answer', id: res.id, text: 'second' });
    // the answer to round 1 was posted between the two questions
    threadMessages.splice(1, 0, { ts: '1700000001.500000', user: 'UINSTINCT', text: 'answer to first' });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    // rows are stored in arrival order; the app sorts by round
    const reply = detail.messages.find((m) => m.direction === 'in');
    expect(reply.text).toBe('answer to first');
    expect(reply.round).toBe(1);
  });

  it('skips the Slack collection when result is read with collect=0', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'the answer' });
    const fast = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(fast.messages.map((m) => m.direction)).toEqual(['out']);
    const full = get({ token: TOKEN, action: 'result', id: res.id });
    expect(full.messages.map((m) => m.direction)).toEqual(['out', 'in']);
  });

  it('posts a follow-up into the same Slack thread', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'first' });
    const rootTs = slackPosts[0].ts;
    const ans = post({ token: TOKEN, action: 'answer', id: res.id, text: 'follow up' });
    expect(ans).toEqual({ ok: true, id: res.id, status: 'pending', round: 2, engine: 'instinct' });
    expect(slackPosts).toHaveLength(2);
    expect(slackPosts[1].thread_ts).toBe(rootTs);
    expect(slackPosts[1].text).toBe('follow up');
  });

  it('fails clearly while the Slack properties are unset', () => {
    delete props.SLACK_USER_TOKEN;
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('SLACK_USER_TOKEN');
    expect(slackPosts).toHaveLength(0);
  });

  it('accepts the translate kind and lists it with the translate history', () => {
    const res = post({
      token: TOKEN, action: 'ask', engine: 'instinct', kind: 'translate', prompt: 'translate me',
    });
    expect(res.ok).toBe(true);
    expect(res.engine).toBe('instinct');
    expect(slackPosts).toHaveLength(1);
    expect(slackPosts[0].text).toBe('translate me');

    // Kept out of the default (chat) list, present in kind=translate.
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
    const translates = get({ token: TOKEN, action: 'list', kind: 'translate' });
    expect(translates.requests).toHaveLength(1);
    expect(translates.requests[0].id).toBe(res.id);
    expect(translates.requests[0].kind).toBe('translate');
    expect(translates.requests[0].engine).toBe('instinct');
    expect(get({ token: TOKEN, action: 'result', id: res.id }).kind).toBe('translate');
  });

  it('fails clearly when the MCP server returns a JSON-RPC error', () => {
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 400,
      getContentText: () => JSON.stringify({
        jsonrpc: '2.0', id: null,
        error: { code: -32600, message: 'App is not enabled for Slack MCP server access' },
      }),
    }));
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Slack MCP request failed');
    expect(slackPosts).toHaveLength(0);
  });

  it('reads the ts from a server-sent-events MCP response', () => {
    global.UrlFetchApp.fetch = vi.fn((url) => {
      if (url === 'https://slack.com/api/auth.test') {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ ok: true, user_id: 'UOWNER' }),
        };
      }
      if (url === 'https://slack.com/api/conversations.replies') {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ ok: true, messages: threadMessages }),
        };
      }
      if (url !== 'https://mcp.slack.com/mcp') throw new Error('unexpected fetch: ' + url);
      const ts = '1700000009.000001';
      threadMessages.push({ ts, user: 'UOWNER', text: 'please check' });
      const body = 'event: message\ndata: ' + JSON.stringify({
        jsonrpc: '2.0', id: 1,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              message_link: 'https://example.invalid/archives/DUMMYDM/p1700000009000001',
              message_context: { message_ts: ts, channel_id: 'DUMMYDM' },
            }),
          }],
        },
      }) + '\n\n';
      return { getResponseCode: () => 200, getContentText: () => body };
    });
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    expect(res.ok).toBe(true);
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'the answer' });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'the answer'],
    ]);
  });

  it('stores the Slack ts as text so Sheets cannot truncate it', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    const outRow = sheets.messages.rows.find((r) => r[0] === res.id && r[2] === 'out');
    expect(outRow[5]).toBe(slackPosts[0].ts);
    expect(typeof outRow[5]).toBe('string');
  });

  it('recovers a root ts stored as a truncated float', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    const outRow = sheets.messages.rows.find((r) => r[0] === res.id && r[2] === 'out');
    // Simulate a row written before msg_id was stored as text:
    // Sheets kept only 15 significant digits of the ts.
    outRow[5] = Number(slackPosts[0].ts.replace('.', '').slice(0, 15)) / 100000;
    threadMessages.push({ ts: '1700000010.000002', user: 'UINSTINCT', text: 'the answer' });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'please check'],
      ['in', 'the answer'],
    ]);
    expect(outRow[5]).toBe(slackPosts[0].ts);
  });

  it('imports image files attached to a reply into Drive', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({
      ts: '1700000010.000002', user: 'UINSTINCT', text: 'done, see the screenshots',
      files: [
        { name: 'shot.png', mimetype: 'image/png', size: 1234, url_private: 'https://files.slack.com/files-pri/DUMMY/shot.png' },
        { name: 'notes.pdf', mimetype: 'application/pdf', size: 1234, url_private: 'https://files.slack.com/files-pri/DUMMY/notes.pdf' },
        { name: 'evil.png', mimetype: 'image/png', size: 1234, url_private: 'https://example.invalid/evil.png' },
      ],
    });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    const reply = detail.messages.find((m) => m.direction === 'in');
    expect(reply.attachments).toEqual([{
      name: 'shot.png',
      url: 'https://lh3.googleusercontent.com/d/drive-1',
      fileId: 'drive-1',
    }]);
    // The private Slack URL is fetched with the token server-side
    // only; it never appears in the API result.
    expect(slackFileFetches).toHaveLength(1);
    expect(slackFileFetches[0].headers.Authorization).toBe('Bearer dummy-slack-token');
    expect(JSON.stringify(detail)).not.toContain('files.slack.com');
    expect(driveFiles[0].setSharing).toHaveBeenCalledWith('ANYONE_WITH_LINK', 'VIEW');
  });

  it('backfills images for a reply collected before image import existed', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    const reply = { ts: '1700000010.000002', user: 'UINSTINCT', text: 'done' };
    threadMessages.push(reply);
    let detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages.find((m) => m.direction === 'in').attachments).toEqual([]);

    reply.files = [
      { name: 'shot.png', mimetype: 'image/png', size: 1234, url_private: 'https://files.slack.com/files-pri/DUMMY/shot.png' },
    ];
    detail = get({ token: TOKEN, action: 'result', id: res.id });
    const replies = detail.messages.filter((m) => m.direction === 'in');
    expect(replies).toHaveLength(1);
    expect(replies[0].attachments).toEqual([{
      name: 'shot.png',
      url: 'https://lh3.googleusercontent.com/d/drive-1',
      fileId: 'drive-1',
    }]);
  });

  it('logs a refused image download instead of dropping it silently', () => {
    // Without the files:read scope Slack refuses url_private
    // downloads; the reply body must still be collected and the
    // failure must show up in the log with its HTTP status.
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({
      ts: '1700000010.000002', user: 'UINSTINCT', text: 'done, see the screenshot',
      files: [
        { name: 'shot.png', mimetype: 'image/png', size: 1234, url_private: 'https://files.slack.com/files-pri/DUMMY/shot.png' },
      ],
    });
    slackFileResponse = { getResponseCode: () => 403, getHeaders: () => ({}), getBlob: () => { throw new Error('no blob'); } };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    const reply = detail.messages.find((m) => m.direction === 'in');
    expect(reply.text).toBe('done, see the screenshot');
    expect(reply.attachments).toEqual([]);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 403'));
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('files:read'));
    errSpy.mockRestore();
  });

  it('does not save a sign-in page answered in place of the image', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({
      ts: '1700000010.000002', user: 'UINSTINCT', text: 'done, see the screenshot',
      files: [
        { name: 'shot.png', mimetype: 'image/png', size: 1234, url_private: 'https://files.slack.com/files-pri/DUMMY/shot.png' },
      ],
    });
    slackFileResponse = {
      getResponseCode: () => 200,
      getHeaders: () => ({ 'Content-Type': 'text/html; charset=utf-8' }),
      getBlob: () => ({ getBytes: () => [60], setName() {}, setContentType() {} }),
    };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages.find((m) => m.direction === 'in').attachments).toEqual([]);
    expect(driveFiles).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('text/html'));
    errSpy.mockRestore();
  });

  it('falls back to the ts embedded in the message link', () => {
    expect(Code.slackMcpMessageTs({
      content: [{
        type: 'text',
        text: 'sent: https://example.invalid/archives/DUMMYDM/p1700000009000001',
      }],
    })).toBe('1700000009.000001');
    expect(Code.slackMcpMessageTs({ content: [] })).toBe('');
  });
});

  it('fails closed when the owner identity check fails, then retries', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1796724000.000002', user: 'UINSTINCT', text: 'ack' });
    const realFetch = global.UrlFetchApp.fetch;
    global.UrlFetchApp.fetch = vi.fn((url, ...rest) => {
      if (url === 'https://slack.com/api/auth.test') {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ ok: false, error: 'invalid_auth' }),
        };
      }
      return realFetch(url, ...rest);
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Without a verified owner id nothing is collected: the owner's
    // own posts cannot be told apart from real replies.
    expect(() => Code.collectReplies()).not.toThrow();
    expect(get({ token: TOKEN, action: 'result', id: res.id, collect: '0' }).status).toBe('pending');
    expect(sheets.messages.rows.filter((r) => r[0] === res.id && r[2] === 'in')).toHaveLength(0);
    expect(errSpy).toHaveBeenCalled();
    // auth.test recovers: the next pass collects the waiting reply.
    global.UrlFetchApp.fetch = realFetch;
    errSpy.mockRestore();
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => m.text)).toEqual(['please check', 'ack']);
  });

  it('fails closed when the owner identity check fails, then retries', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1796724000.000002', user: 'UINSTINCT', text: 'ack' });
    const realFetch = global.UrlFetchApp.fetch;
    global.UrlFetchApp.fetch = vi.fn((url, ...rest) => {
      if (url === 'https://slack.com/api/auth.test') {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ ok: false, error: 'invalid_auth' }),
        };
      }
      return realFetch(url, ...rest);
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Without a verified owner id nothing is collected: the owner's
    // own posts cannot be told apart from real replies.
    expect(() => Code.collectReplies()).not.toThrow();
    expect(get({ token: TOKEN, action: 'result', id: res.id, collect: '0' }).status).toBe('pending');
    expect(sheets.messages.rows.filter((r) => r[0] === res.id && r[2] === 'in')).toHaveLength(0);
    expect(errSpy).toHaveBeenCalled();
    // auth.test recovers: the next pass collects the waiting reply.
    global.UrlFetchApp.fetch = realFetch;
    errSpy.mockRestore();
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => m.text)).toEqual(['please check', 'ack']);
  });

describe('collection resilience and fewer sheet reads', () => {
  it('keeps collecting other requests when one request fails', () => {
    const a = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'first' });
    const b = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'second' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // the first request's thread root vanishes (and cannot be recovered)
    const msgSheet = sheets.messages || Object.values(sheets).find((sh) => sh.rows[0] && sh.rows[0].includes('direction'));
    const firstOut = msgSheet.rows.find((r) => r[0] === a.id && r[2] === 'out');
    firstOut[5] = '1699999999.000001';
    threadMessages.push({ ts: '1700000500.000009', user: 'UINSTINCT', text: 'reply to second' });
    expect(() => Code.collectReplies()).not.toThrow();
    const detail = get({ token: TOKEN, action: 'result', id: b.id });
    expect(detail.messages.some((m) => m.direction === 'in')).toBe(true);
    expect(errSpy).toHaveBeenCalled();
    const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('dummy-slack-token');
    errSpy.mockRestore();
  });

  it('logs a failure on read instead of swallowing it', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    global.UrlFetchApp.fetch.mockImplementation(() => { throw new Error('network down'); });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.ok).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('collectSlackOnRead failed'));
    errSpy.mockRestore();
  });

  it('returns stored state when the lock is busy on read', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    global.LockService = { getScriptLock: () => ({ tryLock: () => false, releaseLock: () => {} }) };
    const calls = global.UrlFetchApp.fetch.mock.calls.length;
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.ok).toBe(true);
    expect(detail.messages).toHaveLength(1);
    expect(global.UrlFetchApp.fetch.mock.calls.length).toBe(calls);
  });

  it('does not read the messages sheet more often as requests grow', () => {
    const countReads = () => {
      Code.collectReplies(); // settle: the shared fake thread echoes every post
      const msgSheet = Object.values(sheets).find((sh) => sh.rows[0] && sh.rows[0].includes('direction'));
      const spy = vi.spyOn(msgSheet, 'getDataRange');
      Code.collectReplies();
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return n;
    };
    post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'one' });
    const small = countReads();
    for (let i = 0; i < 4; i += 1) post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'more ' + i });
    expect(countReads()).toBe(small);
  });

  it('ensures columns from the header row only, without reading the whole sheet', () => {
    post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'one' });
    const reqSheet = Object.values(sheets).find((sh) => sh.rows[0] && sh.rows[0].includes('engine'));
    const spy = vi.spyOn(reqSheet, 'getDataRange');
    Code.ensureColumns(reqSheet, ['title', 'engine', 'app', 'kind', 'read_at']);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    // A missing column is still appended to the header row.
    reqSheet.rows[0] = reqSheet.rows[0].filter((h) => h !== 'read_at');
    Code.ensureColumns(reqSheet, ['read_at']);
    expect(reqSheet.rows[0]).toContain('read_at');
  });

  it('looks up the polling trigger only when not recently verified', () => {
    Code.syncPollingTrigger(true);
    expect(global.ScriptApp.newTrigger).toHaveBeenCalledTimes(1);
    global.ScriptApp.getProjectTriggers.mockClear();
    Code.syncPollingTrigger(true);
    expect(global.ScriptApp.getProjectTriggers).not.toHaveBeenCalled();
    // after the memo expires the check runs again
    vi.setSystemTime(new Date('2026-12-08T10:11:00Z'));
    Code.syncPollingTrigger(true);
    expect(global.ScriptApp.getProjectTriggers).toHaveBeenCalledTimes(1);
    // deleting clears the memo
    Code.syncPollingTrigger(false);
    global.ScriptApp.getProjectTriggers.mockClear();
    Code.syncPollingTrigger(true);
    expect(global.ScriptApp.getProjectTriggers).toHaveBeenCalledTimes(1);
  });
});

describe('the replied collection window', () => {
  it('collects late answers for 24h, throttled to every 10 minutes after 15', () => {
    const cache = {};
    global.CacheService = {
      getScriptCache: () => ({
        get: (k) => (k in cache ? cache[k] : null),
        put: (k, v) => { cache[k] = String(v); },
      }),
    };
    const repliesCalls = () => global.UrlFetchApp.fetch.mock.calls
      .filter((c) => c[0] === 'https://slack.com/api/conversations.replies').length;

    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1796724000.000002', user: 'UINSTINCT', text: 'ack' });
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id: res.id, collect: '0' }).status).toBe('replied');

    // 20 minutes after the last activity the old code had already
    // stopped collecting; now a first warm pass still runs.
    vi.setSystemTime(new Date('2026-12-08T10:20:00Z'));
    const before = repliesCalls();
    Code.collectReplies();
    expect(repliesCalls()).toBe(before + 1);

    // A warm pass 5 minutes later is throttled: no Slack call.
    vi.setSystemTime(new Date('2026-12-08T10:25:00Z'));
    Code.collectReplies();
    expect(repliesCalls()).toBe(before + 1);

    // 10 minutes after the last warm collection the next pass runs
    // again and picks up the late answer.
    vi.setSystemTime(new Date('2026-12-08T10:31:00Z'));
    threadMessages.push({ ts: '1796725860.000002', user: 'UINSTINCT', text: 'late answer' });
    Code.collectReplies();
    expect(repliesCalls()).toBe(before + 2);
    const detail = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(detail.messages.map((m) => m.text)).toEqual(['please check', 'ack', 'late answer']);

    // 24 hours after the last activity collection stops for good.
    vi.setSystemTime(new Date('2026-12-09T11:00:00Z'));
    threadMessages.push({ ts: '1796814000.000002', user: 'UINSTINCT', text: 'too late' });
    Code.collectReplies();
    expect(repliesCalls()).toBe(before + 2);
    const final = get({ token: TOKEN, action: 'result', id: res.id, collect: '0' });
    expect(final.messages.map((m) => m.text)).toEqual(['please check', 'ack', 'late answer']);
  });

});

describe('on-read collection throttle', () => {
  it('skips collection when a collect ran within the minimum interval', () => {
    const cache = {};
    global.CacheService = {
      getScriptCache: () => ({
        get: (k) => (k in cache ? cache[k] : null),
        put: (k, v) => { cache[k] = String(v); },
      }),
    };
    const repliesCalls = () => global.UrlFetchApp.fetch.mock.calls
      .filter((c) => c[0] === 'https://slack.com/api/conversations.replies').length;

    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1796724000.000002', user: 'UINSTINCT', text: 'ack' });

    // 最初の読み取りはまだ収集していないので収集する。
    const before = repliesCalls();
    const first = get({ token: TOKEN, action: 'result', id: res.id });
    expect(first.messages.map((m) => m.text)).toEqual(['please check', 'ack']);
    expect(repliesCalls()).toBe(before + 1);

    // 15秒以内の読み取りでは収集せず、保存済みの状態を返す。
    vi.setSystemTime(new Date('2026-12-08T10:00:10Z'));
    const again = get({ token: TOKEN, action: 'result', id: res.id });
    expect(again.messages.map((m) => m.text)).toEqual(['please check', 'ack']);
    expect(repliesCalls()).toBe(before + 1);

    // 15秒たてばまた収集する。
    vi.setSystemTime(new Date('2026-12-08T10:00:16Z'));
    get({ token: TOKEN, action: 'result', id: res.id });
    expect(repliesCalls()).toBe(before + 2);
  });

  it('collects on read again when the cache has no recent collect', () => {
    // キャッシュが空 (または読めない) なら従来どおり読み取り時に収集する。
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'please check' });
    threadMessages.push({ ts: '1796724000.000002', user: 'UINSTINCT', text: 'ack' });
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages.map((m) => m.text)).toEqual(['please check', 'ack']);
  });
});
