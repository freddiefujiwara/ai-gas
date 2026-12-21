import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import * as Code from '../src/Code.js';
const { meteredFetch_, meteredFetchAll_, urlFetchPacificDate_, urlFetchStats_, flushUrlFetchCount_ } = Code;
// UrlFetch consumption meter: daily counts in Script Properties
// under urlfetch_count_YYYY-MM-DD (Pacific Time), read back with
// action=urlfetch_stats. Fixtures are dummy data only.

let props;

function installGlobals() {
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

  it('flushes on the first fetch at least 10 seconds after the first pending count', () => {
    const today = urlFetchPacificDate_();
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      meteredFetch_('https://example.com/a');
      now += 9999;
      meteredFetch_('https://example.com/b');
      expect(props['urlfetch_count_' + today]).toBeUndefined();
      now += 1;
      meteredFetch_('https://example.com/c');
      // The first two counts flushed; the third is still pending.
      expect(props['urlfetch_count_' + today]).toBe('2');
      // Reading the stats flushes the rest before reporting.
      expect(urlFetchStats_().counts[today]).toBe(3);
      expect(props['urlfetch_count_' + today]).toBe('3');
    } finally {
      nowSpy.mockRestore();
    }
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

  it('serves urlfetch_stats via doGet/doPost to authenticated callers only', () => {
    props.API_TOKEN = 'dummy-api-token';
    props['urlfetch_count_2026-01-01'] = '7';
    const got = Code.doGet({ parameter: { action: 'urlfetch_stats', token: 'dummy-api-token' } });
    expect(JSON.parse(got.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const posted = Code.doPost({
      parameter: {},
      postData: { contents: JSON.stringify({ action: 'urlfetch_stats', token: 'dummy-api-token' }) },
    });
    expect(JSON.parse(posted.text)).toEqual({ ok: true, counts: { '2026-01-01': 7 } });
    const denied = Code.doGet({ parameter: { action: 'urlfetch_stats' } });
    expect(JSON.parse(denied.text).ok).toBe(false);
  });

});
