import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { slackCall, isUrlFetchQuotaError_ } from '../src/Code.js';

// slackCall failure classification (2026-12-27): quota exhaustion,
// Slack rate limiting, HTTP/API errors and transport failures must
// be distinguishable in the logs, without logging secrets, params,
// response bodies or raw exception messages. Dummy data only.

let logs;
const original = {};

function stub(name, value) {
  original[name] = globalThis[name];
  globalThis[name] = value;
}

const response = (code, body) => ({
  getResponseCode: () => code,
  getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

beforeEach(() => {
  logs = [];
  stub('Logger', { log: (entry) => logs.push(entry) });
  stub('PropertiesService', {
    getScriptProperties: () => ({
      getProperty: (k) => (k === 'SLACK_USER_TOKEN' ? 'xoxp-dummy-secret' : null),
      setProperty: () => {},
      getProperties: () => ({}),
    }),
  });
  delete globalThis.LockService;
});

afterEach(() => {
  Object.entries(original).forEach(([name, value]) => {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  });
});

function failWith(fetchImpl) {
  stub('UrlFetchApp', { fetch: vi.fn(fetchImpl) });
  let error;
  try {
    slackCall('conversations.history', { channel: 'CDUMMY', text: 'private dummy text' });
  } catch (err) {
    error = err;
  }
  expect(error).toBeInstanceOf(Error);
  // Nothing secret or private reaches the log.
  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain('xoxp-dummy-secret');
  expect(serialized).not.toContain('private dummy text');
  expect(serialized).not.toContain('CDUMMY');
  return error;
}

describe('slackCall failure classification', () => {
  it('logs urlfetch_quota_exceeded when UrlFetchApp throws the daily quota error', () => {
    const error = failWith(() => {
      throw new Error('Service invoked too many times for one day: urlfetch. xoxp-dummy-secret');
    });
    expect(error.message).toBe('Slack request failed');
    expect(logs).toEqual([expect.objectContaining({
      method: 'conversations.history', category: 'urlfetch_quota_exceeded',
    })]);
    expect(JSON.stringify(logs)).not.toContain('Service invoked');
  });

  it('recognizes the other quota wordings and rejects unrelated errors', () => {
    expect(isUrlFetchQuotaError_(new Error('Limit Exceeded: URLFetch'))).toBe(true);
    expect(isUrlFetchQuotaError_(new Error('URLFetch quota exceeded'))).toBe(true);
    expect(isUrlFetchQuotaError_(new Error('Service invoked too many times: gmail'))).toBe(false);
    expect(isUrlFetchQuotaError_(new Error('DNS error'))).toBe(false);
    expect(isUrlFetchQuotaError_(null)).toBe(false);
  });

  it('recognizes the localized (Japanese) quota message seen in production', () => {
    // 2026-12-27: this wording logged as slack_transport_error.
    expect(isUrlFetchQuotaError_(
      new Error('1 日にサービス urlfetch を実行した回数が多すぎます。'))).toBe(true);
    expect(isUrlFetchQuotaError_(
      new Error('サービス urlfetch の上限を超えました'))).toBe(true);
    // A Japanese quota message for another service is not urlfetch.
    expect(isUrlFetchQuotaError_(
      new Error('1 日にサービス gmail を実行した回数が多すぎます。'))).toBe(false);
    const error = failWith(() => {
      throw new Error('1 日にサービス urlfetch を実行した回数が多すぎます。');
    });
    expect(error.message).toBe('Slack request failed');
    expect(logs).toEqual([expect.objectContaining({
      method: 'conversations.history', category: 'urlfetch_quota_exceeded',
    })]);
    expect(JSON.stringify(logs)).not.toContain('多すぎます');
  });

  it('logs slack_rate_limited for HTTP 429 and for a ratelimited API error', () => {
    failWith(() => response(429, 'slow down xoxp-dummy-secret'));
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_rate_limited', status: 429,
    })]);
    logs = [];
    const error = failWith(() => response(200, { ok: false, error: 'ratelimited' }));
    expect(error.message).toBe('Slack request failed: ratelimited');
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_rate_limited', status: 200, code: 'ratelimited',
    })]);
  });

  it('logs slack_http_error with the status for other HTTP failures', () => {
    failWith(() => response(503, '<html>upstream</html>'));
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_http_error', status: 503,
    })]);
    expect(JSON.stringify(logs)).not.toContain('upstream');
  });

  it('logs slack_api_error with the sanitized Slack error code', () => {
    const error = failWith(() => response(200, { ok: false, error: 'channel_not_found' }));
    expect(error.message).toBe('Slack request failed: channel_not_found');
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_api_error', code: 'channel_not_found',
    })]);
    // A malformed error field is not echoed into the log.
    logs = [];
    failWith(() => response(200, { ok: false, error: 'bad code with spaces xoxp-dummy-secret' }));
    expect(logs[0]).toMatchObject({ category: 'slack_api_error' });
    expect(logs[0].code).toBeUndefined();
  });

  it('logs slack_invalid_response for a non-JSON 200 body', () => {
    failWith(() => response(200, 'not json xoxp-dummy-secret'));
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_invalid_response', status: 200,
    })]);
  });

  it('logs slack_transport_error for other fetch exceptions', () => {
    failWith(() => { throw new Error('DNS error for slack.com xoxp-dummy-secret'); });
    expect(logs).toEqual([expect.objectContaining({
      category: 'slack_transport_error',
    })]);
    expect(logs[0].status).toBeUndefined();
    expect(JSON.stringify(logs)).not.toContain('DNS error');
  });

  it('does not log on success, and a broken Logger does not break the call', () => {
    stub('UrlFetchApp', { fetch: vi.fn(() => response(200, { ok: true, messages: [] })) });
    expect(slackCall('conversations.history', { channel: 'CDUMMY' }).ok).toBe(true);
    expect(logs).toEqual([]);
    stub('Logger', { log: () => { throw new Error('logger down'); } });
    stub('UrlFetchApp', { fetch: vi.fn(() => response(500, 'x')) });
    expect(() => slackCall('auth.test', {})).toThrow('Slack request failed');
  });
});
