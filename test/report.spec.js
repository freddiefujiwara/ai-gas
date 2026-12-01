import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

// Tests for the explore report action: a GitHub Actions workflow
// posts the daily explore findings with a dedicated REPORT_TOKEN,
// and ai-gas mails them to the owner. All fixtures are dummy data.

const REPORT_TOKEN = 'dummy-report-token';

let props;
let sentMail;

function post(payload) {
  return Code.doPost({
    postData: { contents: JSON.stringify(payload) },
    parameter: {},
  });
}

function parse(output) {
  return JSON.parse(output.text);
}

beforeEach(() => {
  props = {
    REPORT_TOKEN,
    ALLOWED_EMAIL: 'owner@example.com,work@example.com',
  };
  sentMail = [];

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
  global.GmailApp = {
    sendEmail: vi.fn((to, subject, body) => { sentMail.push({ to, subject, body }); }),
  };
});

describe('report action', () => {
  it('mails the report to the first ALLOWED_EMAIL entry', () => {
    const out = parse(post({
      action: 'report', token: REPORT_TOKEN,
      subject: '[explore] daily report', body: 'Findings: none',
    }));
    expect(out).toEqual({ ok: true });
    expect(sentMail).toEqual([
      { to: 'owner@example.com', subject: '[explore] daily report', body: 'Findings: none' },
    ]);
  });

  it('prefers REPORT_TO over ALLOWED_EMAIL', () => {
    props.REPORT_TO = 'reports@example.com';
    parse(post({ action: 'report', token: REPORT_TOKEN, subject: 's', body: 'b' }));
    expect(sentMail[0].to).toBe('reports@example.com');
  });

  it('rejects a wrong token and sends nothing', () => {
    const out = parse(post({
      action: 'report', token: 'nope', subject: 's', body: 'b',
    }));
    expect(out.ok).toBe(false);
    expect(out.error).toBe('unauthorized');
    expect(sentMail).toEqual([]);
  });

  it('rejects every token while REPORT_TOKEN is unset', () => {
    delete props.REPORT_TOKEN;
    const out = parse(post({
      action: 'report', token: REPORT_TOKEN, subject: 's', body: 'b',
    }));
    expect(out.ok).toBe(false);
    expect(sentMail).toEqual([]);
  });

  it('requires subject and body', () => {
    const noSubject = parse(post({ action: 'report', token: REPORT_TOKEN, body: 'b' }));
    expect(noSubject.ok).toBe(false);
    const noBody = parse(post({ action: 'report', token: REPORT_TOKEN, subject: 's' }));
    expect(noBody.ok).toBe(false);
    expect(sentMail).toEqual([]);
  });

  it('truncates an overlong subject and body', () => {
    parse(post({
      action: 'report', token: REPORT_TOKEN,
      subject: 'x'.repeat(500), body: 'y'.repeat(30000),
    }));
    expect(sentMail[0].subject).toHaveLength(200);
    expect(sentMail[0].body).toHaveLength(20000);
  });

  it('does not accept the API token in place of the report token', () => {
    props.API_TOKEN = 'dummy-api-token';
    const out = parse(post({
      action: 'report', token: 'dummy-api-token', subject: 's', body: 'b',
    }));
    expect(out.ok).toBe(false);
    expect(sentMail).toEqual([]);
  });
});
