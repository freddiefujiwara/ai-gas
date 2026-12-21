import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

const groupId = 'diagnostic-group-01';
const messageId = 'diagnostic-message-01';
const message = '@Instinct synthetic private marker';
let fixture;
let log;
const api = (action, fields = {}, method) => fixture.api({ action, groupId, ...fields }, method);
const create = () => api('group_create', { clientGroupId: groupId, title: 'synthetic private title' });
const send = () => api('group_send', { clientMessageId: messageId, text: message });
const event = (action, stage, outcome) => ({ message: 'ai_group_diagnostic ' + action + ' ' + stage + ' ' + outcome, action, stage, outcome });
const witnessed = () => log.mock.calls.map(([entry]) => entry);
const response = (status, body) => ({
  getResponseCode: () => status,
  getContentText: () => JSON.stringify(body),
});
const intercept = (handler) => {
  const fallback = UrlFetchApp.fetch;
  const wrapped = vi.fn((url, init) => handler(url, init) ?? fallback(url, init));
  UrlFetchApp.fetch = wrapped;
  return wrapped;
};
const matches = (url, method) => url === 'https://slack.com/api/' + method;

beforeEach(() => {
  fixture = installGroupFixture();
  log = vi.fn();
  vi.stubGlobal('Logger', { log });
});
afterEach(() => {
  fixture.dispose();
  vi.unstubAllGlobals();
});

describe('group diagnostics over Apps Script HTTP', () => {
  it('distinguishes lock contention for both read and send without I/O or changes', () => {
    expect(create().ok).toBe(true);
    const lock = vi.fn(() => false);
    const releaseLock = vi.fn();
    LockService.getScriptLock = () => ({ tryLock: lock, releaseLock });
    const before = [fixture.calls.length, fixture.writes.length];
    expect(api('group_read', {}, 'GET')).toEqual({ ok: false, error: 'group chat busy' });
    expect(send()).toEqual({ ok: false, error: 'group chat busy' });
    expect(lock.mock.calls).toEqual([[1000], [1000]]);
    expect(releaseLock).not.toHaveBeenCalled();
    expect([fixture.calls.length, fixture.writes.length]).toEqual(before);
    expect(witnessed()).toEqual([
      event('group_read', 'lock', 'lock_busy'),
      event('group_send', 'lock', 'lock_busy'),
    ]);
  });

  it.each([[429, 'Slack request failed (method=conversations.replies status=429)'], [200, 'Slack request failed (method=conversations.replies status=200 code=ratelimited)']])(
    'recognizes upstream throttling with HTTP %i while retaining the exact client error',
    (status, error) => {
      expect(create().ok).toBe(true);
      const writes = fixture.writes.length;
      const mocked = intercept((url) => matches(url, 'conversations.replies')
        ? response(status, { ok: false, error: 'ratelimited', detail: 'private response marker' })
        : null);
      expect(api('group_snapshot')).toEqual({ ok: false, error });
      expect(mocked.mock.calls.filter(([url]) => matches(url, 'conversations.replies'))).toHaveLength(1);
      expect(fixture.writes).toHaveLength(writes);
      expect(witnessed()).toEqual([event('group_snapshot', 'request', 'upstream_rate_limited')]);
    },
  );

  it.each([
    ['HTTP 500', () => response(500, { detail: 'private response marker' }),
      'Slack request failed (method=conversations.replies status=500)'],
    ['network throw', () => { throw new Error('private network marker'); },
      'Slack request failed (method=conversations.replies status=network)'],
  ])('classifies %s without leaking the response', (_label, handler, error) => {
    expect(create().ok).toBe(true);
    intercept((url) => matches(url, 'conversations.replies') ? handler() : null);
    const output = api('group_snapshot');
    expect(output).toEqual({ ok: false, error });
    expect(JSON.stringify(output)).not.toMatch(/private|marker|token|dummy/i);
  });

  it('records a truly unconfirmed shared send but never logs the message or re-posts it', () => {
    expect(create().ok).toBe(true);
    const mocked = intercept((url) => matches(url, 'chat.postMessage')
      ? response(200, { ok: true, channel: 'CPRIVATE_RESPONSE_MARKER', ts: 'wrong' })
      : null);
    const failed = { ok: false, error: 'message submission unconfirmed; retry the same draft only' };
    expect(send()).toEqual(failed);
    expect(send()).toEqual(failed); // explicit same ID only; reconciles, never writes again
    expect(mocked.mock.calls.filter(([url]) => matches(url, 'chat.postMessage'))).toHaveLength(1);
    expect(fixture.writes).toHaveLength(1); // only the group root
    expect(witnessed()).toEqual(Array(2).fill(event('group_send', 'shared_post', 'submission_unconfirmed')));
  });

  it('logs a swallowed Slack rate limit and unconfirmed recipient without dispatching twice', () => {
    expect(create().ok).toBe(true);
    const mocked = intercept((url) => url === 'https://mcp.slack.com/mcp'
      ? response(429, { error: { message: 'private response marker' } })
      : null);
    expect(send()).toMatchObject({
      ok: true,
      message: { deliveries: [{ recipient: 'instinct', state: 'unknown' }] },
    });
    expect(mocked.mock.calls.filter(([url]) => url === 'https://mcp.slack.com/mcp')).toHaveLength(1);
    expect(witnessed()).toEqual([
      event('group_send', 'recipient_dispatch', 'upstream_rate_limited'),
      event('group_send', 'recipient_dispatch', 'submission_unconfirmed'),
    ]);
    expect(JSON.stringify(witnessed())).not.toMatch(/synthetic|private|CGROUP|DINSTINCT|dummy|https|token|diagnostic-message/i);
  });

  it('deduplicates repeated recipient failures within one request', () => {
    expect(create().ok).toBe(true);
    const mocked = intercept((url) => url === 'https://mcp.slack.com/mcp'
      ? response(429, { error: { message: 'private response marker' } })
      : null);
    const output = api('group_send', { clientMessageId: messageId, text: '@all synthetic' });
    expect(output.ok).toBe(true);
    expect(output.message.deliveries.map((item) => item.state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(mocked.mock.calls.filter(([url]) => url === 'https://mcp.slack.com/mcp')).toHaveLength(3);
    expect(witnessed()).toEqual([
      event('group_send', 'recipient_dispatch', 'upstream_rate_limited'),
      event('group_send', 'recipient_dispatch', 'submission_unconfirmed'),
    ]);
  });

  it('keeps a recovered acknowledgement and successful snapshot or poll silent', () => {
    expect(create().ok).toBe(true);
    fixture.options.loseSharedResult = true;
    expect(send().ok).toBe(true);
    expect(api('group_snapshot').ok).toBe(true);
    expect(api('group_read', {}, 'GET').ok).toBe(true);
    expect(witnessed()).toEqual([]);
  });

  it('does not mistake an arbitrary upstream error message for rate limiting', () => {
    expect(create().ok).toBe(true);
    intercept((url) => matches(url, 'conversations.replies')
      ? response(200, { ok: false, error: 'private marker ratelimited' })
      : null);
    expect(api('group_snapshot')).toEqual({ ok: false, error: 'Slack request failed (method=conversations.replies status=200)' });
    expect(witnessed()).toEqual([]);
  });

  it('does not alter HTTP output if logging itself fails', () => {
    log.mockImplementation(() => { throw new Error('Logger unavailable'); });
    LockService.getScriptLock = () => ({ tryLock: () => false, releaseLock() {} });
    expect(api('group_read', {}, 'GET')).toEqual({ ok: false, error: 'group chat busy' });
  });
});
