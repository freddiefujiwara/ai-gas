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
let chunksFolder;
let cacheStore;
let driveRelay;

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

function makeFile(id, name, type, parentId) {
  const f = {
    id, name, type, trashed: false, sharing: null, blob: null,
    getId() { return this.id; },
    getName() { return this.name; },
    getMimeType() { return this.type; },
    isTrashed() { return this.trashed; },
    setTrashed(v) { this.trashed = v; },
    setSharing(access, perm) { this.sharing = [access, perm]; },
    getSize() { return this.blob ? this.blob.bytes.length : 0; },
    getBlob() { const self = this; return { getBytes: () => (self.blob ? self.blob.bytes : []) }; },
    getParents() {
      const list = [{ getId: () => parentId }];
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
  };
  files[id] = f;
  return f;
}

function makeFolder(id) {
  const f = {
    id, trashed: false, children: {}, files: [],
    getId() { return this.id; },
    isTrashed() { return this.trashed; },
    setTrashed(v) { this.trashed = v; },
    createFile(blob) {
      const file = makeFile(`drive-${Object.keys(files).length + 1}`, blob.name, blob.type, this.id);
      file.blob = blob;
      this.files.push(file);
      return file;
    },
    createFolder(name) {
      const sub = makeFolder(`${this.id}-${name}`);
      this.children[name] = sub;
      return sub;
    },
    getFoldersByName(name) {
      const list = this.children[name] && !this.children[name].trashed ? [this.children[name]] : [];
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
    getFilesByName(name) {
      const list = this.files.filter((x) => x.name === name && !x.trashed);
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
  };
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
  folder = makeFolder('folder-ai');
  chunksFolder = makeFolder('folder-ai-chunks');
  cacheStore = new Map();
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
  // Fake Drive resumable-upload session for assembleChunkedVideo:
  // records the PUT ranges and payloads, answers the status probe,
  // and can be told to fail the next slice PUT once.
  driveRelay = {
    sessionUri: 'https://upload.example.invalid/session-1',
    total: 0,
    meta: null,
    received: 0,
    puts: [],
    probes: 0,
    failStart: 0,
    failNextPut: null, // 'network' | 'network-after-write' | HTTP code
    probeRangeOverride: null,
    fileId: null,
  };
  global.ScriptApp = {
    getOAuthToken: vi.fn(() => 'dummy-oauth-token'),
    getProjectTriggers: vi.fn(() => []),
    newTrigger: vi.fn(() => ({
      timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }),
    })),
    deleteTrigger: vi.fn(),
  };
  global.LockService = { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) };
  global.CacheService = {
    getScriptCache: () => ({
      get: (k) => (cacheStore.has(k) ? cacheStore.get(k) : null),
      put: (k, v) => { cacheStore.set(k, v); },
    }),
  };
  const apiFolder = makeFolder('folder-api');
  apiFolder.children.ai = folder;
  apiFolder.children[Code.CHUNKS_FOLDER_NAME] = chunksFolder;
  global.DriveApp = {
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
    getFoldersByName: (name) => {
      const list = name === 'API' ? [apiFolder] : [];
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    },
    getFileById: (id) => {
      if (!files[id]) throw new Error('not found');
      return files[id];
    },
  };
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      const relayResponse = (code, body, headers) => ({
        getResponseCode: () => code,
        getContentText: () => (body === undefined ? '' : body),
        getHeaders: () => headers || {},
      });
      if (url === Code.DRIVE_RESUMABLE_URL) {
        if (driveRelay.failStart) return relayResponse(driveRelay.failStart, 'error');
        driveRelay.meta = JSON.parse(options.payload);
        driveRelay.total = Number(options.headers['X-Upload-Content-Length']);
        return relayResponse(200, '', { Location: driveRelay.sessionUri });
      }
      if (url === driveRelay.sessionUri) {
        const range = options.headers['Content-Range'];
        const probe = /^bytes \*\/(\d+)$/.exec(range);
        if (probe) {
          driveRelay.probes += 1;
          if (driveRelay.received >= driveRelay.total) {
            return relayResponse(201, JSON.stringify({ id: driveRelay.fileId }));
          }
          if (driveRelay.probeRangeOverride) return relayResponse(308, '', { Range: driveRelay.probeRangeOverride });
          const headers = driveRelay.received > 0 ? { Range: 'bytes=0-' + (driveRelay.received - 1) } : {};
          return relayResponse(308, '', headers);
        }
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        const startB = Number(m[1]);
        const endB = Number(m[2]);
        const totalB = Number(m[3]);
        if (driveRelay.failNextPut) {
          const mode = driveRelay.failNextPut;
          driveRelay.failNextPut = null;
          if (mode === 'network') throw new Error('dummy network failure');
          if (mode === 'network-after-write') {
            // The bytes landed (and the file may exist) but the
            // response was lost.
            driveRelay.received += options.payload.length;
            driveRelay.puts.push({ range, bytesLength: options.payload.length });
            if (endB === totalB - 1) {
              const f = makeFile(`drive-${Object.keys(files).length + 1}`, driveRelay.meta.name, driveRelay.meta.mimeType, 'folder-ai');
              driveRelay.fileId = f.id;
            }
            throw new Error('dummy network failure');
          }
          return relayResponse(mode, 'error');
        }
        if (startB !== driveRelay.received) return relayResponse(400, 'bad range');
        driveRelay.received += options.payload.length;
        driveRelay.puts.push({ range, bytesLength: options.payload.length });
        if (endB === totalB - 1) {
          const f = makeFile(`drive-${Object.keys(files).length + 1}`, driveRelay.meta.name, driveRelay.meta.mimeType, 'folder-ai');
          driveRelay.fileId = f.id;
          return relayResponse(201, JSON.stringify({ id: f.id }));
        }
        return relayResponse(308, '', {});
      }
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

  it('rejects videos over the 100MB cap', () => {
    global.Utilities.base64Decode = vi.fn(() => ({ length: Code.MAX_VIDEO_BYTES + 1 }));
    expect(upload({ contentType: 'video/mp4' }).ok).toBe(false);
    expect(Object.keys(files)).toHaveLength(0);
  });
});

// Chunked video uploads (action "upload_chunk"): slices land in
// API/ai-chunks/<uploadId>/ and the last one joins them into API/ai.
const uploadChunk = (extra = {}) => post({
  token: TOKEN, action: 'upload_chunk',
  uploadId: 'dummy-upload-id-1', index: 0, total: 1,
  name: 'clip.mp4', contentType: 'video/mp4', dataBase64: 'AAAA',
  ...extra,
});

describe('upload_chunk', () => {
  it('caps and chunk geometry match the 100MB / 8MiB design', () => {
    expect(Code.MAX_VIDEO_BYTES).toBe(100 * 1024 * 1024);
    expect(Code.MAX_VIDEO_CHUNK_BYTES).toBe(8 * 1024 * 1024);
    expect(Code.MAX_VIDEO_CHUNKS).toBe(13);
  });

  it('assembles a single-chunk video like a plain upload', () => {
    const res = uploadChunk();
    // drive-1 is the slice in the chunk folder, drive-2 the joined video.
    expect(res).toEqual({
      ok: true,
      attachment: { name: 'clip.mp4', url: 'https://drive.google.com/file/d/drive-2/view', fileId: 'drive-2', contentType: 'video/mp4' },
    });
    expect(files['drive-2'].sharing).toEqual(['ANYONE_WITH_LINK', 'VIEW']);
    // The in-flight folder is trashed once the video exists.
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
  });

  it('relays multi-chunk uploads to Drive in order and reports progress', () => {
    const first = uploadChunk({ index: 0, total: 3, dataBase64: 'AAAA' });
    expect(first).toEqual({ ok: true, received: 1, total: 3 });
    expect(Object.keys(files)).toHaveLength(1); // only the slice so far
    uploadChunk({ index: 1, total: 3, dataBase64: 'BBBB' });
    const last = uploadChunk({ index: 2, total: 3, dataBase64: 'CCCC' });
    expect(last.ok).toBe(true);
    // base64Decode mock: 4 chars -> 3 bytes per slice. The slices were
    // PUT to the resumable session in order, one at a time.
    expect(driveRelay.puts.map((p) => p.range)).toEqual([
      'bytes 0-2/9', 'bytes 3-5/9', 'bytes 6-8/9',
    ]);
    expect(driveRelay.received).toBe(9);
    expect(driveRelay.meta).toEqual({ name: 'clip.mp4', mimeType: 'video/mp4', parents: ['folder-ai'] });
    const saved = Object.values(files).find((f) => f.type === 'video/mp4');
    expect(saved.getParents().next().getId()).toBe('folder-ai');
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
  });

  it('rejects bad shape: id, index, count, type, empty or oversized slice', () => {
    expect(uploadChunk({ uploadId: 'bad id!' }).ok).toBe(false);
    expect(uploadChunk({ total: 0 }).ok).toBe(false);
    expect(uploadChunk({ total: Code.MAX_VIDEO_CHUNKS + 1 }).ok).toBe(false);
    expect(uploadChunk({ index: -1 }).ok).toBe(false);
    expect(uploadChunk({ index: 1, total: 1 }).ok).toBe(false);
    expect(uploadChunk({ contentType: 'image/png' }).ok).toBe(false);
    expect(uploadChunk({ dataBase64: '' }).ok).toBe(false);
    // A slice whose base64 string alone exceeds the 8MiB bound is
    // rejected before decoding.
    expect(uploadChunk({ dataBase64: 'A'.repeat(Math.ceil(Code.MAX_VIDEO_CHUNK_BYTES / 3) * 4 + 9) }).ok).toBe(false);
    expect(Object.keys(files)).toHaveLength(0);
  });

  it('fails and cleans up when a slice is missing at assembly', () => {
    uploadChunk({ index: 0, total: 2 });
    const res = uploadChunk({ index: 1, total: 2, uploadId: 'other-upload-id' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('missing chunk');
    // The broken upload's folder went to the trash; the healthy one stays.
    expect(chunksFolder.children['other-upload-id'].trashed).toBe(true);
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBeFalsy();
    expect(Object.values(files).filter((f) => f.type === 'video/mp4')).toHaveLength(0);
  });

  it('fails and cleans up when the joined video exceeds the cap', () => {
    global.Utilities.base64Decode = vi.fn(() => ({ length: Code.MAX_VIDEO_CHUNK_BYTES }));
    for (let i = 0; i < Code.MAX_VIDEO_CHUNKS - 1; i += 1) {
      expect(uploadChunk({ index: i, total: Code.MAX_VIDEO_CHUNKS }).ok).toBe(true);
    }
    const res = uploadChunk({ index: Code.MAX_VIDEO_CHUNKS - 1, total: Code.MAX_VIDEO_CHUNKS });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('too large');
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
    expect(Object.values(files).filter((f) => f.type === 'video/mp4')).toHaveLength(0);
  });

  it('answers a retried final slice with the same attachment', () => {
    const first = uploadChunk();
    const again = uploadChunk();
    expect(again).toEqual(first);
    expect(Object.values(files).filter((f) => f.type === 'video/mp4')).toHaveLength(1);
  });

  it('overwrites a re-delivered intermediate slice', () => {
    uploadChunk({ index: 0, total: 2, dataBase64: 'AAAA' });
    uploadChunk({ index: 0, total: 2, dataBase64: 'BBBB' });
    const folderFiles = chunksFolder.children['dummy-upload-id-1'].files;
    expect(folderFiles.filter((f) => !f.trashed)).toHaveLength(1);
    expect(uploadChunk({ index: 1, total: 2, dataBase64: 'CCCC' }).ok).toBe(true);
    expect(driveRelay.received).toBe(6); // BBBB + CCCC, not AAAA
  });

  it('requires authentication', () => {
    const res = post({ action: 'upload_chunk', uploadId: 'dummy-upload-id-1', index: 0, total: 1, contentType: 'video/mp4', dataBase64: 'AAAA' });
    expect(res.ok).toBe(false);
  });

  it('fails and cleans up when Drive rejects the upload session', () => {
    driveRelay.failStart = 403;
    const res = uploadChunk();
    expect(res.ok).toBe(false);
    expect(res.error).toContain('video assembly failed (start): HTTP 403');
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
    expect(Object.values(files).filter((f) => f.type === 'video/mp4')).toHaveLength(0);
  });

  it('resends a slice once after a transient PUT failure, guided by the probe', () => {
    uploadChunk({ index: 0, total: 2, dataBase64: 'AAAA' });
    driveRelay.failNextPut = 500;
    const res = uploadChunk({ index: 1, total: 2, dataBase64: 'CCCC' });
    expect(res.ok).toBe(true);
    expect(driveRelay.probes).toBe(1);
    // The failed PUT recorded nothing, so each byte was sent once.
    expect(driveRelay.received).toBe(6);
    expect(driveRelay.puts.map((p) => p.range)).toEqual(['bytes 0-2/6', 'bytes 3-5/6']);
  });

  it('adopts the finished file when the final PUT response was lost', () => {
    driveRelay.failNextPut = 'network-after-write';
    const res = uploadChunk();
    expect(res.ok).toBe(true);
    expect(res.attachment.fileId).toBe(driveRelay.fileId);
    expect(driveRelay.probes).toBe(1);
    // No resend happened: the bytes were written exactly once.
    expect(driveRelay.received).toBe(3);
    expect(driveRelay.puts).toHaveLength(1);
  });

  it('fails and cleans up when the session is out of sync after a transient error', () => {
    uploadChunk({ index: 0, total: 2, dataBase64: 'AAAA' });
    driveRelay.failNextPut = 500;
    driveRelay.probeRangeOverride = 'bytes=0-99';
    const res = uploadChunk({ index: 1, total: 2, dataBase64: 'CCCC' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('session out of sync');
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
    expect(Object.values(files).filter((f) => f.type === 'video/mp4')).toHaveLength(0);
  });

  it('fails and cleans up on a hard 4xx during a slice PUT', () => {
    driveRelay.failNextPut = 416;
    const res = uploadChunk();
    expect(res.ok).toBe(false);
    expect(res.error).toContain('video assembly failed (chunk 0): HTTP 416');
    expect(chunksFolder.children['dummy-upload-id-1'].trashed).toBe(true);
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
