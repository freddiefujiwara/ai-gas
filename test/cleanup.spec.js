import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';

// Orphan sweep over the API/ai Drive folder. All fixtures
// are dummy data.

const TOKEN = 'dummy-api-token';
const HOUR = 60 * 60 * 1000;
let props;
let sheets;
let driveFiles;
let chunkFolders;
let triggers;
let peerResponse;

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

function driveFile(id, ageHours, mimeType = 'image/png') {
  return {
    id,
    mimeType,
    created: new Date(Date.now() - ageHours * HOUR),
    trashed: false,
    getId() { return this.id; },
    getMimeType() { return this.mimeType; },
    getDateCreated() { return this.created; },
    isTrashed() { return this.trashed; },
    setTrashed(v) { this.trashed = v; },
  };
}

function seedMessages(attachments) {
  const sheet = makeSheet('messages');
  sheet.appendRow(['id', 'round', 'direction', 'text', 'at', 'msg_id', 'attachments']);
  sheet.appendRow(['req-1', 1, 'in', 'reply', '2026-12-01T00:00:00Z', '',
    JSON.stringify(attachments)]);
  sheets.messages = sheet;
}

beforeEach(() => {
  props = { API_TOKEN: TOKEN, SPREADSHEET_ID: 'dummy-sheet-id' };
  sheets = {};
  driveFiles = [];
  chunkFolders = [];
  triggers = [];
  peerResponse = null;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));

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
    formatDate: vi.fn((date) => new Date(date).toISOString().slice(0, 10)),
    getUuid: vi.fn(() => 'uuid-1'),
  };
  global.SpreadsheetApp = {
    openById: vi.fn(() => ({
      getSheetByName: (name) => sheets[name] ?? null,
      insertSheet: (name) => { sheets[name] = makeSheet(name); return sheets[name]; },
    })),
  };
  global.ScriptApp = {
    getProjectTriggers: vi.fn(() => triggers),
    newTrigger: vi.fn((handler) => ({
      timeBased: () => ({
        everyMinutes: () => ({ create: () => ({}) }),
        everyHours: (hours) => ({
          create: () => {
            const t = { getHandlerFunction: () => handler, hours };
            triggers.push(t);
            return t;
          },
        }),
      }),
    })),
    deleteTrigger: vi.fn(),
  };
  global.LockService = {
    getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
  };
  const folder = {
    getFoldersByName: () => ({ hasNext: () => true, next: () => folder }),
    createFolder: () => folder,
    getFiles: () => {
      let i = 0;
      return {
        hasNext: () => i < driveFiles.length,
        next: () => driveFiles[i++],
      };
    },
    // API/<CHUNKS_FOLDER_NAME>/<uploadId> folders (abandoned uploads).
    getFolders: () => {
      let i = 0;
      return {
        hasNext: () => i < chunkFolders.length,
        next: () => chunkFolders[i++],
      };
    },
  };
  global.DriveApp = {
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
    getFoldersByName: () => ({ hasNext: () => true, next: () => folder }),
    createFolder: () => folder,
    getFileById: (id) => driveFiles.find((f) => f.id === id),
  };
  global.UrlFetchApp = {
    fetch: vi.fn(() => peerResponse),
  };
  global.Logger = { log: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cleanupOrphanAttachments', () => {
  it('trashes only unreferenced images past the grace period', () => {
    seedMessages([{ name: 'kept.png', url: 'https://example.invalid/kept', fileId: 'kept-old' }]);
    const orphan = driveFile('orphan-old', 7);
    const referenced = driveFile('kept-old', 24 * 31);
    const young = driveFile('orphan-young', 1);
    const doc = driveFile('old-doc', 24 * 31, 'application/pdf');
    driveFiles = [orphan, referenced, young, doc];

    const summary = Code.cleanupOrphanAttachments();

    expect(orphan.trashed).toBe(true);
    expect(referenced.trashed).toBe(false);
    expect(young.trashed).toBe(false);
    expect(doc.trashed).toBe(false);
    expect(summary).toMatchObject({
      scanned: 4, trashed: 1, keptReferenced: 1, keptYoung: 1,
      keptNonImage: 1, errors: 0, peerChecked: false,
    });
    expect(global.Logger.log).toHaveBeenCalledWith(
      expect.stringContaining('cleanupOrphanAttachments:'));
  });

  it('keeps files the peer deployment still references', () => {
    seedMessages([]);
    props.PEER_EXEC_URL = 'https://example.invalid/exec';
    props.PEER_API_TOKEN = 'dummy-peer-token';
    peerResponse = {
      getResponseCode: () => 200,
      getContentText: () => JSON.stringify({ ok: true, fileIds: ['peer-kept'] }),
    };
    const peerKept = driveFile('peer-kept', 40);
    const orphan = driveFile('orphan-old', 40);
    driveFiles = [peerKept, orphan];

    const summary = Code.cleanupOrphanAttachments();

    expect(peerKept.trashed).toBe(false);
    expect(orphan.trashed).toBe(true);
    expect(summary.peerChecked).toBe(true);
    const [url, options] = global.UrlFetchApp.fetch.mock.calls[0];
    expect(url).toBe('https://example.invalid/exec');
    expect(JSON.parse(options.payload).action).toBe('attachment_ids');
  });

  it('fails closed when a configured peer cannot be checked', () => {
    seedMessages([]);
    props.PEER_EXEC_URL = 'https://example.invalid/exec';
    peerResponse = {
      getResponseCode: () => 500,
      getContentText: () => 'error',
    };
    const orphan = driveFile('orphan-old', 40);
    driveFiles = [orphan];

    expect(() => Code.cleanupOrphanAttachments()).toThrow(/peer attachment check/);
    expect(orphan.trashed).toBe(false);
  });

  it('answers attachment_ids for the peer check, behind auth', () => {
    seedMessages([{ name: 'a.png', url: 'https://example.invalid/a', fileId: 'file-a' }]);
    const post = (body) => JSON.parse(
      Code.doPost({ postData: { contents: JSON.stringify(body) } }).text);
    expect(post({ token: TOKEN, action: 'attachment_ids' }))
      .toEqual({ ok: true, fileIds: ['file-a'] });
    expect(post({ token: 'wrong', action: 'attachment_ids' }).ok).toBe(false);
  });

  it('trashes abandoned chunk-upload folders past the grace period only', () => {
    seedMessages([]);
    const stale = driveFile('upload-stale', 7, 'application/octet-stream');
    const fresh = driveFile('upload-fresh', 1, 'application/octet-stream');
    chunkFolders = [stale, fresh];

    const summary = Code.cleanupOrphanAttachments();

    expect(stale.trashed).toBe(true);
    expect(fresh.trashed).toBe(false);
    expect(summary).toMatchObject({
      chunkUploadsScanned: 2, chunkUploadsTrashed: 1, chunkUploadsKeptYoung: 1,
    });
  });

  it('installs the sweep trigger only once, every 6 hours', () => {
    Code.ensureCleanupTrigger();
    Code.ensureCleanupTrigger();
    expect(triggers).toHaveLength(1);
    expect(triggers[0].getHandlerFunction()).toBe('cleanupOrphanAttachments');
    expect(triggers[0].hours).toBe(6);
    // grace + interval stays within the 24-hour orphan deadline
    expect(Code.ORPHAN_GRACE_HOURS + Code.ORPHAN_CLEANUP_INTERVAL_HOURS)
      .toBeLessThanOrEqual(24);
  });
});
