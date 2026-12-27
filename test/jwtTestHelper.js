// Test helper: mints real RS256 ID tokens with a disposable RSA
// key pair generated per test run, so the local JWT verification
// in src/Code.js is exercised end to end. Seed the
// GOOGLE_JWKS_JSON script property with TEST_JWKS_JSON and the
// known-kid path verifies without any UrlFetch call. All claims
// are dummy data.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' });

export const TEST_KID = 'test-kid-1';
export const TEST_JWKS = {
  keys: [{ kid: TEST_KID, kty: 'RSA', alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e }],
};
export const TEST_JWKS_JSON = JSON.stringify(TEST_JWKS);

const b64url = (value) => Buffer.from(
  typeof value === 'string' ? value : JSON.stringify(value),
).toString('base64url');

// Mints a signed ID token. `claims` overrides the dummy defaults
// (a claim set to undefined is omitted); `header` overrides the
// JOSE header (for example a different kid or alg).
export function mintIdToken(claims = {}, header = {}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload = {
    iss: 'https://accounts.google.com',
    aud: 'dummy-client-id',
    sub: 'sub-id',
    email: 'owner@example.com',
    email_verified: true,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
    ...claims,
  };
  Object.keys(payload).forEach((key) => {
    if (payload[key] === undefined) delete payload[key];
  });
  const signingInput = b64url({ alg: 'RS256', typ: 'JWT', kid: TEST_KID, ...header })
    + '.' + b64url(payload);
  const signature = sign('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return signingInput + '.' + signature.toString('base64url');
}

// Flips the payload of a minted token without re-signing, so the
// signature no longer matches.
export function tamperIdToken(token) {
  const [head, body, signature] = token.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  payload.sub = 'tampered-sub';
  return head + '.' + b64url(payload) + '.' + signature;
}

// Apps Script Utilities.computeDigest stand-in: real SHA-256,
// returned as signed bytes like Apps Script does.
export function sha256Digest(_algorithm, text) {
  return [...createHash('sha256').update(String(text)).digest()]
    .map((byte) => (byte > 127 ? byte - 256 : byte));
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}
