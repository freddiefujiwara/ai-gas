import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGmailBridgePreview } from '../src/Code.js';

const endpoint = 'https://script.google.com/macros/s/TEST_STAGE/exec';
const token = 'not-a-real-token-for-fixture-only-12345';

function arrange(overrides = {}) {
  const props = { GMAIL_GAS_BRIDGE_MODE: 'fixture', GMAIL_GAS_URL: endpoint, GMAIL_GAS_API_TOKEN: token, ...overrides };
  vi.stubGlobal('PropertiesService', { getScriptProperties: () => ({ getProperty: k => props[k] ?? null }) });
  const fetch = vi.fn((url, options) => {
    const body = JSON.parse(options.payload);
    expect(url).toBe(endpoint);
    expect(body.token).toBe(token);
    expect(body.id).toBe('bridge-smoke');
    expect(body.round).toBe(1);
    const result = body.action === 'bridge_preview_send'
      ? { ok: true, mode: 'fixture', sent: false, ref: 'fixture-send:bridge-smoke:1' }
      : { ok: true, mode: 'fixture', replies: [{ id: 'fixture-reply:bridge-smoke:1', subject: '[ai-gas:bridge-smoke] Fixture' }] };
    return { getResponseCode: () => 200, getContentText: () => JSON.stringify(result) };
  });
  vi.stubGlobal('UrlFetchApp', { fetch });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return fetch;
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('manual staging Gmail bridge preview', () => {
  it('does not contact an endpoint unless explicitly configured for fixtures', () => {
    const fetch = arrange({ GMAIL_GAS_BRIDGE_MODE: undefined });
    expect(() => runGmailBridgePreview()).toThrow('disabled');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('runs the two fixture calls and logs only the success marker', () => {
    const fetch = arrange();
    expect(runGmailBridgePreview()).toEqual({ ok: true, mode: 'fixture', sent: false, replies: 1 });
    expect(fetch.mock.calls.map(([, opts]) => JSON.parse(opts.payload).action))
      .toEqual(['bridge_preview_send', 'bridge_preview_replies']);
    expect(console.log).toHaveBeenCalledExactlyOnceWith('GMAIL_BRIDGE_FIXTURE_OK');
  });
  it('does not retry and does not leak a token or continue after an unexpected response', () => {
    const fetch = arrange();
    fetch.mockImplementationOnce(() => { throw new Error('failed with ' + token); });
    expect(() => runGmailBridgePreview()).toThrow('Gmail bridge fixture request failed');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(console.log).not.toHaveBeenCalled();
  });
});
