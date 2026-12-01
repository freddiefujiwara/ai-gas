import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

// Tests for the explore report action: the workflow posts the daily
// findings with a dedicated REPORT_TOKEN, and ai-gas hands the mail
// to the Gmail bridge (gmail-gas) addressed to the owner. Fixtures
// are dummy data only.

const REPORT_TOKEN = 'dummy-report-token-0123456789abcdef0123456789abcdef0123456789abcd';
const API_TOKEN = 'dummy-api-token';
const BRIDGE_URL = 'https://script.google.com/macros/s/TEST_GMAIL_GAS/exec';
const BRIDGE_TOKEN = 'dummy-bridge-token-0123456789abcdef';

let props;
let bridgeCalls;
let bridgeResult;

beforeEach(() => {
  props = {
    API_TOKEN,
    REPORT_TOKEN,
    ALLOWED_EMAIL: 'owner@example.com, second@example.com',
    GMAIL_GAS_URL: BRIDGE_URL,
    GMAIL_GAS_API_TOKEN: BRIDGE_TOKEN,
  };
  bridgeCalls = [];
  bridgeResult = { ok: true, mode: 'live', sent: true, ref: 'live-send:x' };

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
  global.UrlFetchApp = {
    fetch: vi.fn((url, options) => {
      expect(url).toBe(BRIDGE_URL);
      const body = JSON.parse(options.payload);
      expect(body.token).toBe(BRIDGE_TOKEN);
      bridgeCalls.push(body);
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(bridgeResult) };
    }),
  };
});

function postReport(token, subject, body) {
  const out = Code.doPost({
    postData: { contents: JSON.stringify({ action: 'report', token, subject, body }) },
  });
  return JSON.parse(out.text);
}

describe('report action', () => {
  it('hands the report to the Gmail bridge addressed to the first allowed email', () => {
    const res = postReport(REPORT_TOKEN, '[explore] 日次レポート 2026-12-01', 'Findings: 3件');
    expect(res).toEqual({ ok: true });
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]).toMatchObject({
      action: 'bridge_send', id: 'explore-report', round: 1,
      to: 'owner@example.com',
      subject: '[explore] 日次レポート 2026-12-01',
      message: 'Findings: 3件',
    });
  });

  it('prefers REPORT_TO over the allowed list', () => {
    props.REPORT_TO = 'reports@example.com';
    expect(postReport(REPORT_TOKEN, 's', 'b')).toEqual({ ok: true });
    expect(bridgeCalls[0].to).toBe('reports@example.com');
  });

  it('refuses a wrong token and the API token, without calling the bridge', () => {
    expect(postReport('wrong-token', 's', 'b').ok).toBe(false);
    expect(postReport(API_TOKEN, 's', 'b').ok).toBe(false);
    expect(bridgeCalls).toHaveLength(0);
  });

  it('refuses every call while REPORT_TOKEN is unset', () => {
    delete props.REPORT_TOKEN;
    expect(postReport(REPORT_TOKEN, 's', 'b').ok).toBe(false);
    expect(bridgeCalls).toHaveLength(0);
  });

  it('requires subject and body', () => {
    expect(postReport(REPORT_TOKEN, '', 'b').ok).toBe(false);
    expect(postReport(REPORT_TOKEN, 's', '').ok).toBe(false);
    expect(bridgeCalls).toHaveLength(0);
  });

  it('truncates subject and body to the bridge draft limits', () => {
    const res = postReport(REPORT_TOKEN, 's'.repeat(500), 'b'.repeat(30000));
    expect(res).toEqual({ ok: true });
    expect(bridgeCalls[0].subject).toHaveLength(160);
    expect(bridgeCalls[0].message).toHaveLength(4000);
  });

  it('fails when the bridge cannot confirm the send', () => {
    bridgeResult = { ok: false, error: 'delivery_unconfirmed' };
    expect(postReport(REPORT_TOKEN, 's', 'b').ok).toBe(false);
  });
});
