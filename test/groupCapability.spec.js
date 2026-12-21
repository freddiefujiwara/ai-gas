import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

// The list capability check verifies four Slack channels. Both
// outcomes must be cached so a transient Slack failure cannot make
// every list read re-verify (and re-fail) forever, and the failure
// must leave an allowlisted diagnostic instead of vanishing.
let f;
let log;
const list = () => f.api({ action: 'list' }, 'GET');
const infoCalls = () => f.calls.filter((c) => c.type === 'conversations.info').length;
const capabilityKey = () => [...f.cache.keys()].find((k) => k.startsWith('group-ready:'));
const response = (status, body) => ({
  getResponseCode: () => status,
  getContentText: () => JSON.stringify(body),
});
const interceptInfo = (handler) => {
  const fallback = UrlFetchApp.fetch;
  UrlFetchApp.fetch = vi.fn((url, init) => (
    url === 'https://slack.com/api/conversations.info' ? handler(url, init) : fallback(url, init)
  ));
};

beforeEach(() => {
  f = installGroupFixture();
  log = vi.fn();
  vi.stubGlobal('Logger', { log });
});
afterEach(() => {
  f.dispose();
  vi.unstubAllGlobals();
});

describe('group capability caching', () => {
  it('caches success for 10 minutes and skips Slack on later lists', () => {
    expect(list().capabilities).toEqual({ duet: true, groupChat: true });
    expect(infoCalls()).toBe(4);
    expect(f.cacheTtls.get(capabilityKey())).toBe(600);
    expect(list().capabilities).toEqual({ duet: true, groupChat: true });
    expect(infoCalls()).toBe(4);
    expect(log).not.toHaveBeenCalled();
  });

  it('re-verifies after the cached entry expires', () => {
    expect(list().capabilities.groupChat).toBe(true);
    f.cache.delete(capabilityKey()); // simulate TTL expiry
    expect(list().capabilities.groupChat).toBe(true);
    expect(infoCalls()).toBe(8);
  });

  it('negative-caches a rate-limited verification for 60 seconds and logs the classification', () => {
    interceptInfo(() => response(429, { ok: false, error: 'ratelimited', detail: 'private marker' }));
    expect(list().capabilities).toEqual({ duet: true });
    expect(infoCalls()).toBe(0); // intercepted before the fixture records it
    expect(f.cache.get(capabilityKey())).toBe('0');
    expect(f.cacheTtls.get(capabilityKey())).toBe(60);
    expect(log.mock.calls.map(([entry]) => entry)).toEqual([{
      message: 'ai_group_diagnostic list capability_group upstream_rate_limited',
      action: 'list', stage: 'capability_group', outcome: 'upstream_rate_limited',
    }]);
    // While the negative entry lives, lists neither call Slack nor log again.
    const fetches = UrlFetchApp.fetch.mock.calls.length;
    expect(list().capabilities).toEqual({ duet: true });
    expect(UrlFetchApp.fetch.mock.calls.length).toBe(fetches);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|CGROUP|dummy|token/i);
  });

  it('recovers once the negative entry expires', () => {
    let failing = true;
    const fallback = UrlFetchApp.fetch;
    UrlFetchApp.fetch = vi.fn((url, init) => (
      failing && url === 'https://slack.com/api/conversations.info'
        ? response(200, { ok: false, error: 'ratelimited' })
        : fallback(url, init)
    ));
    expect(list().capabilities.groupChat).toBeUndefined();
    failing = false;
    expect(list().capabilities.groupChat).toBeUndefined(); // still negative-cached
    f.cache.delete(capabilityKey()); // simulate TTL expiry
    expect(list().capabilities.groupChat).toBe(true);
    expect(f.cache.get(capabilityKey())).toBe('1');
  });

  it('logs verification_failed when a configured channel no longer matches', () => {
    f.channels.CGROUP.is_private = false;
    expect(list().capabilities).toEqual({ duet: true });
    expect(log.mock.calls.map(([entry]) => entry)).toEqual([{
      message: 'ai_group_diagnostic list capability_group verification_failed',
      action: 'list', stage: 'capability_group', outcome: 'verification_failed',
    }]);
  });

  it('returns false without Slack calls or logs when group config is missing', () => {
    delete f.settings.SLACK_GROUP_CHANNEL_ID;
    expect(list().capabilities).toEqual({ duet: true });
    expect(infoCalls()).toBe(0);
    expect(capabilityKey()).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });
});
