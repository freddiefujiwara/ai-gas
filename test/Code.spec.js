import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Code from '../src/Code.js';
import { TEST_JWKS_JSON, mintIdToken, tamperIdToken } from './jwtTestHelper.js';

// All fixtures are dummy data. Never copy real mail content,
// real addresses of the owner, or real request text into tests.
// Muse's mailbox address is a dummy here too; the code reads
// the real one from the MUSE_EMAIL script property.

const MUSE = 'claude@example.com';
const TOKEN = 'dummy-token';
const BRIDGE_URL = 'https://script.google.com/macros/s/TEST_GMAIL_GAS/exec';
const BRIDGE_TOKEN = 'dummy-bridge-token-0123456789abcdef';

let props;
let sheets;
let triggers;
let uuidCounter;
let driveFiles;
let driveFolders;
let fileCounter;
let bridgeCalls;
let bridgeReplies;
let bridgeHandler;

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

function bridgeFetch(url, options) {
  expect(url).toBe(BRIDGE_URL);
  const body = JSON.parse(options.payload);
  expect(body.token).toBe(BRIDGE_TOKEN);
  bridgeCalls.push(body);
  if (bridgeHandler) return bridgeHandler(body);
  if (body.action === 'bridge_send' || body.action === 'bridge_reply') {
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, mode: 'live', sent: true, ref: 'live-send:x' }) };
  }
  if (body.action === 'bridge_replies') {
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: true, mode: 'live', replies: bridgeReplies }) };
  }
  return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ ok: false }) };
}

function b64(text) {
  return Buffer.from(text).toString('base64');
}

function bridgeReply(overrides = {}) {
  return {
    id: 'reply-1',
    subject: 'Re: dummy',
    receivedAt: new Date().toISOString(),
    message: 'Answer',
    attachments: [],
    ...overrides,
  };
}

function makeDriveFile(name) {
  const file = {
    id: `file-${++fileCounter}`,
    name,
    trashed: false,
    sharing: null,
    getId: () => file.id,
    getName: () => file.name,
    setSharing(access, permission) { file.sharing = { access, permission }; },
    setTrashed(value) { file.trashed = value; },
  };
  return file;
}

function folderIterator(matches) {
  return { hasNext: () => matches.length > 0, next: () => matches[0] };
}

function makeDriveFolder(name, parent = null) {
  const folder = {
    name,
    parent,
    files: [],
    createFile(blob) {
      const file = makeDriveFile(blob.getName());
      folder.files.push(file);
      driveFiles[file.id] = file;
      return file;
    },
    getFoldersByName(childName) {
      return folderIterator(driveFolders.filter((f) => f.parent === folder && f.name === childName));
    },
    createFolder(childName) {
      const child = makeDriveFolder(childName, folder);
      driveFolders.push(child);
      return child;
    },
  };
  return folder;
}

beforeEach(() => {
  props = {
    API_TOKEN: TOKEN, SPREADSHEET_ID: 'dummy-sheet-id', MUSE_EMAIL: MUSE,
    GMAIL_GAS_URL: BRIDGE_URL, GMAIL_GAS_API_TOKEN: BRIDGE_TOKEN,
  };
  sheets = {};
  triggers = [];
  bridgeCalls = [];
  bridgeReplies = [];
  bridgeHandler = null;
  uuidCounter = 0;
  driveFiles = {};
  driveFolders = [];
  fileCounter = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));

  global.ContentService = {
    createTextOutput: vi.fn((text) => {
      const out = { text, setMimeType: vi.fn(() => out) };
      return out;
    }),
    MimeType: { JSON: 'application/json' },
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
    base64Decode: vi.fn((s) => {
      if (s === 'BROKEN') throw new Error('boom');
      return Array.from(Buffer.from(s, 'base64'));
    }),
    newBlob: vi.fn((bytes, type, name) => ({ bytes, type, name, getName: () => name })),
  };
  global.SpreadsheetApp = {
    openById: vi.fn(() => ({
      getSheetByName: (name) => sheets[name] ?? null,
      insertSheet: (name) => { sheets[name] = makeSheet(name); return sheets[name]; },
    })),
    create: vi.fn(() => ({ getId: () => 'created-id', getUrl: () => 'https://example.invalid/sheet' })),
  };
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => bridgeFetch(url, options)),
  };
  global.ScriptApp = {
    getProjectTriggers: vi.fn(() => triggers),
    newTrigger: vi.fn(() => ({
      timeBased: () => ({
        everyMinutes: () => ({
          create: () => { const t = { getHandlerFunction: () => 'collectReplies' }; triggers.push(t); return t; },
        }),
      }),
    })),
    deleteTrigger: vi.fn((t) => { triggers = triggers.filter((x) => x !== t); }),
  };
  global.DriveApp = {
    Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
    Permission: { VIEW: 'VIEW' },
    getFoldersByName: vi.fn((name) =>
      folderIterator(driveFolders.filter((f) => f.parent === null && f.name === name))),
    createFolder: vi.fn((name) => {
      const folder = makeDriveFolder(name);
      driveFolders.push(folder);
      return folder;
    }),
    getFileById: vi.fn((id) => {
      const file = driveFiles[id];
      if (!file) throw new Error('file not found');
      return file;
    }),
  };
  global.LockService = {
    getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }),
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

describe('authorization', () => {
  it('refuses every call while API_TOKEN is unset', () => {
    props = {};
    expect(post({ token: TOKEN, action: 'ask', prompt: 'hi' }).ok).toBe(false);
    expect(get({ token: TOKEN, action: 'list' }).ok).toBe(false);
  });

  it('refuses a wrong token', () => {
    expect(post({ token: 'nope', action: 'ask', prompt: 'hi' }).ok).toBe(false);
    expect(bridgeCalls).toHaveLength(0);
  });
});

describe('ask', () => {
  it('sends the prompt to Muse with the id in the subject and stores it', () => {
    const res = post({ token: TOKEN, action: 'ask', prompt: 'What is on today?' });
    expect(res.ok).toBe(true);
    expect(res.status).toBe('pending');
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]).toMatchObject({
      action: 'bridge_send', to: MUSE, message: 'What is on today?',
    });
    expect(bridgeCalls[0].subject).toContain(`[ai-gas:${res.id}]`);
    // adaptive polling: the 1-minute trigger is created while pending
    expect(triggers.length).toBe(1);
  });

  it('rejects an empty or over-long prompt', () => {
    expect(post({ token: TOKEN, action: 'ask', prompt: '  ' }).ok).toBe(false);
    expect(post({ token: TOKEN, action: 'ask', prompt: 'x'.repeat(4001) }).ok).toBe(false);
  });
});

describe('collectReplies', () => {
  it('stores Muse reply, marks replied and stops the polling trigger', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({ id: 'reply-1', message: 'Answer' })];

    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('replied');
    expect(res.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'Question'],
      ['in', 'Answer'],
    ]);
    expect(triggers.length).toBe(0);
  });

  it('does not collect the same reply twice', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({ id: 'reply-1', message: 'Answer' })];
    Code.collectReplies();
    // simulate a later pending round; the bridge hands back the same
    // reply again and the stored copy must not duplicate
    post({ token: TOKEN, action: 'answer', id, text: 'Follow-up' });
    Code.collectReplies();
    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.messages.filter((m) => m.direction === 'in').length).toBe(1);
  });

  it('marks a request as timeout after 10 minutes without a reply', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    vi.setSystemTime(new Date('2026-11-25T00:11:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('timeout');
    // the request is still inside its collection window, so the
    // polling trigger stays alive for a late reply
    expect(triggers.length).toBe(1);
  });

  it('keeps a timed-out request timeout and keeps polling inside the window', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    vi.setSystemTime(new Date('2026-11-25T00:11:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('timeout');

    vi.setSystemTime(new Date('2026-11-25T02:00:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('timeout');
    expect(triggers.length).toBe(1);
  });

  it('collects a reply that arrives after the timeout and marks it replied', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    vi.setSystemTime(new Date('2026-11-25T00:11:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('timeout');

    bridgeReplies = [bridgeReply({ id: 'reply-late', message: 'Late answer' })];
    vi.setSystemTime(new Date('2026-11-25T05:00:00Z'));
    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('replied');
    expect(res.messages.map((m) => [m.direction, m.text])).toEqual([
      ['out', 'Question'],
      ['in', 'Late answer'],
    ]);
    expect(triggers.length).toBe(0);
  });

  it('stops collecting a timed-out request once the window has passed', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    vi.setSystemTime(new Date('2026-11-25T00:11:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('timeout');
    const replyChecks = () => bridgeCalls.filter((c) => c.action === 'bridge_replies').length;
    const checksAtTimeout = replyChecks();

    bridgeReplies = [bridgeReply({ id: 'reply-too-late', message: 'Too late' })];
    vi.setSystemTime(new Date('2026-11-26T01:00:00Z'));
    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('timeout');
    expect(res.messages.map((m) => m.direction)).toEqual(['out']);
    // outside the window the bridge is not even asked again
    expect(replyChecks()).toBe(checksAtTimeout);
    expect(triggers.length).toBe(0);
  });
});

describe('answer', () => {
  it('sends the follow-up through the bridge and returns to pending with round 2', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({ id: 'reply-1', message: 'Which day?' })];
    Code.collectReplies();

    const res = post({ token: TOKEN, action: 'answer', id, text: 'Tomorrow' });
    expect(res.ok).toBe(true);
    expect(res.round).toBe(2);
    // the bridge pins the recipient to Muse and keeps the thread;
    // ai-gas only hands it the Muse address and the Re: subject
    expect(bridgeCalls.at(-1)).toMatchObject({
      action: 'bridge_reply', id, round: 2, museEmail: MUSE,
      subject: `Re: [ai-gas:${id}] Question`, message: 'Tomorrow',
    });
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('pending');
    expect(triggers.length).toBe(1);
  });

  it('addresses the follow-up to Muse even when Muse has not replied yet (recipient regression)', () => {
    // Regression: a follow-up sent before any reply must still be
    // addressed to Muse, never to the owner himself.
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    const res = post({ token: TOKEN, action: 'answer', id, text: 'Please wait a moment' });
    expect(res.ok).toBe(true);
    expect(res.round).toBe(2);
    expect(bridgeCalls.at(-1)).toMatchObject({
      action: 'bridge_reply', museEmail: MUSE,
      subject: `Re: [ai-gas:${id}] Question`, message: 'Please wait a moment',
    });
    expect(get({ token: TOKEN, action: 'result', id }).status).toBe('pending');
  });

  it('fails for an unknown id', () => {
    expect(post({ token: TOKEN, action: 'answer', id: 'missing', text: 'x' }).ok).toBe(false);
  });
});

describe('reply attachments', () => {
  it('saves an image attachment to the Drive folder, shares it and returns its lh3 URL in result', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'See attached',
      attachments: [{ name: 'dummy.png', contentType: 'image/png', dataBase64: b64('dummy-bytes') }],
    })];

    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('replied');
    expect(res.messages[0].attachments).toEqual([]);
    expect(res.messages[1].attachments).toEqual([
      { name: 'dummy.png', url: 'https://lh3.googleusercontent.com/d/file-1', fileId: 'file-1' },
    ]);
    // saved into API/ai (API at the root, ai inside it), shared
    // with anyone with the link
    expect(driveFolders.map((f) => f.name)).toEqual(['API', 'ai']);
    expect(driveFolders[1].parent).toBe(driveFolders[0]);
    expect(driveFolders[1].files.map((f) => f.id)).toEqual(['file-1']);
    expect(driveFiles['file-1'].sharing).toEqual({ access: 'ANYONE_WITH_LINK', permission: 'VIEW' });
    // and recorded as JSON in the messages sheet
    const stored = JSON.parse(sheets.messages.rows[2][6]);
    expect(stored).toEqual(res.messages[1].attachments);
  });

  it('reuses an existing API folder and only creates the ai subfolder', () => {
    const api = makeDriveFolder('API');
    driveFolders.push(api);
    api.createFolder('other-app');
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'See attached',
      attachments: [{ name: 'dummy.png', contentType: 'image/png', dataBase64: b64('dummy-bytes') }],
    })];

    Code.collectReplies();

    expect(driveFolders.map((f) => f.name)).toEqual(['API', 'other-app', 'ai']);
    const aiFolder = driveFolders.find((f) => f.name === 'ai');
    expect(aiFolder.parent).toBe(api);
    expect(aiFolder.files.map((f) => f.id)).toEqual(['file-1']);
    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.messages[1].attachments[0].url).toBe('https://lh3.googleusercontent.com/d/file-1');
  });

  it('ignores non-image attachments', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'Document attached',
      attachments: [
        { name: 'dummy.pdf', contentType: 'application/pdf', dataBase64: b64('pdf') },
        { name: 'dummy.txt', contentType: 'text/plain', dataBase64: b64('txt') },
      ],
    })];

    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('replied');
    expect(res.messages[1].attachments).toEqual([]);
    expect(driveFolders).toEqual([]);
    expect(Object.keys(driveFiles)).toEqual([]);
  });

  it('returns an empty attachments array when a reply has none', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({ id: 'reply-1', message: 'Answer' })];
    Code.collectReplies();
    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.messages.map((m) => m.attachments)).toEqual([[], []]);
  });

  it('skips oversized images and caps the import at 4 per message', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    const images = [{ name: 'huge.png', contentType: 'image/png', dataBase64: Buffer.alloc(10 * 1024 * 1024 + 1, 1).toString('base64') }];
    for (let i = 1; i <= 6; i++) {
      images.push({ name: `dummy-${i}.jpg`, contentType: 'image/jpeg', dataBase64: b64('x') });
    }
    bridgeReplies = [bridgeReply({ id: 'reply-1', message: 'Many images', attachments: images })];

    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.messages[1].attachments.map((a) => a.name)).toEqual([
      'dummy-1.jpg', 'dummy-2.jpg', 'dummy-3.jpg', 'dummy-4.jpg',
    ]);
  });

  it('keeps collecting the reply when one attachment is broken', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'Mixed attachments',
      attachments: [
        { name: 'broken.png', contentType: 'image/png', dataBase64: 'BROKEN' },
        { name: 'fine.png', contentType: 'image/png', dataBase64: b64('fine') },
      ],
    })];

    Code.collectReplies();

    const res = get({ token: TOKEN, action: 'result', id });
    expect(res.status).toBe('replied');
    expect(res.messages[1].text).toBe('Mixed attachments');
    expect(res.messages[1].attachments.map((a) => a.name)).toEqual(['fine.png']);
  });

  it('trashes the Drive files when the conversation is deleted', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'With image',
      attachments: [{ name: 'dummy.png', contentType: 'image/png', dataBase64: b64('x') }],
    })];
    Code.collectReplies();
    expect(driveFiles['file-1'].trashed).toBe(false);

    expect(post({ token: TOKEN, action: 'delete', id })).toEqual({ ok: true, id });
    expect(driveFiles['file-1'].trashed).toBe(true);
  });

  it('trashes the Drive files when the 30-day purge removes the reply', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Old question' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'With image',
      attachments: [{ name: 'dummy.png', contentType: 'image/png', dataBase64: b64('x') }],
    })];
    Code.collectReplies();
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).ok).toBe(false);
    expect(driveFiles['file-1'].trashed).toBe(true);
  });

  it('reads a pre-migration messages sheet (no attachments column) as no attachments', () => {
    const legacy = makeSheet('messages');
    legacy.appendRow(['id', 'round', 'direction', 'text', 'at', 'msg_id']);
    legacy.appendRow(['legacy-1', 1, 'out', 'Legacy dummy prompt', '2026-11-25T00:00:00.000Z', '']);
    legacy.appendRow(['legacy-1', 1, 'in', 'Legacy dummy reply', '2026-11-25T00:01:00.000Z', 'legacy-msg']);
    sheets.messages = legacy;
    const req = makeSheet('requests');
    req.appendRow(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title']);
    req.appendRow(['legacy-1', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:01:00.000Z', '']);
    sheets.requests = req;

    const res = get({ token: TOKEN, action: 'result', id: 'legacy-1' });
    expect(res.ok).toBe(true);
    expect(legacy.rows[0]).toContain('attachments');
    expect(res.messages.map((m) => m.attachments)).toEqual([[], []]);
  });
});

describe('list', () => {
  it('returns recent requests without message bodies', () => {
    post({ token: TOKEN, action: 'ask', prompt: 'One' });
    const res = get({ token: TOKEN, action: 'list' });
    expect(res.ok).toBe(true);
    expect(res.requests.length).toBe(1);
    expect(res.requests[0].status).toBe('pending');
    expect(res.requests[0].text).toBeUndefined();
  });
});

describe('rename', () => {
  it('sets and clears a title without touching last_activity_at', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Dummy question' });
    const before = get({ token: TOKEN, action: 'result', id });
    const res = post({ token: TOKEN, action: 'rename', id, title: '  Dummy title  ' });
    expect(res).toEqual({ ok: true, id, title: 'Dummy title' });
    const after = get({ token: TOKEN, action: 'result', id });
    expect(after.title).toBe('Dummy title');
    expect(after.last_activity_at).toBe(before.last_activity_at);
    expect(post({ token: TOKEN, action: 'rename', id, title: '' }).title).toBe('');
    expect(get({ token: TOKEN, action: 'result', id }).title).toBe('');
  });
  it('rejects an over-long title and an unknown id', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Dummy' });
    expect(post({ token: TOKEN, action: 'rename', id, title: 'x'.repeat(101) }).ok).toBe(false);
    expect(post({ token: TOKEN, action: 'rename', id, title: 'x'.repeat(100) }).ok).toBe(true);
    expect(post({ token: TOKEN, action: 'rename', id: 'missing', title: 'x' }).ok).toBe(false);
  });
});

describe('delete', () => {
  it('removes the request and all its messages', () => {
    const a = post({ token: TOKEN, action: 'ask', prompt: 'Dummy A' });
    const b = post({ token: TOKEN, action: 'ask', prompt: 'Dummy B' });
    expect(post({ token: TOKEN, action: 'delete', id: a.id })).toEqual({ ok: true, id: a.id });
    expect(get({ token: TOKEN, action: 'result', id: a.id }).ok).toBe(false);
    expect(get({ token: TOKEN, action: 'list' }).requests.map((r) => r.id)).toEqual([b.id]);
    expect(sheets.messages.rows.filter((r) => r[0] === a.id)).toHaveLength(0);
    expect(sheets.messages.rows.filter((r) => r[0] === b.id).length).toBeGreaterThan(0);
  });
  it('fails for an unknown id', () => {
    expect(post({ token: TOKEN, action: 'delete', id: 'missing' }).ok).toBe(false);
  });
  it('stops the polling trigger when the last pending request is deleted', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Dummy pending' });
    expect(triggers.length).toBe(1);
    post({ token: TOKEN, action: 'delete', id });
    expect(triggers.length).toBe(0);
  });
});

describe('delete_all', () => {
  it('removes every conversation of the kind, beyond the 20-row list cap', () => {
    for (let i = 1; i <= 25; i++) {
      post({
        token: TOKEN, action: 'register', kind: 'translate',
        prompt: `Dummy translate ${i}`, answer: `Dummy answer ${i}`,
      });
    }
    const a = post({ token: TOKEN, action: 'register', prompt: 'Dummy chat A', answer: 'Answer A' });
    const b = post({ token: TOKEN, action: 'register', prompt: 'Dummy chat B', answer: 'Answer B' });
    // the list the front end accumulates is capped at 20 rows
    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).requests).toHaveLength(20);

    const res = post({ token: TOKEN, action: 'delete_all', kind: 'translate' });
    expect(res).toEqual({ ok: true, kind: 'translate', deleted: 25 });

    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).requests).toHaveLength(0);
    const chats = get({ token: TOKEN, action: 'list' });
    expect(chats.requests.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    const remainingIds = new Set(sheets.messages.rows.slice(1).map((r) => r[0]));
    expect([...remainingIds].sort()).toEqual([a.id, b.id].sort());
  });

  it('defaults to the chat kind when kind is omitted', () => {
    post({ token: TOKEN, action: 'register', prompt: 'Dummy chat', answer: 'Answer' });
    post({ token: TOKEN, action: 'register', kind: 'translate', prompt: 'Dummy translate', answer: 'Answer' });

    const res = post({ token: TOKEN, action: 'delete_all' });
    expect(res).toEqual({ ok: true, kind: 'chat', deleted: 1 });
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(0);
    expect(get({ token: TOKEN, action: 'list', kind: 'translate' }).requests).toHaveLength(1);
  });

  it('classifies pre-kind rows by the translate marker, like list does', () => {
    const requestsSheet = makeSheet('requests');
    requestsSheet.rows.push(['id', 'created_at', 'status', 'round', 'last_activity_at', 'title', 'engine', 'app']);
    requestsSheet.rows.push(['legacy-t', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'groq', 'ai']);
    requestsSheet.rows.push(['legacy-c', '2026-11-25T01:00:00.000Z', 'replied', 1, '2026-11-25T01:00:00.000Z', '', 'groq', 'ai']);
    sheets.requests = requestsSheet;
    const messagesSheet = makeSheet('messages');
    messagesSheet.rows.push(['id', 'round', 'direction', 'text', 'at', 'msg_id', 'attachments']);
    messagesSheet.rows.push(['legacy-t', 1, 'out', '【翻訳依頼】dummy translate request', '2026-11-25T00:00:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-t', 1, 'in', 'Dummy translation', '2026-11-25T00:01:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-c', 1, 'out', 'Dummy chat question', '2026-11-25T01:00:00.000Z', '', '']);
    messagesSheet.rows.push(['legacy-c', 1, 'in', 'Dummy chat answer', '2026-11-25T01:01:00.000Z', '', '']);
    sheets.messages = messagesSheet;

    const res = post({ token: TOKEN, action: 'delete_all', kind: 'translate' });
    expect(res).toEqual({ ok: true, kind: 'translate', deleted: 1 });
    expect(requestsSheet.rows.slice(1).map((r) => r[0])).toEqual(['legacy-c']);
    expect(messagesSheet.rows.slice(1).map((r) => r[0])).toEqual(['legacy-c', 'legacy-c']);
  });

  it('reports deleted:0 when nothing matches and deletes nothing', () => {
    post({ token: TOKEN, action: 'register', prompt: 'Dummy chat', answer: 'Answer' });
    const res = post({ token: TOKEN, action: 'delete_all', kind: 'translate' });
    expect(res).toEqual({ ok: true, kind: 'translate', deleted: 0 });
    expect(get({ token: TOKEN, action: 'list' }).requests).toHaveLength(1);
  });

  it('trashes the Drive files of the deleted conversations', () => {
    post({ token: TOKEN, action: 'ask', kind: 'translate', prompt: 'Dummy translate with image' });
    bridgeReplies = [bridgeReply({
      id: 'reply-1', message: 'With image',
      attachments: [{ name: 'dummy.png', contentType: 'image/png', dataBase64: b64('x') }],
    })];
    Code.collectReplies();
    expect(driveFiles['file-1'].trashed).toBe(false);

    const res = post({ token: TOKEN, action: 'delete_all', kind: 'translate' });
    expect(res.deleted).toBe(1);
    expect(driveFiles['file-1'].trashed).toBe(true);
  });

  it('stops the polling trigger when the last pending request is deleted', () => {
    post({ token: TOKEN, action: 'ask', kind: 'translate', prompt: 'Dummy pending' });
    expect(triggers.length).toBe(1);
    post({ token: TOKEN, action: 'delete_all', kind: 'translate' });
    expect(triggers.length).toBe(0);
  });

  it('requires authentication', () => {
    expect(post({ action: 'delete_all', kind: 'translate' }).ok).toBe(false);
  });
});

describe('list title/preview and result title', () => {
  it('returns title and the first outgoing line as preview', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'First line dummy\nsecond line' });
    post({ token: TOKEN, action: 'rename', id, title: 'Named dummy' });
    const res = get({ token: TOKEN, action: 'list' });
    expect(res.requests[0].title).toBe('Named dummy');
    expect(res.requests[0].preview).toBe('First line dummy');
    expect(get({ token: TOKEN, action: 'result', id }).title).toBe('Named dummy');
  });
  it('truncates the preview to 50 characters', () => {
    post({ token: TOKEN, action: 'ask', prompt: 'y'.repeat(80) });
    const res = get({ token: TOKEN, action: 'list' });
    expect(res.requests[0].preview).toBe('y'.repeat(50));
    expect(res.requests[0].title).toBe('');
  });
});

describe('requests sheet migration (no title column)', () => {
  it('adds the title column to a pre-existing sheet and rename/list still work', () => {
    // Simulate a sheet created before the title column existed.
    const legacy = makeSheet('requests');
    legacy.appendRow(['id', 'created_at', 'status', 'round', 'last_activity_at']);
    legacy.appendRow(['legacy-1', '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z']);
    sheets.requests = legacy;
    const msg = makeSheet('messages');
    msg.appendRow(['id', 'round', 'direction', 'text', 'at', 'msg_id']);
    msg.appendRow(['legacy-1', 1, 'out', 'Legacy dummy prompt', '2026-11-25T00:00:00.000Z', '']);
    sheets.messages = msg;

    const listed = get({ token: TOKEN, action: 'list' });
    expect(listed.ok).toBe(true);
    expect(legacy.rows[0]).toContain('title');
    expect(listed.requests[0].title).toBe('');
    expect(listed.requests[0].preview).toBe('Legacy dummy prompt');
    expect(post({ token: TOKEN, action: 'rename', id: 'legacy-1', title: 'Migrated' }).ok).toBe(true);
    expect(get({ token: TOKEN, action: 'result', id: 'legacy-1' }).title).toBe('Migrated');
  });
});

describe('retention', () => {
  it('purges rows older than 30 days', () => {
    const { id } = post({ token: TOKEN, action: 'ask', prompt: 'Old question' });
    vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    Code.collectReplies();
    expect(get({ token: TOKEN, action: 'result', id }).ok).toBe(false);
  });
});

describe('web sessions (Google sign-in exchange)', () => {
  const { createHash } = require('node:crypto');
  const PAYLOAD = { email: 'owner@example.com', email_verified: 'true', aud: 'dummy-client' };
  let ID_TOKEN;

  beforeEach(() => {
    props.ALLOWED_EMAIL = 'owner@example.com';
    props.GOOGLE_CLIENT_ID = 'dummy-client';
    props.GOOGLE_JWKS_JSON = TEST_JWKS_JSON;
    ID_TOKEN = mintIdToken({ aud: 'dummy-client', email_verified: 'true' });
    global.Utilities.computeDigest = (_algo, text) =>
      [...createHash('sha256').update(String(text)).digest()].map((b) => (b > 127 ? b - 256 : b));
    global.Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
    global.Utilities.Charset = { UTF_8: 'UTF_8' };
    // Local JWT verification must not fetch for a known kid: any
    // non-bridge fetch (the old tokeninfo call) fails the test.
    global.UrlFetchApp = {
      fetch: vi.fn((url, options) => {
        if (url === BRIDGE_URL) return bridgeFetch(url, options);
        throw new Error('unexpected UrlFetch: ' + url);
      }),
    };
  });

  it('accepts only the allowed, verified account with the right audience', () => {
    expect(Code.isAllowedIdTokenPayload(PAYLOAD)).toBe(true);
    expect(Code.isAllowedIdTokenPayload({ ...PAYLOAD, email: 'other@example.com' })).toBe(false);
    expect(Code.isAllowedIdTokenPayload({ ...PAYLOAD, email_verified: 'false' })).toBe(false);
    expect(Code.isAllowedIdTokenPayload({ ...PAYLOAD, aud: 'another-client' })).toBe(false);
    expect(Code.isAllowedIdTokenPayload(null)).toBe(false);
  });

  it('accepts any account from a comma-separated ALLOWED_EMAIL list', () => {
    props.ALLOWED_EMAIL = 'owner@example.com, second@example.com';
    expect(Code.isAllowedIdTokenPayload({ ...PAYLOAD, email: 'second@example.com' })).toBe(true);
    expect(Code.isAllowedIdTokenPayload({ ...PAYLOAD, email: 'third@example.com' })).toBe(false);
  });

  it('fails closed while ALLOWED_EMAIL is unset', () => {
    delete props.ALLOWED_EMAIL;
    expect(Code.isAllowedIdTokenPayload(PAYLOAD)).toBe(false);
  });

  it('fails closed while GOOGLE_CLIENT_ID is unset', () => {
    delete props.GOOGLE_CLIENT_ID;
    expect(Code.isAllowedIdTokenPayload(PAYLOAD)).toBe(false);
    expect(post({ action: 'exchange_session', idToken: ID_TOKEN }).ok).toBe(false);
  });

  it('exchanges a valid ID token for a session that opens the API', () => {
    const res = post({ action: 'exchange_session', idToken: ID_TOKEN });
    expect(res.ok).toBe(true);
    expect(typeof res.sessionToken).toBe('string');
    // the session token works in place of the API token
    const asked = post({ sessionToken: res.sessionToken, action: 'ask', prompt: 'hello from web' });
    expect(asked.ok).toBe(true);
    expect(get({ sessionToken: res.sessionToken, action: 'list' }).ok).toBe(true);
    // and the stored value is a hash, not the raw token
    const rows = sheets.sessions.rows;
    expect(rows.length).toBe(2); // header + one session
    expect(rows[1][0]).not.toContain(res.sessionToken);
    expect(rows[1][0]).toBe(Code.sha256Hex(res.sessionToken));
  });

  it('rejects the exchange when the token does not verify locally', () => {
    expect(post({ action: 'exchange_session', idToken: 'bad' }).ok).toBe(false);
    expect(post({ action: 'exchange_session', idToken: tamperIdToken(ID_TOKEN) }).ok).toBe(false);
    // The known-kid path spent no UrlFetch at all.
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('issues a share link only to a live session and exchanges it for a normal session', () => {
    expect(post({ action: 'issueShareLink' }))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(post({ token: TOKEN, action: 'issueShareLink' }))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(props.SHARE_TOKEN_HASH).toBeUndefined();

    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    const issued = post({ sessionToken: session.sessionToken, action: 'issueShareLink' });
    expect(issued.ok).toBe(true);
    expect(typeof issued.shareToken).toBe('string');
    expect(issued.expiresAt).toBe('2026-12-25T00:00:00.000Z');
    // only the hash and expiry are stored, never the raw token
    expect(props.SHARE_TOKEN_HASH).toBe(Code.sha256Hex(issued.shareToken));
    expect(props.SHARE_TOKEN_HASH).not.toContain(issued.shareToken);
    expect(props.SHARE_TOKEN_EXPIRES).toBe(issued.expiresAt);

    const res = post({ action: 'shareLogin', shareToken: issued.shareToken });
    expect(res.ok).toBe(true);
    expect(typeof res.sessionToken).toBe('string');
    expect(res.expiresAt).toBe('2026-12-25T00:00:00.000Z');
    expect(get({ sessionToken: res.sessionToken, action: 'list' }).ok).toBe(true);
    const rows = sheets.sessions.rows;
    expect(rows.length).toBe(3); // header + Google session + share session
    expect(rows[2][0]).toBe(Code.sha256Hex(res.sessionToken));
  });

  it('rejects shareLogin for a wrong token and before any link is issued', () => {
    expect(post({ action: 'shareLogin', shareToken: 'dummy-share-token' }))
      .toEqual({ ok: false, error: 'unauthorized' });
    // a manually set SHARE_TOKEN property no longer opens anything
    props.SHARE_TOKEN = 'dummy-share-token';
    expect(post({ action: 'shareLogin', shareToken: 'dummy-share-token' }))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(sheets.sessions).toBeUndefined();

    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    post({ sessionToken: session.sessionToken, action: 'issueShareLink' });
    const sessionRows = sheets.sessions.rows.length;
    expect(post({ action: 'shareLogin', shareToken: 'wrong-share-token' }))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(sheets.sessions.rows.length).toBe(sessionRows);
  });

  it('invalidates the previous share link on reissue and rejects it after expiry', () => {
    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    const first = post({ sessionToken: session.sessionToken, action: 'issueShareLink' });
    const second = post({ sessionToken: session.sessionToken, action: 'issueShareLink' });
    expect(second.shareToken).not.toBe(first.shareToken);
    expect(post({ action: 'shareLogin', shareToken: first.shareToken }))
      .toEqual({ ok: false, error: 'unauthorized' });
    expect(post({ action: 'shareLogin', shareToken: second.shareToken }).ok).toBe(true);

    vi.setSystemTime(new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
    expect(post({ action: 'shareLogin', shareToken: second.shareToken }))
      .toEqual({ ok: false, error: 'unauthorized' });
  });

  it('rejects an unknown or expired session', () => {
    expect(post({ sessionToken: 'no-such-session', action: 'ask', prompt: 'hi' }).ok).toBe(false);
    const res = post({ action: 'exchange_session', idToken: ID_TOKEN });
    vi.setSystemTime(new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
    expect(post({ sessionToken: res.sessionToken, action: 'ask', prompt: 'hi' }).ok).toBe(false);
  });

  describe('server-only auth diagnostics', () => {
    const unauthorized = { ok: false, error: 'unauthorized' };

    function expectOnlyReason(reason) {
      expect(global.Logger.log.mock.calls).toEqual([[`auth_failure ${reason}`]]);
      global.Logger.log.mockClear();
    }

    it('classifies missing Google credentials, rejected tokens, and JWKS unavailability', () => {
      expect(post({ action: 'exchange_session' })).toEqual(unauthorized);
      expectOnlyReason('google_credential_missing');
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();

      const nowSeconds = Math.floor(Date.now() / 1000);
      const rejected = [
        'bad',
        tamperIdToken(ID_TOKEN),
        mintIdToken({ aud: 'another-client' }),
        mintIdToken({ aud: 'dummy-client', exp: nowSeconds - 3600 }),
        mintIdToken({ aud: 'dummy-client', iss: 'https://example.com' }),
      ];
      for (const idToken of rejected) {
        expect(post({ action: 'exchange_session', idToken })).toEqual(unauthorized);
        expectOnlyReason('google_verification_rejected');
      }
      // Known-kid rejections spend no UrlFetch.
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();

      // An unknown kid (key rotation) fetches the JWKS once; a
      // non-200 answer fails closed as service-unavailable.
      global.UrlFetchApp.fetch.mockReturnValue({
        getResponseCode: () => 503, getContentText: () => 'dummy private response',
      });
      const rotated = mintIdToken({ aud: 'dummy-client' }, { kid: 'unknown-kid' });
      expect(post({ action: 'exchange_session', idToken: rotated })).toEqual(unauthorized);
      expectOnlyReason('google_service_unavailable');
      expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
      expect(global.UrlFetchApp.fetch.mock.calls[0][0])
        .toBe('https://www.googleapis.com/oauth2/v3/certs');
    });

    it('logs fixed codes for disallowed identities', () => {
      const other = mintIdToken({ aud: 'dummy-client', email: 'different@example.com' });
      expect(post({ action: 'exchange_session', idToken: other })).toEqual(unauthorized);
      expectOnlyReason('google_identity_rejected');
      const unverified = mintIdToken({ aud: 'dummy-client', email_verified: false });
      expect(post({ action: 'exchange_session', idToken: unverified })).toEqual(unauthorized);
      expectOnlyReason('google_identity_rejected');
      expect(sheets.sessions).toBeUndefined();
      expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    });

    it('distinguishes share expiry from an unmatched link or an invalid expiry', () => {
      const authenticate = (shareToken) => post({ action: 'shareLogin', shareToken });
      expect(authenticate()).toEqual(unauthorized);
      expectOnlyReason('share_credential_missing');
      expect(authenticate('dummy-share-token')).toEqual(unauthorized);
      expectOnlyReason('share_unverified');

      props.SHARE_TOKEN_HASH = Code.sha256Hex('dummy-share-token');
      props.SHARE_TOKEN_EXPIRES = 'invalid date';
      expect(authenticate('dummy-share-token')).toEqual(unauthorized);
      expectOnlyReason('share_unverified');

      props.SHARE_TOKEN_EXPIRES = new Date(Date.now()).toISOString();
      expect(authenticate('another-dummy-share-token')).toEqual(unauthorized);
      expectOnlyReason('share_unverified');
      expect(authenticate('dummy-share-token')).toEqual(unauthorized);
      expectOnlyReason('share_expired');
      expect(sheets.sessions).toBeUndefined();

      props.SHARE_TOKEN_EXPIRES = new Date(Date.now() + 1).toISOString();
      expect(authenticate('dummy-share-token').ok).toBe(true);
      expect(global.Logger.log).not.toHaveBeenCalled();
    });

    it('distinguishes expired sessions without disturbing valid sessions or API token fallback', () => {
      expect(get({ action: 'list' })).toEqual(unauthorized);
      expectOnlyReason('session_credential_missing');
      expect(get({ action: 'list', sessionToken: 'dummy-unknown-session' })).toEqual(unauthorized);
      expectOnlyReason('session_unverified');

      const { sessionToken, expiresAt } = post({ action: 'exchange_session', idToken: ID_TOKEN });
      const liveRow = sheets.sessions.rows[1];
      expect(get({ action: 'list', sessionToken }).ok).toBe(true);
      expect(global.Logger.log).not.toHaveBeenCalled();

      vi.setSystemTime(new Date(expiresAt));
      expect(get({ action: 'list', sessionToken })).toEqual(unauthorized);
      expectOnlyReason('session_expired');
      expect(get({ action: 'list', sessionToken, token: TOKEN }).ok).toBe(true);
      expect(global.Logger.log).not.toHaveBeenCalled();

      sheets.sessions.rows.push([liveRow[0], liveRow[1], new Date(Date.now() + 1)]);
      expect(get({ action: 'list', sessionToken }).ok).toBe(true);
      expect(global.Logger.log).not.toHaveBeenCalled();

      sheets.sessions.rows[1][2] = 'bad expiry';
      sheets.sessions.rows[2][2] = new Date(NaN);
      expect(post({ action: 'groqKey', sessionToken })).toEqual(unauthorized);
      expectOnlyReason('session_unverified');
    });

    it('keeps existing error responses and logs only codes on service exceptions', () => {
      const err = new Error('fixture backend error with dummy private detail');
      const failure = { ok: false, error: err.message };
      global.UrlFetchApp.fetch.mockImplementationOnce(() => { throw err; });
      const rotated = mintIdToken({ aud: 'dummy-client' }, { kid: 'unknown-kid' });
      expect(post({ action: 'exchange_session', idToken: rotated })).toEqual(failure);
      expectOnlyReason('google_verification_error');

      const getScriptProperties = global.PropertiesService.getScriptProperties;
      global.PropertiesService.getScriptProperties = () => ({ getProperty: () => { throw err; } });
      expect(post({ action: 'shareLogin', shareToken: 'dummy-share-token' })).toEqual(failure);
      expectOnlyReason('share_check_error');
      global.PropertiesService.getScriptProperties = getScriptProperties;

      vi.spyOn(global.SpreadsheetApp, 'openById').mockImplementation(() => { throw err; });
      expect(post({ action: 'groqKey', sessionToken: 'dummy-session-token' })).toEqual(failure);
      expectOnlyReason('session_check_error');
      expect(post({ action: 'exchange_session', idToken: ID_TOKEN })).toEqual(failure);
      expectOnlyReason('session_issue_error');
    });

    it('does not mask an auth denial or a service exception when logging fails', () => {
      global.Logger.log.mockImplementation(() => { throw new Error('fixture logger failure'); });
      expect(post({ action: 'exchange_session' })).toEqual(unauthorized);
      expect(post({ action: 'shareLogin' })).toEqual(unauthorized);
      expect(get({ action: 'list' })).toEqual(unauthorized);

      const err = new Error('fixture fetch failure');
      global.UrlFetchApp.fetch.mockImplementationOnce(() => { throw err; });
      const rotated = mintIdToken({ aud: 'dummy-client' }, { kid: 'unknown-kid' });
      expect(post({ action: 'exchange_session', idToken: rotated }))
        .toEqual({ ok: false, error: err.message });
      expect(post({ action: 'exchange_session', idToken: ID_TOKEN }).ok).toBe(true);
    });
  });

  it('hands the Groq API key to a live session, and only to one', () => {
    props.GROQ_API_KEY = 'dummy-groq-key';
    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    const res = post({ sessionToken: session.sessionToken, action: 'groqKey' });
    expect(res).toEqual({ ok: true, apiKey: 'dummy-groq-key' });
  });

  it('never hands the Groq API key out without a live session', () => {
    props.GROQ_API_KEY = 'dummy-groq-key';
    // no credential at all
    const bare = post({ action: 'groqKey' });
    expect(bare.ok).toBe(false);
    expect(JSON.stringify(bare)).not.toContain('dummy-groq-key');
    // an unknown session token
    expect(post({ sessionToken: 'no-such-session', action: 'groqKey' }).ok).toBe(false);
    // the shared API token alone is not enough for the key
    const byToken = post({ token: TOKEN, action: 'groqKey' });
    expect(byToken.ok).toBe(false);
    expect(JSON.stringify(byToken)).not.toContain('dummy-groq-key');
  });

  it('fails the groqKey handout while GROQ_API_KEY is unset', () => {
    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    const res = post({ sessionToken: session.sessionToken, action: 'groqKey' });
    expect(res.ok).toBe(false);
    expect(res).not.toHaveProperty('apiKey');
  });
});

describe('reply RSS feed', () => {
  it('escapes XML special characters', () => {
    expect(Code.xmlEscape('a & b <c> "d" \'e\'')).toBe('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;');
  });

  it('formats pubDate in RFC 822 with English names', () => {
    expect(Code.rfc822(new Date('2026-11-25T05:31:19Z'))).toBe('Wed, 25 Nov 2026 05:31:19 GMT');
    expect(Code.rfc822(new Date('2027-01-03T00:00:05Z'))).toBe('Sun, 03 Jan 2027 00:00:05 GMT');
  });

  it('refuses the feed while RSS_TOKEN is unset, and for the API token', () => {
    const unset = JSON.parse(Code.doGet({ parameter: { action: 'rss', token: 'anything' } }).text);
    expect(unset.ok).toBe(false);
    props.RSS_TOKEN = 'rss-dummy';
    const apiToken = JSON.parse(Code.doGet({ parameter: { action: 'rss', token: TOKEN } }).text);
    expect(apiToken.ok).toBe(false);
    expect(Code.isRssAuthorized('rss-dummy')).toBe(true);
    expect(Code.isRssAuthorized('nope')).toBe(false);
  });

  it('serves one item per reply, newest first, with the request as title', () => {
    props.RSS_TOKEN = 'rss-dummy';
    const asked = post({ token: TOKEN, action: 'ask', prompt: 'テストの依頼です' });
    expect(asked.ok).toBe(true);
    const messages = sheets['messages'];
    messages.appendRow([asked.id, 1, 'in', '最初の返信 <テスト> & 確認', '2026-11-25T01:00:00.000Z', 'msg-1']);
    messages.appendRow([asked.id, 1, 'in', '二件目の返信', '2026-11-25T02:00:00.000Z', 'msg-2']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    expect(out.text).toContain('<rss version="2.0">');
    expect(out.text).toContain('<title>返信: テストの依頼です</title>');
    expect(out.text).toContain('最初の返信 &lt;テスト&gt; &amp; 確認');
    expect(out.text).toContain('<pubDate>Wed, 25 Nov 2026 01:00:00 GMT</pubDate>');
    expect(out.text.indexOf('二件目の返信')).toBeLessThan(out.text.indexOf('最初の返信'));
    // the outgoing prompt itself is not an item
    expect(out.text.match(/<item>/g)).toHaveLength(2);
  });

  it('links each item to its own thread URL', () => {
    props.RSS_TOKEN = 'rss-dummy';
    const first = post({ token: TOKEN, action: 'ask', prompt: '一つ目の依頼です' });
    const second = post({ token: TOKEN, action: 'ask', prompt: '二つ目の依頼です' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const messages = sheets['messages'];
    messages.appendRow([first.id, 1, 'in', '一つ目への返信', '2026-11-25T01:00:00.000Z', 'msg-a']);
    messages.appendRow([second.id, 1, 'in', '二つ目への返信', '2026-11-25T02:00:00.000Z', 'msg-b']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    expect(out.text).toContain('<link>https://freddiefujiwara.com/ai/' + first.id + '</link>');
    expect(out.text).toContain('<link>https://freddiefujiwara.com/ai/' + second.id + '</link>');
    // no item link falls back to the bare front URL (the channel link
    // is the only bare one)
    expect(out.text.match(/<link>https:\/\/freddiefujiwara\.com\/ai\/<\/link>/g)).toHaveLength(1);
  });

  it('uses the rename title for the item title when one is set', () => {
    props.RSS_TOKEN = 'rss-dummy';
    const asked = post({ token: TOKEN, action: 'ask', prompt: '元の依頼文です' });
    expect(asked.ok).toBe(true);
    const renamed = post({ token: TOKEN, action: 'rename', id: asked.id, title: '付けた名前' });
    expect(renamed.ok).toBe(true);
    sheets['messages'].appendRow([asked.id, 1, 'in', '返信本文です', '2026-11-25T01:00:00.000Z', 'msg-1']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    expect(out.text).toContain('<title>返信: 付けた名前</title>');
    expect(out.text).not.toContain('<title>返信: 元の依頼文です</title>');
    expect(out.text).toContain('<link>https://freddiefujiwara.com/ai/' + asked.id + '</link>');
  });

  it('excludes replies whose conversation no longer exists on screen', () => {
    props.RSS_TOKEN = 'rss-dummy';
    // create the sheets, then add replies whose request rows are gone:
    // the front end cannot show these conversations, so the feed has
    // no on-screen title to name them with and leaves them out
    expect(post({ token: TOKEN, action: 'ask', prompt: '作成用' }).ok).toBe(true);
    sheets['messages'].appendRow(['orphan-id', 1, 'in', '孤立した返信の一行目\n二行目', '2026-11-25T01:00:00.000Z', 'msg-1']);
    sheets['messages'].appendRow(['empty-id', 1, 'in', '', '2026-11-25T02:00:00.000Z', 'msg-2']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    expect(out.text).not.toContain('孤立した返信の一行目');
    expect(out.text).not.toContain('Claudeからの返信');
    expect(out.text.match(/<item>/g)).toBeNull();
  });

  it('uses the created date as the title when the conversation has neither name nor outgoing line', () => {
    props.RSS_TOKEN = 'rss-dummy';
    expect(post({ token: TOKEN, action: 'ask', prompt: '作成用' }).ok).toBe(true);
    sheets['requests'].appendRow(['date-id', '2026-11-20T15:05:00.000Z', 'replied', 1, '2026-11-20T15:05:00.000Z', '', 'muse', 'ai', 'chat', '']);
    sheets['messages'].appendRow(['date-id', 1, 'in', '日時タイトルの返信', '2026-11-25T01:00:00.000Z', 'msg-d1']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    // the screen's last displayTitle fallback is the created date as
    // "yyyy/M/d H:mm" in local time; 2026-11-20T15:05:00Z is
    // 2026/11/21 0:05 in JST
    expect(out.text).toContain('<title>返信: 2026/11/21 0:05</title>');
    expect(out.text).toContain('<link>https://freddiefujiwara.com/ai/date-id</link>');
  });

  it('cuts the name in the item title to 50 characters', () => {
    props.RSS_TOKEN = 'rss-dummy';
    const longLine = 'あ'.repeat(60);
    const asked = post({ token: TOKEN, action: 'ask', prompt: longLine + '\n二行目' });
    expect(asked.ok).toBe(true);
    sheets['messages'].appendRow([asked.id, 1, 'in', '返信本文です', '2026-11-25T01:00:00.000Z', 'msg-1']);

    const out = Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } });
    expect(out.text).toContain('<title>返信: ' + 'あ'.repeat(50) + '</title>');
    expect(out.text).not.toContain('あ'.repeat(51));
  });
});

describe('search', () => {
  it('finds conversations by message text, case-insensitively, with a snippet', () => {
    const a = post({ token: TOKEN, action: 'ask', prompt: 'Dummy alpha banana question' });
    const b = post({ token: TOKEN, action: 'ask', prompt: 'Dummy unrelated question' });
    sheets['messages'].appendRow([b.id, 1, 'in', 'The reply mentions BANANA bread here', '2026-11-25T01:00:00.000Z', 'msg-s1']);
    const res = get({ token: TOKEN, action: 'search', q: 'banana' });
    expect(res.ok).toBe(true);
    expect(res.requests.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    const hit = res.requests.find((r) => r.id === b.id);
    expect(hit.matches).toBe(1);
    expect(hit.snippet).toContain('BANANA');
    expect(hit.preview).toBe('Dummy unrelated question');
  });
  it('returns nothing for a miss, and rejects an empty or over-long query', () => {
    post({ token: TOKEN, action: 'ask', prompt: 'Dummy question' });
    expect(get({ token: TOKEN, action: 'search', q: 'zzzz-no-match' }).requests).toEqual([]);
    expect(get({ token: TOKEN, action: 'search', q: '  ' }).ok).toBe(false);
    expect(get({ token: TOKEN, action: 'search', q: 'x'.repeat(101) }).ok).toBe(false);
  });
  it('requires the token', () => {
    expect(get({ action: 'search', q: 'dummy' }).ok).toBe(false);
  });
});

describe('rss: Instinct replies only while unread', () => {
  const rss = () => Code.doGet({ parameter: { action: 'rss', token: 'rss-dummy' } }).text;
  const addInstinct = (id, readAt) => {
    get({ token: TOKEN, action: 'list' });
    sheets['requests'].appendRow([id, '2026-11-25T00:00:00.000Z', 'replied', 1, '2026-11-25T00:00:00.000Z', '', 'instinct', 'ai', 'chat', readAt]);
    sheets['messages'].appendRow([id, 1, 'out', 'Dummy instinct prompt', '2026-11-25T00:00:00.000Z', '']);
  };

  it('lists an Instinct reply newer than read_at and hides it after mark_read', () => {
    props.RSS_TOKEN = 'rss-dummy';
    addInstinct('inst-1', '2026-11-25T00:30:00.000Z');
    sheets['messages'].appendRow(['inst-1', 1, 'in', 'Dummy unread instinct reply', '2026-11-25T01:00:00.000Z', 'msg-i1']);
    expect(rss()).toContain('Dummy unread instinct reply');
    vi.setSystemTime(new Date('2026-11-25T05:00:00Z'));
    const res = post({ token: TOKEN, action: 'mark_read', id: 'inst-1' });
    expect(res.ok).toBe(true);
    expect(rss()).not.toContain('Dummy unread instinct reply');
  });

  it('hides a reply older than read_at, and shows a newer one again', () => {
    props.RSS_TOKEN = 'rss-dummy';
    addInstinct('inst-2', '2026-11-25T02:00:00.000Z');
    sheets['messages'].appendRow(['inst-2', 1, 'in', 'Dummy already read', '2026-11-25T01:00:00.000Z', 'msg-i2']);
    expect(rss()).not.toContain('Dummy already read');
    sheets['messages'].appendRow(['inst-2', 2, 'in', 'Dummy new after read', '2026-11-25T03:00:00.000Z', 'msg-i3']);
    expect(rss()).toContain('Dummy new after read');
  });

  it('without read_at, lists only replies from the last 24 hours', () => {
    props.RSS_TOKEN = 'rss-dummy';
    addInstinct('inst-3', '');
    sheets['messages'].appendRow(['inst-3', 1, 'in', 'Dummy old legacy reply', '2026-11-20T01:00:00.000Z', 'msg-i4']);
    sheets['messages'].appendRow(['inst-3', 2, 'in', 'Dummy fresh legacy reply', new Date().toISOString(), 'msg-i5']);
    const text = rss();
    expect(text).not.toContain('Dummy old legacy reply');
    expect(text).toContain('Dummy fresh legacy reply');
  });

  it('keeps Muse replies listed as before and rejects an unknown id', () => {
    props.RSS_TOKEN = 'rss-dummy';
    const asked = post({ token: TOKEN, action: 'ask', prompt: 'Dummy muse prompt' });
    sheets['messages'].appendRow([asked.id, 1, 'in', 'Dummy muse reply', '2026-11-25T01:00:00.000Z', 'msg-m1']);
    post({ token: TOKEN, action: 'mark_read', id: asked.id });
    expect(rss()).toContain('Dummy muse reply');
    expect(post({ token: TOKEN, action: 'mark_read', id: 'missing' }).ok).toBe(false);
  });
});

describe('session validation cache', () => {
  const { createHash } = require('node:crypto');
  const PAYLOAD = { email: 'owner@example.com', email_verified: 'true', aud: 'dummy-client' };
  let ID_TOKEN;

  beforeEach(() => {
    props.ALLOWED_EMAIL = 'owner@example.com';
    props.GOOGLE_CLIENT_ID = 'dummy-client';
    props.GOOGLE_JWKS_JSON = TEST_JWKS_JSON;
    ID_TOKEN = mintIdToken({ aud: 'dummy-client', email_verified: 'true' });
    global.Utilities.computeDigest = (_algo, text) =>
      [...createHash('sha256').update(String(text)).digest()].map((b) => (b > 127 ? b - 256 : b));
    global.Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
    global.Utilities.Charset = { UTF_8: 'UTF_8' };
    // Local JWT verification must not fetch for a known kid: any
    // non-bridge fetch (the old tokeninfo call) fails the test.
    global.UrlFetchApp = {
      fetch: vi.fn((url, options) => {
        if (url === BRIDGE_URL) return bridgeFetch(url, options);
        throw new Error('unexpected UrlFetch: ' + url);
      }),
    };
  });

  function statefulCache() {
    const store = {};
    global.CacheService = {
      getScriptCache: () => ({
        get: (k) => (k in store ? store[k] : null),
        put: (k, v) => { store[k] = String(v); },
      }),
    };
    return store;
  }

  it('reuses a positive validation for a short time instead of re-scanning the sheet', () => {
    statefulCache();
    const session = post({ action: 'exchange_session', idToken: ID_TOKEN });
    expect(session.ok).toBe(true);

    const sessionSheet = sheets.sessions;
    const spy = vi.spyOn(sessionSheet, 'getDataRange');
    expect(post({ sessionToken: session.sessionToken, action: 'ask', prompt: 'one' }).ok).toBe(true);
    const scanned = spy.mock.calls.length;
    expect(scanned).toBeGreaterThan(0);
    spy.mockClear();
    // 直後の呼び出しはキャッシュが効き、sessions シートを読まない。
    expect(post({ sessionToken: session.sessionToken, action: 'ask', prompt: 'two' }).ok).toBe(true);
    expect(get({ sessionToken: session.sessionToken, action: 'list' }).ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('never caches a negative result', () => {
    statefulCache();
    // 存在しないセッションは毎回シートで確かめて落とす。
    expect(post({ sessionToken: 'no-such-session', action: 'ask', prompt: 'hi' }).ok).toBe(false);
    expect(post({ sessionToken: 'no-such-session', action: 'ask', prompt: 'hi' }).ok).toBe(false);
    const res = post({ action: 'exchange_session', idToken: ID_TOKEN });
    // 期限切れもキャッシュされず、時間を戻しても通らないまま。
    vi.setSystemTime(new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
    expect(post({ sessionToken: res.sessionToken, action: 'ask', prompt: 'hi' }).ok).toBe(false);
  });
});
