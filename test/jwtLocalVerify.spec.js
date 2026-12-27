import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';
import {
  TEST_JWKS_JSON, mintIdToken, tamperIdToken, sha256Digest,
} from './jwtTestHelper.js';

// Local RS256 JWT verification of Google ID tokens: a known kid
// verifies with no UrlFetch at all (the old tokeninfo call is
// gone), and only an unknown kid spends one metered JWKS fetch.
describe('local JWT ID-token verification', () => {
  let props;

  beforeEach(() => {
    props = {
      ALLOWED_EMAIL: 'owner@example.com',
      GOOGLE_CLIENT_ID: 'dummy-client',
      GOOGLE_JWKS_JSON: TEST_JWKS_JSON,
    };
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => props[k] ?? null,
        setProperty: (k, v) => { props[k] = String(v); },
        getProperties: () => ({ ...props }),
        deleteProperty: (k) => { delete props[k]; },
      }),
    };
    global.Utilities = {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: sha256Digest,
      getUuid: () => 'uuid-1',
      formatDate: (date) => new Date(date).toISOString().slice(0, 10),
    };
    global.Logger = { log: vi.fn() };
    global.UrlFetchApp = {
      fetch: vi.fn(() => { throw new Error('UrlFetch must not be called'); }),
    };
  });

  const mint = (claims = {}, header = {}) =>
    mintIdToken({ aud: 'dummy-client', ...claims }, header);

  it('verifies a known-kid token with no UrlFetch call', () => {
    const payload = Code.verifyIdToken(mint());
    expect(payload.email).toBe('owner@example.com');
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('rejects tampered, wrong-audience, expired, and non-allowlisted tokens', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(Code.verifyIdToken(tamperIdToken(mint()))).toBeNull();
    expect(Code.verifyIdToken(mint({ aud: 'another-client' }))).toBeNull();
    expect(Code.verifyIdToken(mint({ exp: nowSeconds - 3600 }))).toBeNull();
    expect(Code.verifyIdToken(mint({ email: 'other@example.com' }))).toBeNull();
    expect(Code.verifyIdToken(mint({ email_verified: false }))).toBeNull();
    expect(Code.verifyIdToken(mint({ iss: 'https://example.com' }))).toBeNull();
    expect(Code.verifyIdToken(mint({}, { alg: 'none' }))).toBeNull();
    expect(Code.verifyIdToken(mint({ nbf: nowSeconds + 3600 }))).toBeNull();
    expect(Code.verifyIdToken(mint({ iat: nowSeconds + 3600 }))).toBeNull();
    expect(Code.verifyIdToken('not-a-jwt')).toBeNull();
    expect(Code.verifyIdToken('')).toBeNull();
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('fetches and caches the JWKS once on an unknown kid (key rotation)', () => {
    delete props.GOOGLE_JWKS_JSON;
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 200,
      getContentText: () => TEST_JWKS_JSON,
    }));
    expect(Code.verifyIdToken(mint()).email).toBe('owner@example.com');
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    expect(global.UrlFetchApp.fetch.mock.calls[0][0])
      .toBe('https://www.googleapis.com/oauth2/v3/certs');
    expect(props.GOOGLE_JWKS_JSON).toBe(TEST_JWKS_JSON);
    // The cached property now serves the kid with no fetch.
    global.UrlFetchApp.fetch = vi.fn(() => { throw new Error('must not fetch'); });
    expect(Code.verifyIdToken(mint()).email).toBe('owner@example.com');
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when the JWKS fetch cannot supply the kid', () => {
    const rotated = mint({}, { kid: 'unknown-kid' });
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 503, getContentText: () => 'unavailable',
    }));
    expect(Code.verifyIdToken(rotated)).toBeNull();
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 200, getContentText: () => TEST_JWKS_JSON,
    }));
    expect(Code.verifyIdToken(rotated)).toBeNull();
  });

  it('propagates a JWKS fetch exception, as the tokeninfo failure did', () => {
    const rotated = mint({}, { kid: 'unknown-kid' });
    global.UrlFetchApp.fetch = vi.fn(() => { throw new Error('quota exhausted'); });
    expect(() => Code.verifyIdToken(rotated)).toThrow('quota exhausted');
  });
});
