import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import * as Code from '../src/Code.js';
import { TEST_JWKS_JSON, mintIdToken } from './jwtTestHelper.js';
const { meteredFetch_, meteredFetchAll_, urlFetchPacificDate_, urlFetchStats_, flushUrlFetchCount_, flushUrlFetchCountOnExit_, URLFETCH_FLUSH_MIN_PENDING_ } = Code;
// UrlFetch consumption meter: daily counts in Script Properties
// under urlfetch_count_YYYY-MM-DD (Pacific Time), read back with
// action=urlfetch_stats. Fixtures are dummy data only.

let props;

function installGlobals() {
  delete global.LockService;
  props = {};
  global.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = String(v); },
      deleteProperty: (k) => { delete props[k]; },
      getProperties: () => ({ ...props }),
    }),
  };
  global.UrlFetchApp = {
    fetch: vi.fn(() => ({ getResponseCode: () => 200, getContentText: () => '{}' })),
    fetchAll: vi.fn((requests) => requests.map(() => ({ getResponseCode: () => 200 }))),
  };
  global.Utilities = {
    // Simulates Apps Script's Utilities.formatDate for the one
    // pattern the meter uses.
    formatDate: (date, timeZone, pattern) => {
      if (pattern !== 'yyyy-MM-dd') throw new Error('unexpected pattern ' + pattern);
      return new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(date);
    },
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    Charset: { UTF_8: 'UTF_8' },
    computeDigest: (algorithm, text) =>
      Array.from(createHash('sha256').update(String(text)).digest())
        .map((b) => (b > 127 ? b - 256 : b)),
  };
  global.ContentService = {
    createTextOutput: (text) => {
      const out = {
        text: text || '',
        setMimeType: () => out,
        setContent: (t) => { out.text = t; return out; },
      };
      return out;
    },
    MimeType: { JSON: 'application/json' },
  };
}

const shiftDate = (dateStr, days) => {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('UrlFetch consumption meter', () => {
  beforeEach(() => { flushUrlFetchCount_(); installGlobals(); });

  // First on purpose: the old-key cleanup runs once per execution
  // (module state), so it must be exercised before other counts.
  it('counts a fetch under today\'s Pacific key and prunes keys older than 14 days', () => {
    const today = urlFetchPacificDate_();
    props['urlfetch_count_' + shiftDate(today, -20)] = '100';
    props['urlfetch_count_' + shiftDate(today, -13)] = '50';
    props['UNRELATED'] = 'keep-me';

    meteredFetch_('https://example.com/', { muteHttpExceptions: true });

    // Batched in memory: nothing is written until a flush.
    expect(props['urlfetch_count_' + today]).toBeUndefined();
    flushUrlFetchCount_();
    expect(props['urlfetch_count_' + today]).toBe('1');
    expect(props['urlfetch_count_' + shiftDate(today, -20)]).toBeUndefined();
    expect(props['urlfetch_count_' + shiftDate(today, -13)]).toBe('50');
    expect(props['UNRELATED']).toBe('keep-me');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith(
      'https://example.com/', { muteHttpExceptions: true });
  });

  it('accumulates fetch and fetchAll (by request count) onto the existing count', () => {
    const today = urlFetchPacificDate_();
    props['urlfetch_count_' + today] = '5';

    meteredFetch_('https://example.com/a');
    const responses = meteredFetchAll_([
      { url: 'https://example.com/1' },
      { url: 'https://example.com/2' },
      { url: 'https://example.com/3' },
    ]);

    expect(responses).toHaveLength(3);
    expect(props['urlfetch_count_' + today]).toBe('5');
    flushUrlFetchCount_();
    expect(props['urlfetch_count_' + today]).toBe('9');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledWith('https://example.com/a');
  });

  it('does not create a count for an empty fetchAll', () => {
    meteredFetchAll_([]);
    flushUrlFetchCount_();
    expect(Object.keys(props).filter((k) => k.startsWith('urlfetch_count_'))).toEqual([]);
  });

  it('batches counts in memory and flushes at 50 pending', () => {
    const today = urlFetchPacificDate_();
    for (let i = 0; i < 49; i += 1) meteredFetch_('https://example.com/');
    // Nothing has been written to Script Properties yet.
    expect(props['urlfetch_count_' + today]).toBeUndefined();
    meteredFetch_('https://example.com/');
    expect(props['urlfetch_count_' + today]).toBe('50');
  });

  it('flush minimum is 1: interval flush writes even a single pending count', () => {
    // Regression (2026-12-27): with a minimum of 20, ai-gas recorded
    // nothing on a quota-exhaustion day because most executions
    // fetch only a few times.
    expect(URLFETCH_FLUSH_MIN_PENDING_).toBe(1);
    const today = urlFetchPacificDate_();
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      meteredFetch_('https://example.com/a');
      now += 10000;
      meteredFetch_('https://example.com/b');
      // 10 seconds elapsed with 1 pending: it flushes before the
      // second fetch is counted.
      expect(props['urlfetch_count_' + today]).toBe('1');
      // Reading the stats flushes whatever is pending, any count.
      expect(urlFetchStats_().counts[today]).toBe(2);
      expect(props['urlfetch_count_' + today]).toBe('2');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('exit flush writes even a single pending count', () => {
    const today = urlFetchPacificDate_();
    // No pending counts: exit flush writes nothing.
    flushUrlFetchCountOnExit_();
    expect(props['urlfetch_count_' + today]).toBeUndefined();
    // One fetch in the whole execution is still recorded.
    meteredFetch_('https://example.com/');
    expect(props['urlfetch_count_' + today]).toBeUndefined();
    flushUrlFetchCountOnExit_();
    expect(props['urlfetch_count_' + today]).toBe('1');
    for (let i = 0; i < 19; i += 1) meteredFetch_('https://example.com/');
    flushUrlFetchCountOnExit_();
    expect(props['urlfetch_count_' + today]).toBe('20');
  });

  it('flushes under the script lock and drops counts when the lock is busy', () => {
    const today = urlFetchPacificDate_();
    const releaseLock = vi.fn();
    const tryLock = vi.fn(() => true);
    global.LockService = {
      getScriptLock: () => ({ tryLock, releaseLock, hasLock: () => false }),
    };
    meteredFetch_('https://example.com/');
    flushUrlFetchCount_();
    expect(tryLock).toHaveBeenCalledWith(500);
    expect(releaseLock).toHaveBeenCalledTimes(1);
    expect(props['urlfetch_count_' + today]).toBe('1');
    // Lock busy: the pending count is dropped, not written
    // unlocked (which could overwrite a concurrent addition)
    // and not kept for a later retry.
    tryLock.mockReturnValue(false);
    releaseLock.mockClear();
    meteredFetch_('https://example.com/');
    flushUrlFetchCount_();
    expect(props['urlfetch_count_' + today]).toBe('1');
    expect(releaseLock).not.toHaveBeenCalled();
    delete global.LockService;
    flushUrlFetchCount_();
    expect(urlFetchStats_().counts[today]).toBe(1);
  });

  it('does not release a script lock the caller already holds', () => {
    const today = urlFetchPacificDate_();
    const releaseLock = vi.fn();
    const tryLock = vi.fn(() => true);
    global.LockService = {
      getScriptLock: () => ({ tryLock, releaseLock, hasLock: () => true }),
    };
    meteredFetch_('https://example.com/');
    flushUrlFetchCount_();
    // Already exclusive via the caller's lock: write, but neither
    // re-take nor release the caller's lock.
    expect(props['urlfetch_count_' + today]).toBe('1');
    expect(tryLock).not.toHaveBeenCalled();
    expect(releaseLock).not.toHaveBeenCalled();
    delete global.LockService;
  });

  it('uses the Pacific Time date (quota reset), in winter and summer', () => {
    // 2026-01-15T07:30Z is 2026-01-14 23:30 PST (UTC-8).
    expect(urlFetchPacificDate_(new Date('2026-01-15T07:30:00Z'))).toBe('2026-01-14');
    // 2026-07-15T06:30Z is 2026-07-14 23:30 PDT (UTC-7).
    expect(urlFetchPacificDate_(new Date('2026-07-15T06:30:00Z'))).toBe('2026-07-14');
  });

  it('falls back to Intl when Utilities.formatDate is unavailable', () => {
    global.Utilities.formatDate = () => { throw new Error('no Utilities'); };
    expect(urlFetchPacificDate_(new Date('2026-01-15T07:30:00Z'))).toBe('2026-01-14');
  });

  it('never breaks the caller when metering fails', () => {
    global.PropertiesService = {
      getScriptProperties: () => { throw new Error('properties down'); },
    };
    const res = meteredFetch_('https://example.com/');
    expect(res.getResponseCode()).toBe(200);
    expect(urlFetchStats_()).toEqual({ ok: true, counts: {} });
  });

  it('reports only urlfetch_count keys, as numbers', () => {
    props['urlfetch_count_2026-01-02'] = 'junk';
    props['urlfetch_count_2026-01-01'] = '7';
    props['urlfetch_count_not-a-date'] = '3';
    props['OTHER'] = '9';
    expect(urlFetchStats_()).toEqual({
      ok: true,
      counts: { '2026-01-01': 7, '2026-01-02': 0 },
    });
  });

  it('serves urlfetch_stats to the owner session / ID token only, not the API token', () => {
    props.API_TOKEN = 'dummy-api-token';
    props['urlfetch_count_2026-01-01'] = '7';
    // The shared API token must not read the counts.
    const apiGot = Code.doGet({ parameter: { action: 'urlfetch_stats', token: 'dummy-api-token' } });
    expect(JSON.parse(apiGot.text).ok).toBe(false);
    const apiPosted = Code.doPost({
      parameter: {},
      postData: { contents: JSON.stringify({ action: 'urlfetch_stats', token: 'dummy-api-token' }) },
    });
    expect(JSON.parse(apiPosted.text).ok).toBe(false);
    const denied = Code.doGet({ parameter: { action: 'urlfetch_stats' } });
    expect(JSON.parse(denied.text).ok).toBe(false);
    // A live owner web session reads them, via doGet and doPost.
    props.SPREADSHEET_ID = 'dummy-sheet';
    const hash = createHash('sha256').update('dummy-session').digest('hex');
    const rows = [
      ['token_hash', 'issued_at', 'expires_at'],
      [hash, new Date().toISOString(),
        new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()],
    ];
    const sheet = {
      getDataRange: () => ({ getValues: () => rows }),
      appendRow: (row) => rows.push(row),
    };
    global.SpreadsheetApp = {
      openById: () => ({ getSheetByName: () => sheet, insertSheet: () => sheet }),
    };
    const got = Code.doGet({
      parameter: { action: 'urlfetch_stats', sessionToken: 'dummy-session' },
    });
    expect(JSON.parse(got.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const posted = Code.doPost({
      parameter: {},
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', sessionToken: 'dummy-session' }),
      },
    });
    expect(JSON.parse(posted.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const wrongSession = Code.doGet({
      parameter: { action: 'urlfetch_stats', sessionToken: 'wrong-session' },
    });
    expect(JSON.parse(wrongSession.text).ok).toBe(false);
    // A verifiable owner Google ID token reads them too. The
    // token is verified locally (known kid in GOOGLE_JWKS_JSON),
    // so the check itself spends no UrlFetch and adds no count.
    props.ALLOWED_EMAIL = 'owner@example.com';
    props.GOOGLE_CLIENT_ID = 'dummy-client';
    props.GOOGLE_JWKS_JSON = TEST_JWKS_JSON;
    global.UrlFetchApp.fetch = vi.fn(() => { throw new Error('unexpected UrlFetch'); });
    const byId = Code.doPost({
      parameter: {},
      postData: {
        contents: JSON.stringify({
          action: 'urlfetch_stats',
          idToken: mintIdToken({ aud: 'dummy-client' }),
        }),
      },
    });
    const byIdParsed = JSON.parse(byId.text);
    expect(byIdParsed.ok).toBe(true);
    expect(byIdParsed.counts).toEqual({ '2026-01-01': 7 });
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    // A non-owner ID token does not.
    const otherId = Code.doPost({
      parameter: {},
      postData: {
        contents: JSON.stringify({
          action: 'urlfetch_stats',
          idToken: mintIdToken({ aud: 'dummy-client', email: 'other@example.com' }),
        }),
      },
    });
    expect(JSON.parse(otherId.text).ok).toBe(false);
  });

  it('serves urlfetch_stats behind the dedicated URLFETCH_STATS_TOKEN only', () => {
    props['urlfetch_count_2026-01-01'] = '7';
    props.URLFETCH_STATS_TOKEN = 'dummy-stats-token';
    const got = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'dummy-stats-token' },
    });
    expect(JSON.parse(got.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const posted = Code.doPost({
      parameter: {},
      postData: {
        contents: JSON.stringify({ action: 'urlfetch_stats', token: 'dummy-stats-token' }),
      },
    });
    expect(JSON.parse(posted.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const wrong = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'wrong-stats-token' },
    });
    expect(JSON.parse(wrong.text).ok).toBe(false);
    // The stats token opens nothing else.
    const other = Code.doGet({
      parameter: { action: 'list', token: 'dummy-stats-token' },
    });
    expect(JSON.parse(other.text).ok).toBe(false);
    // While the property is unset the token path fails closed.
    delete props.URLFETCH_STATS_TOKEN;
    const unset = Code.doGet({
      parameter: { action: 'urlfetch_stats', token: 'dummy-stats-token' },
    });
    expect(JSON.parse(unset.text).ok).toBe(false);
  });

});

describe('UrlFetch consumption warning (50/70/85%)', () => {
  beforeEach(() => { flushUrlFetchCount_(); installGlobals(); });
  const ev = (entries, extra = {}) => Code.evaluateUrlFetchWarning_(
    { date: '2026-01-02', entries, ...extra });

  it('crosses thresholds exactly at 10,000 / 14,000 / 17,000', () => {
    expect(Code.URLFETCH_DAILY_LIMIT_).toBe(20000);
    expect(Code.URLFETCH_WARNING_THRESHOLDS_).toEqual([50, 70, 85]);
    expect(ev([{ name: 'a-gas', count: 9999 }]).thresholdsCrossed).toEqual([]);
    expect(ev([{ name: 'a-gas', count: 10000 }]).thresholdsCrossed).toEqual([50]);
    expect(ev([{ name: 'a-gas', count: 13999 }]).thresholdsCrossed).toEqual([50]);
    expect(ev([{ name: 'a-gas', count: 14000 }]).thresholdsCrossed).toEqual([50, 70]);
    expect(ev([{ name: 'a-gas', count: 16999 }]).thresholdsCrossed).toEqual([50, 70]);
    const top = ev([{ name: 'a-gas', count: 12000 }, { name: 'b-gas', count: 5000 }]);
    expect(top.total).toBe(17000);
    expect(top.percentOfLimit).toBe(85);
    expect(top.thresholdsCrossed).toEqual([50, 70, 85]);
    expect(top.entries.map((e) => e.name)).toEqual(['a-gas', 'b-gas']);
  });

  it('never treats missing or failed entries as zero', () => {
    const result = ev([
      { name: 'a-gas', count: 5060 },
      { name: 'social-gas', count: null, error: 'unauthorized' },
      { name: 'broken-gas', count: 'not-a-number' },
      { name: 'negative-gas', count: -1 },
    ]);
    expect(result.total).toBe(5060);
    expect(result.isLowerBound).toBe(true);
    expect(result.mayUndercount).toBe(true);
    expect(result.missing).toEqual(['broken-gas', 'negative-gas', 'social-gas']);
    // A recorded zero is data, not missing.
    const zero = ev([{ name: 'a-gas', count: 0 }]);
    expect(zero.missing).toEqual([]);
    expect(zero.isLowerBound).toBe(false);
  });

  it('counts a duplicated entry once, at its largest value', () => {
    const result = ev([
      { name: 'a-gas', count: 9000 },
      { name: 'a-gas', count: 10000 },
      { name: 'a-gas', count: null, error: 'timeout' },
    ]);
    expect(result.total).toBe(10000);
    expect(result.duplicates).toEqual(['a-gas']);
    expect(result.missing).toEqual([]);
  });

  it('uses the Pacific date, switching at Pacific midnight', () => {
    // 2026-01-02T07:59Z is 2026-01-01 23:59 PST; 08:00Z is Jan 2 PST.
    expect(Code.evaluateUrlFetchWarning_(
      { now: '2026-01-02T07:59:00Z', entries: [] }).date).toBe('2026-01-01');
    expect(Code.evaluateUrlFetchWarning_(
      { now: '2026-01-02T08:00:00Z', entries: [] }).date).toBe('2026-01-02');
  });

  it('falls back to Pacific today for a nonexistent date instead of losing the warning', () => {
    const result = Code.doUrlFetchWarningEvaluate_({
      date: '2026-12-32', now: '2026-01-02T08:00:00Z',
      entries: [{ name: 'a-gas', count: 10000 }],
    });
    expect(result.date).toBe('2026-01-02');
    expect(result.newWarnings).toEqual([50]);
  });

  it('claims each threshold once per Pacific date', () => {
    const first = Code.doUrlFetchWarningEvaluate_(
      { date: '2026-01-02', entries: [{ name: 'a-gas', count: 15000 }] });
    expect(first.newWarnings).toEqual([50, 70]);
    const repeat = Code.doUrlFetchWarningEvaluate_(
      { date: '2026-01-02', entries: [{ name: 'a-gas', count: 15000 }] });
    expect(repeat.thresholdsCrossed).toEqual([50, 70]);
    expect(repeat.newWarnings).toEqual([]);
    const higher = Code.doUrlFetchWarningEvaluate_(
      { date: '2026-01-02', entries: [{ name: 'a-gas', count: 17000 }] });
    expect(higher.newWarnings).toEqual([85]);
    const nextDay = Code.doUrlFetchWarningEvaluate_(
      { date: '2026-01-03', entries: [{ name: 'a-gas', count: 10000 }] });
    expect(nextDay.newWarnings).toEqual([50]);
    // Pure evaluation honours an explicit already-warned list too.
    expect(ev([{ name: 'a-gas', count: 15000 }], { alreadyWarned: [50] })
      .newWarnings).toEqual([70]);
  });

  it('evaluates over POST behind the stats token, consuming no UrlFetch', () => {
    props.URLFETCH_STATS_TOKEN = 'dummy-stats-token';
    const denied = Code.doPost({
      parameter: {},
      postData: { contents: JSON.stringify({
        action: 'urlfetch_warning_evaluate', token: 'wrong',
        date: '2026-01-02', entries: [{ name: 'a-gas', count: 10000 }],
      }) },
    });
    expect(JSON.parse(denied.text).ok).toBe(false);
    const got = Code.doPost({
      parameter: {},
      postData: { contents: JSON.stringify({
        action: 'urlfetch_warning_evaluate', token: 'dummy-stats-token',
        date: '2026-01-02',
        entries: [
          { name: 'a-gas', count: 10000 },
          { name: 'social-gas', count: null, error: 'unauthorized' },
        ],
      }) },
    });
    const body = JSON.parse(got.text);
    expect(body.ok).toBe(true);
    expect(body.newWarnings).toEqual([50]);
    expect(body.isLowerBound).toBe(true);
    expect(body.missing).toEqual(['social-gas']);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
    expect(global.UrlFetchApp.fetchAll).not.toHaveBeenCalled();
  });
});
