import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// Images attached to outgoing requests: upload to API/ai, then
// ask/answer name the files. All fixtures are dummy data.

const TOKEN = 'dummy-api-token';
let props;
let sheets;
let uuidCounter;
let slackPosts;
let sentMail;
let files;
let folder;

function makeSheet(name) {
  return {
    name,
    rows: [],
    appendRow(row) { this.rows.push([...row]); },
    getLastRow() { return this.rows.length; },
    getDataRange() {
      const self = this;
      return { getValues: () => self.rows.map((r) => [...r]) };
    },
    getRange(row, col) {
      const self = this;
      return { setValue: (v) => { self.rows[row - 1][col - 1] = v; }, setNumberFormat: () => {} };
    },
    deleteRow(row) { this.rows.splice(row - 1, 1); },
  };
}

function makeFile(id, name, type, parentId) {
  const f = {
    id, name, type, trashed: false, sharing: null,
    getId() { return this.id; },
    getName() { return this.name; },
    getMimeType() { return this.type; },
    isTrashed() { return this.trashed; },
    setTrashed(v) { this.trashed = v; },
    setSharing(access, perm) { this.sharing = [access, perm]; },
    getParents() {
      const list = [{ getId: () => parentId }];
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
  };
  files[id] = f;
  return f;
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
  files = {};
  uuidCounter = 0;
  slackPosts = [];
  sentMail = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
  folder = {
    getId: () => 'folder-ai',
    createFile: (blob) => makeFile(`drive-${Object.keys(files).length + 1}`, blob.name, blob.type, 'folder-ai'),
  };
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
    base64Decode: vi.fn((s) => Array.from({ length: Math.ceil(s.length * 3 / 4) }, () => 1)),
    newBlob: vi.fn((bytes, type, name) => ({ bytes, type, name })),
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
  global.GmailApp = { sendEmail: vi.fn(), search: vi.fn(() => []) };
  global.ScriptApp = {
    getProjectTriggers: vi.fn(() => []),
    newTrigger: vi.fn(() => ({
      timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }),
    })),
    deleteTrigger: vi.fn(),
  };
  global.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
  global.CacheService = { getScriptCache: () => ({ get: () => null, put: vi.fn() }) };
  global.DriveApp = {
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
    getFoldersByName: () => ({ hasNext: () => true, next: () => ({
      getFoldersByName: () => ({ hasNext: () => true, next: () => folder }),
    }) }),
    getFileById: (id) => {
      if (!files[id]) throw new Error('not found');
      return files[id];
    },
  };
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      if (url === 'https://mcp.slack.com/mcp') {
        const args = JSON.parse(options.payload).params.arguments;
        const ts = `170000000${slackPosts.length + 1}.000001`;
        slackPosts.push({ text: args.message, thread_ts: args.thread_ts, ts });
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({
            jsonrpc: '2.0', id: 1,
            result: { content: [{ type: 'text', text: JSON.stringify({ message_context: { message_ts: ts } }) }] },
          }),
        };
      }
      throw new Error('unexpected fetch: ' + url);
    }),
  };
  global.Logger = { log: vi.fn() };
  global.GmailBridge = undefined;
});

afterEach(() => { vi.useRealTimers(); });

function post(body) {
  const out = Code.doPost({ postData: { contents: JSON.stringify(body) } });
  return JSON.parse(out.text);
}
function get(params) {
  return JSON.parse(Code.doGet({ parameter: params }).text);
}
const upload = (extra = {}) => post({ token: TOKEN, action: 'upload', name: 'shot.png', contentType: 'image/png', dataBase64: 'AAAA', ...extra });

describe('upload', () => {
  it('saves an image to API/ai shared by link and returns the lh3 url', () => {
    const res = upload();
    expect(res).toEqual({
      ok: true,
      attachment: { name: 'shot.png', url: 'https://lh3.googleusercontent.com/d/drive-1', fileId: 'drive-1', contentType: 'image/png' },
    });
    expect(files['drive-1'].sharing).toEqual(['ANYONE_WITH_LINK', 'VIEW']);
  });

  it('rejects non-image and svg types, empty data and oversized files', () => {
    expect(upload({ contentType: 'image/svg+xml' }).ok).toBe(false);
    expect(upload({ contentType: 'application/pdf' }).ok).toBe(false);
    expect(upload({ dataBase64: '' }).ok).toBe(false);
    global.Utilities.base64Decode = vi.fn(() => ({ length: Code.MAX_ATTACHMENT_BYTES + 1 }));
    expect(upload().ok).toBe(false);
    expect(Object.keys(files)).toHaveLength(0);
  });

  it('requires authentication', () => {
    expect(post({ action: 'upload', name: 'a.png', contentType: 'image/png', dataBase64: 'AAAA' }).ok).toBe(false);
  });

  it('saves a video shared by link and returns the Drive player url', () => {
    const res = upload({ name: 'clip.mp4', contentType: 'video/mp4' });
    expect(res).toEqual({
      ok: true,
      attachment: { name: 'clip.mp4', url: 'https://drive.google.com/file/d/drive-1/view', fileId: 'drive-1', contentType: 'video/mp4' },
    });
    expect(files['drive-1'].sharing).toEqual(['ANYONE_WITH_LINK', 'VIEW']);
  });

  it('rejects videos over 30MB', () => {
    global.Utilities.base64Decode = vi.fn(() => ({ length: Code.MAX_VIDEO_BYTES + 1 }));
    expect(upload({ contentType: 'video/mp4' }).ok).toBe(false);
    expect(Object.keys(files)).toHaveLength(0);
  });
});

describe('ask / answer with attachments', () => {
  it('instinct ask posts the text plus links and stores the images on the message', () => {
    const a = upload().attachment;
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'ここが崩れています', attachments: [{ fileId: a.fileId, url: 'https://evil.invalid/x', name: 'x' }] });
    expect(res.ok).toBe(true);
    expect(slackPosts[0].text).toBe('ここが崩れています\n\n添付画像 (1枚):\nhttps://lh3.googleusercontent.com/d/drive-1');
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages[0].text).toBe('ここが崩れています');
    expect(detail.messages[0].attachments).toEqual([a]);
  });

  it('instinct answer in the same thread carries the links', () => {
    const first = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'hello' });
    const a = upload().attachment;
    const res = post({ token: TOKEN, action: 'answer', id: first.id, text: '続き', attachments: [{ fileId: a.fileId }] });
    expect(res.ok).toBe(true);
    expect(slackPosts[1].text).toContain('https://lh3.googleusercontent.com/d/drive-1');
    expect(slackPosts[1].thread_ts).toBeTruthy();
    const detail = get({ token: TOKEN, action: 'result', id: first.id });
    expect(detail.messages.filter((m) => m.direction === 'out')[1].attachments).toEqual([a]);
  });

  it('groq refuses attachments', () => {
    const a = upload().attachment;
    const res = post({ token: TOKEN, action: 'ask', engine: 'groq', prompt: 'hi', attachments: [{ fileId: a.fileId }] });
    expect(res.ok).toBe(false);
  });

  it('refuses files that are not unreferenced uploads in API/ai', () => {
    makeFile('other-1', 'secret.png', 'image/png', 'some-other-folder');
    makeFile('doc-1', 'notes.pdf', 'application/pdf', 'folder-ai');
    const trashedFile = makeFile('trash-1', 't.png', 'image/png', 'folder-ai');
    trashedFile.trashed = true;
    for (const fileId of ['other-1', 'doc-1', 'trash-1', 'missing-1', '']) {
      const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'x', attachments: [{ fileId }] });
      expect(res.ok).toBe(false);
    }
    expect(slackPosts).toHaveLength(0);
  });

  it('refuses a file that an earlier message already references, duplicates and more than four', () => {
    const a = upload().attachment;
    expect(post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'one', attachments: [{ fileId: a.fileId }] }).ok).toBe(true);
    expect(post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'two', attachments: [{ fileId: a.fileId }] }).ok).toBe(false);
    const b = upload().attachment;
    expect(post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'dup', attachments: [{ fileId: b.fileId }, { fileId: b.fileId }] }).ok).toBe(false);
    const five = [1, 2, 3, 4, 5].map(() => ({ fileId: upload().attachment.fileId }));
    expect(post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'many', attachments: five }).ok).toBe(false);
  });

  it('muse mail body carries the links; the 4000 character cap counts them', () => {
    const calls = [];
    global.UrlFetchApp.fetch = vi.fn((url, options) => {
      calls.push(JSON.parse(options.payload));
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, mode: 'live', sent: true }) };
    });
    props.GMAIL_GAS_URL = 'https://script.google.com/macros/s/AKfycbx_dummy_endpoint/exec';
    props.GMAIL_GAS_API_TOKEN = 'dummy-gmail-token-with-enough-length-40';
    const a = upload().attachment;
    const res = post({ token: TOKEN, action: 'ask', prompt: 'メール経由', attachments: [{ fileId: a.fileId }] });
    expect(res.ok).toBe(true);
    expect(calls[0].message).toBe('メール経由\n\n添付画像 (1枚):\nhttps://lh3.googleusercontent.com/d/drive-1');
    const b = upload().attachment;
    const long = 'あ'.repeat(3990);
    expect(post({ token: TOKEN, action: 'ask', prompt: long, attachments: [{ fileId: b.fileId }] }).ok).toBe(false);
  });

  it('without attachments nothing changes', () => {
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'plain' });
    expect(res.ok).toBe(true);
    expect(slackPosts[0].text).toBe('plain');
  });

  it('instinct ask posts the text plus the Drive link for a video', () => {
    const a = upload({ name: 'clip.mp4', contentType: 'video/mp4' }).attachment;
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'この動画を見て', attachments: [{ fileId: a.fileId }] });
    expect(res.ok).toBe(true);
    expect(slackPosts[0].text).toBe('この動画を見て\n\n添付動画 (1本):\nhttps://drive.google.com/file/d/drive-1/view');
    const detail = get({ token: TOKEN, action: 'result', id: res.id });
    expect(detail.messages[0].attachments).toEqual([a]);
  });

  it('images and a video coexist in one message', () => {
    const img = upload().attachment;
    const vid = upload({ name: 'clip.webm', contentType: 'video/webm' }).attachment;
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: '両方', attachments: [{ fileId: img.fileId }, { fileId: vid.fileId }] });
    expect(res.ok).toBe(true);
    expect(slackPosts[0].text).toContain('添付画像 (1枚):\nhttps://lh3.googleusercontent.com/d/drive-1');
    expect(slackPosts[0].text).toContain('添付動画 (1本):\nhttps://drive.google.com/file/d/drive-2/view');
  });

  it('refuses a second video', () => {
    const v1 = upload({ name: 'a.mp4', contentType: 'video/mp4' }).attachment;
    const v2 = upload({ name: 'b.mp4', contentType: 'video/mp4' }).attachment;
    const res = post({ token: TOKEN, action: 'ask', engine: 'instinct', prompt: 'x', attachments: [{ fileId: v1.fileId }, { fileId: v2.fileId }] });
    expect(res.ok).toBe(false);
    expect(slackPosts).toHaveLength(0);
  });
});
