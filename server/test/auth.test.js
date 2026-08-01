// Tests for the entire authentication boundary.
//
// Each case is an attack that would hand one family member's medical record to someone else.
// They are written as forgeries rather than as "does a good token pass", because a verifier that
// accepts valid tokens is easy and a verifier that rejects invalid ones is the job.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateKeyPair, exportJWK, SignJWT, createLocalJWKSet, base64url
} from 'jose';

import {
  createAccessVerifier, createAllowlist, AccessDenied, issuerFor, jwksUrlFor, ACCESS_JWT_HEADER
} from '../src/auth.js';

const TEAM = 'acme';
const ISS = 'https://acme.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const OTHER_AUD = 'b'.repeat(64);

// One key pair stands in for Cloudflare's signing key; its public half is the JWKS, which in
// reality is world-readable — that fact is the basis of the algorithm-confusion test below.
const { publicKey, privateKey } = await generateKeyPair('RS256');
const publicJwk = await exportJWK(publicKey);
publicJwk.kid = 'test-key-1';
publicJwk.alg = 'RS256';
const keySet = createLocalJWKSet({ keys: [publicJwk] });

const verifier = createAccessVerifier({ teamDomain: TEAM, aud: AUD, keySet });

function sign(claims = {}, { alg = 'RS256', kid = 'test-key-1', key = privateKey } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email: 'someone@example.com', ...claims })
    .setProtectedHeader({ alg, kid })
    .setIssuer(claims.iss ?? ISS)
    .setAudience(claims.aud ?? AUD)
    .setIssuedAt(claims.iat ?? now)
    .setExpirationTime(claims.exp ?? now + 3600)
    .setSubject(claims.sub ?? 'user-abc-123')
    .sign(key);
}

async function denied(promise, expected) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof AccessDenied, `expected AccessDenied, got ${err?.name}: ${err?.message}`);
    if (expected) assert.match(err.reason, expected);
    return true;
  });
}

// ---------------------------------------------------------------------------------------
// The happy path, briefly
// ---------------------------------------------------------------------------------------

test('a valid token yields the subject, and email is carried for display only', async () => {
  const id = await verifier.verifyToken(await sign());
  assert.equal(id.sub, 'user-abc-123');
  assert.equal(id.email, 'someone@example.com');
  assert.ok(id.expiresAt > id.issuedAt);
});

test('issuer and JWKS URL are derived correctly from either team form', () => {
  assert.equal(issuerFor('acme'), ISS);
  assert.equal(issuerFor('acme.cloudflareaccess.com'), ISS);
  assert.equal(issuerFor('https://acme.cloudflareaccess.com/'), ISS);
  assert.equal(jwksUrlFor('acme'), `${ISS}/cdn-cgi/access/certs`);
});

// ---------------------------------------------------------------------------------------
// Forgeries
// ---------------------------------------------------------------------------------------

test('THE ONE THAT MATTERS: HS256 signed with the public key as the HMAC secret is rejected', async () => {
  // Cloudflare's Access JWKS is public. So an attacker who can reach the origin — which on this
  // estate is anything on the LAN or the tailnet — can take the published RSA public key, use its
  // bytes as an HMAC secret, and mint a token for any family member. No private key needed.
  // A verifier that reads `alg` from the token header accepts it. Pinning RS256 is the whole
  // defence, and this test is why that line exists.
  const now = Math.floor(Date.now() / 1000);
  const secret = new TextEncoder().encode(JSON.stringify(publicJwk));
  const forged = await new SignJWT({ email: 'attacker@example.com' })
    .setProtectedHeader({ alg: 'HS256', kid: 'test-key-1' })
    .setIssuer(ISS).setAudience(AUD).setSubject('victim-sub')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(secret);

  await denied(verifier.verifyToken(forged), /rejected/);
});

test('alg: none with no signature is rejected', async () => {
  const header = base64url.encode(JSON.stringify({ alg: 'none', kid: 'test-key-1' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64url.encode(JSON.stringify({
    iss: ISS, aud: AUD, sub: 'victim-sub', iat: now, exp: now + 3600
  }));
  await denied(verifier.verifyToken(`${header}.${body}.`), /rejected/);
});

test('a token signed by a different key is rejected', async () => {
  const other = await generateKeyPair('RS256');
  await denied(verifier.verifyToken(await sign({}, { key: other.privateKey })), /rejected/);
});

test('a tampered payload invalidates the signature', async () => {
  const token = await sign({ sub: 'harmless' });
  const [h, p, s] = token.split('.');
  const claims = JSON.parse(new TextDecoder().decode(base64url.decode(p)));
  claims.sub = 'someone-elses-sub';
  await denied(verifier.verifyToken(`${h}.${base64url.encode(JSON.stringify(claims))}.${s}`), /rejected/);
});

// ---------------------------------------------------------------------------------------
// Wrong-audience: a valid token for a DIFFERENT application on the same account
// ---------------------------------------------------------------------------------------

test('a genuine token minted for another Access application is rejected', async () => {
  // The estate has 32 other hostnames on this Cloudflare account. A token from any of them is
  // properly signed by the same team key and is a real token — it is simply not for this app.
  await denied(verifier.verifyToken(await sign({ aud: OTHER_AUD })), /rejected/);
});

test('aud as an array is handled: match accepted, near-miss rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const withAudArray = (auds) => new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuer(ISS).setSubject('user-abc-123')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .setAudience(auds)
    .sign(privateKey);

  const ok = await verifier.verifyToken(await withAudArray([OTHER_AUD, AUD]));
  assert.equal(ok.sub, 'user-abc-123');

  // Substring matching would accept this. Exact comparison must not.
  await denied(verifier.verifyToken(await withAudArray([AUD.slice(0, 32)])), /rejected/);
  await denied(verifier.verifyToken(await withAudArray([`${AUD}x`])), /rejected/);
});

test('a wrong issuer is rejected even with a correct audience', async () => {
  await denied(verifier.verifyToken(await sign({ iss: 'https://evil.cloudflareaccess.com' })), /rejected/);
});

// ---------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------

test('an expired token is rejected, and clock tolerance is bounded', async () => {
  const now = Math.floor(Date.now() / 1000);
  await denied(verifier.verifyToken(await sign({ exp: now - 3600, iat: now - 7200 })), /rejected/);

  // Just inside the 60 s tolerance: accepted, so the tolerance is real and not accidental.
  const justExpired = await sign({ exp: now - 30, iat: now - 600 });
  assert.equal((await verifier.verifyToken(justExpired)).sub, 'user-abc-123');

  // Well outside it: rejected.
  await denied(verifier.verifyToken(await sign({ exp: now - 600, iat: now - 1200 })), /rejected/);
});

test('a token not yet valid is rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const notYet = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuer(ISS).setAudience(AUD).setSubject('user-abc-123')
    .setIssuedAt(now).setNotBefore(now + 3600).setExpirationTime(now + 7200)
    .sign(privateKey);
  await denied(verifier.verifyToken(notYet), /rejected/);
});

// ---------------------------------------------------------------------------------------
// Service tokens: sub is the empty string
// ---------------------------------------------------------------------------------------

test('a service token (empty sub, common_name set) is rejected, not collapsed into one account', async () => {
  // Verified against Cloudflare's documentation: service-token authentication leaves `sub` as an
  // empty string and puts the client id in `common_name`. Every such request would otherwise
  // share a single account keyed on '', and any code treating a falsy sub as "no scoping needed"
  // would return every family member's data.
  const now = Math.floor(Date.now() / 1000);
  const svc = await new SignJWT({ common_name: 'abc123.access' })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuer(ISS).setAudience(AUD).setSubject('')
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);
  await denied(verifier.verifyToken(svc), /service tokens/);
});

test('an empty or missing subject is rejected even without common_name', async () => {
  const now = Math.floor(Date.now() / 1000);
  const mk = (claims) => new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuer(ISS).setAudience(AUD).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);

  await denied(verifier.verifyToken(await mk({ sub: '' })), /no subject/);
  await denied(verifier.verifyToken(await mk({})), /no subject/);
});

// ---------------------------------------------------------------------------------------
// Fail closed
// ---------------------------------------------------------------------------------------

test('no token at all is rejected', async () => {
  await denied(verifier.verifyToken(null), /no Access token/);
  await denied(verifier.verifyToken(''), /no Access token/);
  await denied(verifier.verifyToken('not-a-jwt'), /rejected/);
});

test('an unreachable JWKS rejects every request rather than letting one through', async () => {
  const broken = createAccessVerifier({
    teamDomain: TEAM, aud: AUD,
    keySet: async () => { throw new Error('ENOTFOUND cloudflareaccess.com'); }
  });
  await denied(broken.verifyToken(await sign()), /rejected/);
});

test('an empty key set admits nobody', async () => {
  const noKeys = createAccessVerifier({ teamDomain: TEAM, aud: AUD, keySet: createLocalJWKSet({ keys: [] }) });
  await denied(noKeys.verifyToken(await sign()), /rejected/);
});

test('constructing a verifier without an aud is a startup error, not a runtime surprise', () => {
  assert.throws(() => createAccessVerifier({ teamDomain: TEAM, keySet }), /aud is required/);
  assert.throws(() => createAccessVerifier({ aud: AUD, keySet }), /teamDomain is required/);
});

// ---------------------------------------------------------------------------------------
// Header handling
// ---------------------------------------------------------------------------------------

test('only Cf-Access-Jwt-Assertion is read; the forgeable convenience headers are ignored', async () => {
  const token = await sign({ sub: 'real-user' });
  const req = {
    headers: {
      [ACCESS_JWT_HEADER]: token,
      // Both of these are trivially forgeable by anything that can reach the origin.
      'cf-access-authenticated-user-email': 'admin@example.com',
      'x-forwarded-user': 'admin@example.com'
    }
  };
  const id = await verifier.verifyRequest(req);
  assert.equal(id.sub, 'real-user');
  assert.equal(id.email, 'someone@example.com', 'email must come from the token, never the header');
});

test('a request carrying only the convenience header is rejected outright', async () => {
  await denied(
    verifier.verifyRequest({ headers: { 'cf-access-authenticated-user-email': 'admin@example.com' } }),
    /no Access token/
  );
});

test('a duplicated token header is rejected rather than silently taking one', async () => {
  await denied(
    verifier.verifyRequest({ headers: { [ACCESS_JWT_HEADER]: ['a', 'b'] } }),
    /duplicate/
  );
});

// ---------------------------------------------------------------------------------------
// The application's own allowlist
// ---------------------------------------------------------------------------------------

test('the allowlist is a second gate, and an unconfigured one admits nobody', () => {
  const empty = createAllowlist([]);
  assert.equal(empty.empty, true);
  assert.throws(() => empty.check({ sub: 'anyone' }), /no family members are configured/);

  const list = createAllowlist([{ sub: 'user-abc-123' }, { email: 'Mum@Example.com' }]);
  assert.equal(list.check({ sub: 'user-abc-123' }).sub, 'user-abc-123');
  assert.equal(list.check({ sub: 'x', email: 'mum@example.com' }).email, 'mum@example.com');
  assert.throws(() => list.check({ sub: 'stranger', email: 'stranger@example.com' }), /allowlist/);
});

test('a perfectly valid token for someone not on the allowlist still gets nothing', async () => {
  // Access decides who reaches the origin; the app decides who has an account. Both must agree,
  // so a policy loosened by mistake is not on its own sufficient to self-provision.
  const id = await verifier.verifyToken(await sign({ sub: 'newcomer' }));
  const list = createAllowlist([{ sub: 'user-abc-123' }]);
  assert.throws(() => list.check(id), /allowlist/);
});
