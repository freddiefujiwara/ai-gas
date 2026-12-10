import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// Tests for the merged ai-gas behavior: the engine column, Groq
// conversations through the ask/answer API, the HTTP dispatch
// between the Muse side (JSON bodies naming an action) and the
// legacy Groq window, and the separation of the two tokens.
// All fixtures are dummy data.

const TOKEN = 'dummy-api-token';
const GROQ_TOKEN = 'dummy-groq-token';
const RSS_TOKEN = 'dummy-rss-token';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

let props;
let sheets;
let sentMail;
let uuidCounter;
let groqAnswer;

function makeSheet(name) {
  return {
    name,
    rows: [],
    appendRow(row) { this.rows.push([...row]); },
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
    GROQ_TOKEN,
    RSS_TOKEN,
    GROQ_API_KEY: 'dummy-groq-key',
    MUSE_EMAIL: 'claude@example.com',
    SPREADSHEET_ID: 'dummy-sheet-id',
  };
  sheets = {};
  sentMail = [];
  uuidCounter = 0;
  groqAnswer = 'groq answer';
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-26T00:00:00Z'));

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
  global.GmailApp = {
    sendEmail: vi.fn((to, subject, body) => { sentMail.push({ to, subject, body }); }),
    search: vi.fn(() => []),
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
    fetch: vi.fn((url) => {
      if (url === GROQ_URL) {
        return {
          getContentText: () =>
            JSON.stringify({ choices: [{ message: { content: groqAnswer } }] }),
        };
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

describe('groq conversations through the ask/answer API', () => {
  it('answers a groq ask on the spot and stores the exchange', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'hello groq' });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'replied', round: 1, engine: 'groq', answer: 'groq answer' });
    expect(sentMail).toHaveLength(0);

    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.engine).toBe('groq');
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'hello groq'],
      ['in', 'groq answer'],
    ]);

    const list = get({ token: TOKEN, action: 'list' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].engine).toBe('groq');
  });

  it('includes the answer text in the groq ask response', () => {
    groqAnswer = 'the translated text';
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'translate me' });
    expect(res.status).toBe('replied');
    expect(res.answer).toBe('the translated text');
  });

  it('registers a client-side groq exchange as a new conversation', () => {
    const res = post({
      token: TOKEN, action: 'register', engine: 'groq', model: 'openai/gpt-oss-20b',
      prompt: 'translate me', answer: 'the translated text',
    });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'replied', round: 1, engine: 'groq', app: 'ai' });
    // the client already called Groq itself; the server must not
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    expect(sentMail).toHaveLength(0);

    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.engine).toBe('groq');
    expect(detail.status).toBe('replied');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'translate me'],
      ['in', 'the translated text'],
    ]);

    const list = get({ token: TOKEN, action: 'list' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].engine).toBe('groq');
  });

  it('appends a registered exchange to an existing groq conversation', () => {
    const first = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'first' });
    const res = post({
      token: TOKEN, action: 'register', engine: 'groq', id: first.id,
      prompt: 'follow up', answer: 'registered answer',
    });
    expect(res).toEqual({ ok: true, id: first.id, status: 'replied', round: 2, engine: 'groq', app: 'ai' });

    const detail = get({ token: TOKEN, action: 'result', id: first.id });
    expect(detail.round).toBe(2);
    expect(detail.messages.map((m) => [m.round, m.direction, m.text])).toEqual([
      [1, 'out', 'first'],
      [1, 'in', 'groq answer'],
      [2, 'out', 'follow up'],
      [2, 'in', 'registered answer'],
    ]);
  });

  it('records the app named in register and keeps other apps out of the default list', () => {
    const res = post({
      token: TOKEN, action: 'register', engine: 'groq', app: 'other-app',
      prompt: 'other app prompt', answer: 'other app answer',
    });
    expect(res.ok).toBe(true);
    expect(res.app).toBe('other-app');

    // the web front's default views must not see it
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
    expect(get({ token: TOKEN, action: 'result', id: res.id }).ok).toBe(false);

    // naming the app returns exactly its own conversations
    const list = get({ token: TOKEN, action: 'list', app: 'other-app' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].id).toBe(res.id);
    expect(list.requests[0].app).toBe('other-app');
    const detail = get({ token: TOKEN, action: 'result', id: res.id, app: 'other-app' });
    expect(detail.ok).toBe(true);
    expect(detail.app).toBe('other-app');
    expect(detail.messages.map((m) => m.text)).toEqual(['other app prompt', 'other app answer']);
  });

  it('keeps the conversation app on append and refuses a mismatched app', () => {
    const first = post({
      token: TOKEN, action: 'register', engine: 'groq', app: 'other-app',
      prompt: 'first', answer: 'first answer',
    });
    const appended = post({
      token: TOKEN, action: 'register', engine: 'groq', app: 'other-app', id: first.id,
      prompt: 'second', answer: 'second answer',
    });
    expect(appended).toEqual({ ok: true, id: first.id, status: 'replied', round: 2, engine: 'groq', app: 'other-app' });
    const refused = post({
      token: TOKEN, action: 'register', engine: 'groq', app: 'ai', id: first.id,
      prompt: 'third', answer: 'third answer',
    });
    expect(refused.ok).toBe(false);
    const detail = get({ token: TOKEN, action: 'result', id: first.id, app: 'other-app' });
    expect(detail.messages).toHaveLength(4);
  });

  it('refuses to register into an unknown conversation', () => {
    const res = post({
      token: TOKEN, action: 'register', engine: 'groq', id: 'no-such-id',
      prompt: 'hi', answer: 'hello',
    });
    expect(res.ok).toBe(false);
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('refuses register without credentials or with an empty exchange', () => {
    expect(post({ action: 'register', engine: 'groq', prompt: 'hi', answer: 'hello' }).ok).toBe(false);
    expect(post({ token: TOKEN, action: 'register', engine: 'groq', prompt: '', answer: 'hello' }).ok).toBe(false);
    expect(post({ token: TOKEN, action: 'register', engine: 'groq', prompt: 'hi', answer: '' }).ok).toBe(false);
    expect(post({ token: TOKEN, action: 'register', engine: 'Muse', prompt: 'hi', answer: 'hello' }).ok).toBe(false);
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('sends the stored history with a groq follow-up', () => {
    const first = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'first' });
    groqAnswer = 'second answer';
    const res = post({ token: TOKEN, action: 'answer', id: first.id, text: 'follow up' });
    expect(res).toEqual({ ok: true, id: first.id, status: 'replied', round: 2, engine: 'groq' });

    const payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'groq answer' },
      { role: 'user', content: 'follow up' },
    ]);

    const detail = get({ token: TOKEN, action: 'result', id: first.id });
    expect(detail.messages.map((m) => m.text)).toEqual([
      'first',
      'groq answer',
      'follow up',
      'second answer',
    ]);
  });

  it('uses an allowlisted model named in a groq ask', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'hello', model: 'openai/gpt-oss-20b' });
    expect(res.ok).toBe(true);
    const payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.model).toBe('openai/gpt-oss-20b');
  });

  it('falls back to the default model when the named model is not allowlisted', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'hello', model: 'acme/not-a-model' });
    expect(res.ok).toBe(true);
    const payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.model).toBe('openai/gpt-oss-120b');
  });

  it('prefers an allowlisted model over the GROQ_MODEL property, and uses the property when unnamed', () => {
    props.GROQ_MODEL = 'property-model';
    post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'named', model: 'qwen/qwen3.8-27b' });
    let payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.model).toBe('qwen/qwen3.8-27b');
    post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'unnamed' });
    payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.model).toBe('property-model');
  });

  it('uses the model named in a groq follow-up answer', () => {
    const first = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'first' });
    const res = post({ token: TOKEN, action: 'answer', id: first.id, text: 'follow up', model: 'openai/gpt-oss-20b' });
    expect(res.ok).toBe(true);
    const payload = JSON.parse(global.UrlFetchApp.fetch.mock.calls.at(-1)[1].payload);
    expect(payload.model).toBe('openai/gpt-oss-20b');
  });

  it('stores nothing when the groq call fails', () => {
    global.UrlFetchApp.fetch.mockImplementation(() => ({
      getContentText: () => JSON.stringify({ error: { message: 'groq is down' } }),
    }));
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'hello' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('groq is down');
    expect(sheets.requests?.rows ?? []).toHaveLength(0);
  });

  it('applies the groq length limit, not the mail one', () => {
    const long = 'x'.repeat(5000);
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: long });
    expect(res.ok).toBe(true);
    const tooLong = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'x'.repeat(20001) });
    expect(tooLong.ok).toBe(false);
  });
});

describe('engine column migration', () => {
  it('adds the engine column to a pre-merge requests sheet and reads old rows as muse', () => {
    const sheet = makeSheet('requests');
    sheet.rows.push(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title']);
    sheet.rows.push(['old-1', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '']);
    sheets.requests = sheet;

    const list = get({ token: TOKEN, action: 'list' });
    expect(sheet.rows[0]).toContain('engine');
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].engine).toBe('muse');
  });

  it('adds the app column to a pre-app requests sheet and reads old rows as ai', () => {
    const sheet = makeSheet('requests');
    sheet.rows.push(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title', 'engine']);
    sheet.rows.push(['old-2', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'groq']);
    sheets.requests = sheet;

    const list = get({ token: TOKEN, action: 'list' });
    expect(sheet.rows[0]).toContain('app');
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].app).toBe('ai');
    // and a named app's list does not pick the legacy row up
    expect(get({ token: TOKEN, action: 'list', app: 'other-app' }).requests).toHaveLength(0);
  });
});

describe('rss excludes groq conversations', () => {
  it('lists only Muse replies', () => {
    post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'groq question' });
    // A Muse conversation (the live Muse ask route needs the Gmail
    // bridge, which this suite does not mock) with a collected reply.
    sheets.requests.appendRow(['muse-1', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'muse', 'ai', 'chat', '']);
    sheets.messages.appendRow([
      'muse-1', 1, 'in', 'claude reply', new Date().toISOString(), 'msg-1', '',
    ]);

    const out = Code.doGet({ parameter: { action: 'rss', token: RSS_TOKEN } });
    expect(out.text).toContain('claude reply');
    expect(out.text).not.toContain('groq answer');
    expect(out.text).toContain('https://freddiefujiwara.com/ai/muse-1');
  });
});

describe('HTTP dispatch between the Muse side and the Groq window', () => {
  it('routes a GET with a prompt to the Groq window', () => {
    const res = get({ p: 'hello', token: GROQ_TOKEN });
    expect(res).toEqual({ prompt: 'hello', answer: 'groq answer', cached: false });
  });

  it('routes a GET without an action but no prompt to the Groq validation', () => {
    const res = get({});
    expect(res).toEqual({ error: "Parameter 'p' is required." });
  });

  it('routes a JSON body without an action to the Groq window', () => {
    const res = post({ p: 'hello', token: GROQ_TOKEN });
    expect(res).toEqual({ prompt: 'hello', answer: 'groq answer', cached: false });
  });

  it('routes a raw text body to the Groq window with the query token', () => {
    const out = Code.doPost({
      postData: { contents: 'raw prompt' },
      parameter: { token: GROQ_TOKEN },
    });
    expect(JSON.parse(out.text)).toEqual({
      prompt: 'raw prompt',
      answer: 'groq answer',
      cached: false,
    });
  });

  it('keeps the two tokens separate', () => {
    // The Groq window refuses the Muse-side API token.
    expect(get({ p: 'hello', token: TOKEN })).toEqual({ error: 'Unauthorized.' });
    // The Muse side refuses the Groq token.
    expect(post({ token: GROQ_TOKEN, action: 'ask', prompt: 'hi' }).ok).toBe(false);
    expect(get({ token: GROQ_TOKEN, action: 'list' }).ok).toBe(false);
  });

  it('fails closed on the Groq window while GROQ_TOKEN is unset', () => {
    delete props.GROQ_TOKEN;
    expect(get({ p: 'hello', token: GROQ_TOKEN })).toEqual({ error: 'Unauthorized.' });
  });
});

describe('conversation kind (chat / translate)', () => {
  const TRANSLATE_PROMPT =
    '【翻訳依頼】次の文章の言語を自動判定して英語に翻訳してください。訳文のみを返してください。\n\nこんにちは';

  it('stores the kind named in a groq ask and keeps translate out of the default list', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', kind: 'translate', prompt: TRANSLATE_PROMPT });
    expect(res.ok).toBe(true);

    // the conversation list is chats only
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
    expect(get({ token: TOKEN, action: 'list', kind: 'chat' }).requests).toHaveLength(0);

    // the translate history lists it, marked as translate
    const translates = get({ token: TOKEN, action: 'list', kind: 'translate' });
    expect(translates.requests).toHaveLength(1);
    expect(translates.requests[0].id).toBe(res.id);
    expect(translates.requests[0].kind).toBe('translate');

    // the detail still opens, whatever the kind
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.ok).toBe(true);
    expect(detail.kind).toBe('translate');
    expect(detail.messages.map((m) => m.direction)).toEqual(['out', 'in']);
  });

  it('defaults a groq ask without a kind to chat', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'plain question' });
    expect(res.ok).toBe(true);

    const list = get({ token: TOKEN, action: 'list' });
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].kind).toBe('chat');
    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).requests).toHaveLength(0);
    expect(get({ token: TOKEN, action: 'result', id: res.id }).kind).toBe('chat');
  });

  it('records the kind named in register and rounds unknown kinds to chat', () => {
    const tr = post({
      token: TOKEN, action: 'register', engine: 'groq', kind: 'translate',
      prompt: TRANSLATE_PROMPT, answer: 'Hello',
    });
    expect(tr.ok).toBe(true);
    const bogus = post({
      token: TOKEN, action: 'register', engine: 'groq', kind: 'essay',
      prompt: 'plain registered question', answer: 'plain registered answer',
    });
    expect(bogus.ok).toBe(true);

    const chats = get({ token: TOKEN, action: 'list' });
    expect(chats.requests.map((r) => r.id)).toEqual([bogus.id]);
    expect(chats.requests[0].kind).toBe('chat');
    const translates = get({ token: TOKEN, action: 'list', kind: 'translate' });
    expect(translates.requests.map((r) => r.id)).toEqual([tr.id]);
    expect(get({ token: TOKEN, action: 'result', id: tr.id }).kind).toBe('translate');
  });

  it('classifies pre-kind rows by the translate marker on their first outgoing message', () => {
    const requestsSheet = makeSheet('requests');
    requestsSheet.rows.push(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title', 'engine', 'app']);
    requestsSheet.rows.push(['legacy-t', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'groq', 'ai']);
    requestsSheet.rows.push(['legacy-c', '2026-11-25T01:00:00.000Z', 'replied', 1, '2026-11-25T01:00:00.000Z', '', 'groq', 'ai']);
    sheets.requests = requestsSheet;
    const messagesSheet = makeSheet('messages');
    messagesSheet.rows.push(['id', 'round', 'direction', 'text', 'at', 'msg_id', 'attachments']);
    messagesSheet.rows.push(['legacy-t', 1, 'out', TRANSLATE_PROMPT, '2026-11-25T00:00:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-t', 1, 'in', 'Hello', '2026-11-25T00:01:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-c', 1, 'out', '普通の質問です', '2026-11-25T01:00:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-c', 1, 'in', '普通の回答です', '2026-11-25T01:01:00.000Z', '', '']);
    sheets.messages = messagesSheet;

    // the kind column is migrated in, but the old rows stay empty
    const chats = get({ token: TOKEN, action: 'list' });
    expect(requestsSheet.rows[0]).toContain('kind');
    expect(chats.requests.map((r) => r.id)).toEqual(['legacy-c']);
    expect(chats.requests[0].kind).toBe('chat');

    const translates = get({ token: TOKEN, action: 'list', kind: 'translate' });
    expect(translates.requests.map((r) => r.id)).toEqual(['legacy-t']);
    expect(translates.requests[0].kind).toBe('translate');

    // and the legacy translate conversation still opens as translate
    const detail = get({ token: TOKEN, action: 'result', id: 'legacy-t' });
    expect(detail.ok).toBe(true);
    expect(detail.kind).toBe('translate');
  });

  it('adds the kind column to a pre-kind requests sheet and reads old rows as chat', () => {
    const sheet = makeSheet('requests');
    sheet.rows.push(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title', 'engine', 'app']);
    sheet.rows.push(['old-3', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'groq', 'ai']);
    sheets.requests = sheet;

    const list = get({ token: TOKEN, action: 'list' });
    expect(sheet.rows[0]).toContain('kind');
    expect(list.requests).toHaveLength(1);
    expect(list.requests[0].kind).toBe('chat');
    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).requests).toHaveLength(0);
  });
});
