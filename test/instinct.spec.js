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

function makeSheet(name) {
  return {
    name,
    rows: [],
    appendRow(row) { this.rows.push([...row]); },
    getDataRange() {
      const self = this;
      return { getValues: () => self.rows.map((r) => [...r]) };
    },
    getRange(row, col) {
      const self = this;
      return { setValue: (v) => { self.rows[row - 1][col - 1] = v; } };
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
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      const reply = (obj) => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify(obj),
      });
      if (url === 'https://slack.com/api/chat.postMessage') {
        const ts = `170000000${++tsCounter}.000001`;
        slackPosts.push({ ...options.payload, ts });
        threadMessages.push({ ts, user: 'UOWNER', text: options.payload.text });
        return reply({ ok: true, ts });
      }
      if (url === 'https://slack.com/api/conversations.replies') {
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
});
