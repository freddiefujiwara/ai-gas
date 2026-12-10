import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// Tests for the Gmail bridge routing: asks, answers and reply
// collection all go through gmail-gas, with the same stored
// results. All fixtures are dummy data.

const TOKEN = 'dummy-api-token';
const BRIDGE_URL = 'https://script.google.com/macros/s/TEST_GMAIL_GAS/exec';
const BRIDGE_TOKEN = 'dummy-bridge-token-0123456789abcdef';

let props;
let sheets;
let uuidCounter;
let bridgeHandler;
let bridgeHttpStatus;
let bridgeCalls;
let createdFiles;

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
    MUSE_EMAIL: 'claude@example.com',
    SPREADSHEET_ID: 'dummy-sheet-id',
    GMAIL_GAS_URL: BRIDGE_URL,
    GMAIL_GAS_API_TOKEN: BRIDGE_TOKEN,
  };
  sheets = {};
  uuidCounter = 0;
  bridgeCalls = [];
  bridgeHttpStatus = 200;
  createdFiles = [];
  bridgeHandler = (body) => {
    if (body.action === 'bridge_send') return { ok: true, mode: 'live', sent: true, ref: 'live-send:t1' };
    if (body.action === 'bridge_reply') return { ok: true, mode: 'live', sent: true, via: 'reply', ref: 'live-reply:x' };
    if (body.action === 'bridge_replies') return { ok: true, mode: 'live', replies: [] };
    return { ok: false };
  };
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-29T00:00:00Z'));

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
    base64Decode: vi.fn((s) => Array.from(Buffer.from(s, 'base64'))),
    newBlob: vi.fn((bytes, type, name) => ({ bytes, type, name })),
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
  };
  global.SpreadsheetApp = {
    openById: vi.fn(() => ({
      getSheetByName: (name) => sheets[name] ?? null,
      insertSheet: (name) => { sheets[name] = makeSheet(name); return sheets[name]; },
    })),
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
  const folder = {
    getFoldersByName: () => ({ hasNext: () => true, next: () => folder }),
    createFile: vi.fn((blob) => {
      const id = 'file-' + (createdFiles.length + 1);
      const file = {
        blob,
        getId: () => id,
        getName: () => blob.name,
        setSharing: vi.fn(),
      };
      createdFiles.push(file);
      return file;
    }),
  };
  global.DriveApp = {
    getFoldersByName: () => ({ hasNext: () => true, next: () => folder }),
    createFolder: vi.fn(() => folder),
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
  };
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      expect(url).toBe(BRIDGE_URL);
      const body = JSON.parse(options.payload);
      expect(body.token).toBe(BRIDGE_TOKEN);
      bridgeCalls.push(body);
      const result = bridgeHandler(body);
      return { getResponseCode: () => bridgeHttpStatus, getContentText: () => JSON.stringify(result) };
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

describe('gmail bridge routing', () => {
  it('sends an ask through the bridge and stores it as pending', () => {
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res).toEqual({ ok: true, id: 'uuid-1', status: 'pending' });
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]).toMatchObject({
      action: 'bridge_send', id: 'uuid-1', round: 1,
      to: 'claude@example.com', subject: '[ai-gas:uuid-1] hello bridge', message: 'hello bridge',
    });
    const detail = get({ token: TOKEN, action: 'result', id: 'uuid-1' });
    expect(detail.status).toBe('pending');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([['out', 'hello bridge']]);
  });

  it('does not include an answer in the Muse ask response', () => {
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res.status).toBe('pending');
    expect(res).not.toHaveProperty('answer');
  });

  it('refuses to register a groq exchange into a Muse conversation', () => {
    const asked = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    const res = post({
      token: TOKEN, action: 'register', engine: 'groq', id: asked.id,
      prompt: 'client prompt', answer: 'client answer',
    });
    expect(res.ok).toBe(false);
    const detail = get({ token: TOKEN, action: 'result', id: asked.id });
    expect(detail.status).toBe('pending');
    expect(detail.messages.map((m) => [m.direction, m.text])).toEqual([['out', 'hello bridge']]);
  });

  it('stores nothing when the bridge cannot confirm the send', () => {
    bridgeHandler = () => ({ ok: false, error: 'delivery_unconfirmed' });
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res.ok).toBe(false);
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('fails the ask and stores nothing when the bridge is not configured', () => {
    delete props.GMAIL_GAS_URL;
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('not configured');
    expect(bridgeCalls).toHaveLength(0);
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('fails the ask and stores nothing when the bridge answers an HTTP error', () => {
    bridgeHttpStatus = 500;
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Gmail bridge request failed');
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('fails the ask and stores nothing when the bridge returns a malformed result', () => {
    bridgeHandler = () => ({ ok: true, mode: 'fixture', sent: true });
    const res = post({ token: TOKEN, action: 'ask', prompt: 'hello bridge' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Gmail bridge request failed');
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
  });

  it('sends a follow-up through bridge_reply with the original subject', () => {
    const first = post({ token: TOKEN, action: 'ask', prompt: 'first question' });
    const res = post({ token: TOKEN, action: 'answer', id: first.id, text: 'follow up' });
    expect(res).toEqual({ ok: true, id: first.id, status: 'pending', round: 2 });
    expect(bridgeCalls.at(-1)).toMatchObject({
      action: 'bridge_reply', id: first.id, round: 2, museEmail: 'claude@example.com',
      subject: 'Re: [ai-gas:uuid-1] first question', message: 'follow up',
    });
  });

  it('maps a missing bridge thread to the existing error', () => {
    const first = post({ token: TOKEN, action: 'ask', prompt: 'first question' });
    bridgeHandler = (body) => (body.action === 'bridge_reply'
      ? { ok: false, error: 'thread_not_found' }
      : { ok: true, mode: 'live', sent: true });
    const res = post({ token: TOKEN, action: 'answer', id: first.id, text: 'follow up' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('mail thread not found');
  });

  it('collects replies through the bridge, saving transferred image attachments', () => {
    const first = post({ token: TOKEN, action: 'ask', prompt: 'first question' });
    bridgeHandler = (body) => {
      if (body.action !== 'bridge_replies') return { ok: true, mode: 'live', sent: true };
      expect(body.seen).toEqual([]);
      return {
        ok: true, mode: 'live',
        replies: [{
          id: 'reply-1', subject: '[ai-gas:uuid-1] first question',
          receivedAt: '2026-11-29T01:00:00.000Z', message: 'bridge answer',
          attachments: [{ name: 'shot.png', contentType: 'image/png', dataBase64: 'AQID' }],
        }],
      };
    };
    Code.collectReplies();
    const detail = get({ token: TOKEN, action: 'result', id: first.id });
    expect(detail.status).toBe('replied');
    const reply = detail.messages.find((m) => m.direction === 'in');
    expect(reply.text).toBe('bridge answer');
    expect(reply.attachments).toEqual([{
      name: 'shot.png', url: 'https://lh3.googleusercontent.com/d/file-1', fileId: 'file-1',
    }]);
    expect(createdFiles).toHaveLength(1);

    // A second poll passes the collected id as seen and stores nothing new.
    bridgeHandler = (body) => {
      if (body.action === 'bridge_replies') {
        expect(body.seen).toEqual(['reply-1']);
        return { ok: true, mode: 'live', replies: [] };
      }
      return { ok: true, mode: 'live', sent: true };
    };
    Code.collectReplies();
    const again = get({ token: TOKEN, action: 'result', id: first.id });
    expect(again.messages.filter((m) => m.direction === 'in')).toHaveLength(1);
  });
});
