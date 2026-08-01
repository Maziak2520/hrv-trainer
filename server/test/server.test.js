// End-to-end route tests over a real HTTP listener with a real SQLite database and real Access
// tokens signed by a local key. Only the JWKS is local — everything else is the production path.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from 'jose';

import { createAccessVerifier, createAllowlist, ACCESS_JWT_HEADER } from '../src/auth.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/server.js';

const ISS = 'https://acme.cloudflareaccess.com';
const AUD = 'a'.repeat(64);

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = await exportJWK(publicKey);
jwk.kid = 'k1'; jwk.alg = 'RS256';
const keySet = createLocalJWKSet({ keys: [jwk] });

const FAMILY = [
  { email: 'alice@example.com', display_name: 'Alice' },
  { email: 'bob@example.com', display_name: 'Bob' }
];

async function tokenFor(email, sub, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email, ...overrides })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISS).setAudience(AUD).setSubject(sub)
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);
}

async function startServer({ appDir = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hrv-srv-'));
  const db = openDatabase(join(dir, 'hrv.db'));
  const app = createApp({
    verifier: createAccessVerifier({ teamDomain: 'acme', aud: AUD, keySet }),
    allowlist: createAllowlist(FAMILY),
    db,
    config: { environment: 'test', family: FAMILY },
    appDir,
    log: () => {}
  });
  const server = app.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, db, dir,
    async close() { await new Promise((r) => server.close(r)); db.close(); },
    async req(path, { method = 'GET', token = null, body = null } = {}) {
      const headers = {};
      if (token) headers[ACCESS_JWT_HEADER] = token;
      if (body) headers['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* static assets are not JSON */ }
      return { status: res.status, json, text, headers: res.headers };
    }
  };
}

const row = (id, extra = {}) => ({
  session_id: id, start_time: '2026-08-01T07:00:00', date: '2026-08-01',
  protocol: 'paced-daily', analysis_version: 'v1', device: 'CorSense',
  rmssd: 26.2, mean_hr: 61.6, ...extra
});
const beats = (n = 3) => ({
  rr: Array.from({ length: n }, (_, i) => 900 + i), t: Array.from({ length: n }, (_, i) => i + 1),
  flags: Array.from({ length: n }, () => 'ok'), pacerCycle: Array.from({ length: n }, () => 0)
});

// ---------------------------------------------------------------------------------------

test('auth is on the router: every /api path refuses an unauthenticated request', async (t) => {
  const s = await startServer();
  t.after(() => s.close());

  for (const p of ['/api/me', '/api/sessions', '/api/sessions/x/beats', '/api/nonexistent']) {
    const res = await s.req(p);
    assert.equal(res.status, 401, `${p} was not protected`);
    assert.equal(res.json.error, 'unauthenticated');
  }
  // Including for a route that does not exist — a 404 before auth would enumerate the API.
  const put = await s.req('/api/sessions/x', { method: 'PUT', body: { row: row('x') } });
  assert.equal(put.status, 401);
});

test('the forgeable convenience header alone gets nothing', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await fetch(`${s.base}/api/me`, {
    headers: { 'cf-access-authenticated-user-email': 'alice@example.com' }
  });
  assert.equal(res.status, 401);
});

test('a valid token for someone not in family.json is 403, not 401', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('stranger@example.com', 'sub-stranger') });
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'not_allowlisted');
});

test('/api/me identifies the caller and creates their user row', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('bob@example.com', 'sub-bob') });
  assert.equal(res.status, 200);
  assert.equal(res.json.sub, 'sub-bob');
  assert.equal(res.json.display_name, 'Bob');
  assert.equal(res.json.session_count, 0);
});

test('a session round-trips, and re-uploading it is idempotent', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await tokenFor('alice@example.com', 'sub-alice');

  const first = await s.req('/api/sessions/s1', { method: 'PUT', token, body: { row: row('s1'), beats: beats() } });
  assert.equal(first.status, 201);

  const again = await s.req('/api/sessions/s1', { method: 'PUT', token, body: { row: row('s1'), beats: beats() } });
  assert.equal(again.status, 200);
  assert.equal(again.json.status, 'identical');

  const list = await s.req('/api/sessions', { token });
  assert.equal(list.json.sessions.length, 1);
  assert.equal(list.json.sessions[0].rmssd, 26.2);

  const got = await s.req('/api/sessions/s1/beats', { token });
  assert.deepEqual(got.json.beats.rr, beats().rr);
});

test('a different body under an existing id is 409 and does not overwrite', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await tokenFor('alice@example.com', 'sub-alice');
  await s.req('/api/sessions/s1', { method: 'PUT', token, body: { row: row('s1', { rmssd: 26.2 }), beats: beats() } });

  const clash = await s.req('/api/sessions/s1', { method: 'PUT', token, body: { row: row('s1', { rmssd: 99 }), beats: beats() } });
  assert.equal(clash.status, 409);
  assert.equal(clash.json.error, 'conflict');

  const list = await s.req('/api/sessions', { token });
  assert.equal(list.json.sessions[0].rmssd, 26.2, 'the stored session must be untouched');
});

test('THE IDOR: one family member cannot read another member\'s beats', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const alice = await tokenFor('alice@example.com', 'sub-alice');
  const nat = await tokenFor('bob@example.com', 'sub-bob');

  await s.req('/api/sessions/shared-id', { method: 'PUT', token: alice, body: { row: row('shared-id'), beats: beats() } });

  // Session ids are timestamped and enumerable, so knowing the id is the realistic case.
  const peek = await s.req('/api/sessions/shared-id/beats', { token: nat });
  assert.equal(peek.status, 404, 'must be 404, not 403 — a 403 would confirm the id exists');
  assert.equal((await s.req('/api/sessions', { token: nat })).json.sessions.length, 0);

  // And Bob writing the same id creates her own record rather than colliding.
  const hers = await s.req('/api/sessions/shared-id', { method: 'PUT', token: nat, body: { row: row('shared-id', { rmssd: 55 }), beats: beats(5) } });
  assert.equal(hers.status, 201);
  assert.equal((await s.req('/api/sessions', { token: alice })).json.sessions[0].rmssd, 26.2);
});

test('a sub in the request body cannot redirect the write', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const nat = await tokenFor('bob@example.com', 'sub-bob');
  await s.req('/api/sessions/s1', {
    method: 'PUT', token: nat, body: { row: row('s1', { sub: 'sub-alice' }), beats: beats() }
  });
  const alice = await tokenFor('alice@example.com', 'sub-alice');
  assert.equal((await s.req('/api/sessions', { token: alice })).json.sessions.length, 0);
  assert.equal((await s.req('/api/sessions', { token: nat })).json.sessions.length, 1);
});

test('malformed input is rejected clearly, not stored', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await tokenFor('alice@example.com', 'sub-alice');

  assert.equal((await s.req('/api/sessions/s1', { method: 'PUT', token, body: { beats: beats() } })).status, 400);
  // An id in the URL that disagrees with the body is a confused client, not something to guess at.
  assert.equal((await s.req('/api/sessions/s1', { method: 'PUT', token, body: { row: row('other') } })).status, 400);

  const bad = await fetch(`${s.base}/api/sessions/s1`, {
    method: 'PUT', headers: { [ACCESS_JWT_HEADER]: token, 'content-type': 'application/json' }, body: '{not json'
  });
  assert.equal(bad.status, 400);
  assert.equal((await s.req('/api/sessions', { token })).json.sessions.length, 0);
});

test('since filters the list', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await tokenFor('alice@example.com', 'sub-alice');
  for (const [id, when] of [['a', '2026-08-01T07:00:00'], ['b', '2026-08-05T07:00:00']]) {
    await s.req(`/api/sessions/${id}`, { method: 'PUT', token, body: { row: row(id, { start_time: when }) } });
  }
  const res = await s.req('/api/sessions?since=2026-08-03T00:00:00', { token });
  assert.deepEqual(res.json.sessions.map((r) => r.session_id), ['b']);
});

test('/healthz needs no token and discloses nothing', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json).sort(), ['environment', 'ok']);
});

test('responses are marked no-store — a medical record must not be cached by anything', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('alice@example.com', 'sub-alice') });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

test('static serving cannot be walked out of', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hrv-app-'));
  mkdirSync(join(dir, 'js'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<h1>hrv</h1>');
  writeFileSync(join(dir, 'js', 'main.js'), 'export const x = 1;');
  const s = await startServer({ appDir: dir });
  t.after(() => s.close());

  assert.match((await s.req('/')).text, /hrv/);
  assert.equal((await s.req('/js/main.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');

  for (const evil of ['/../../etc/passwd', '/js/../../../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd']) {
    const res = await s.req(evil);
    assert.ok(res.status === 403 || res.status === 404, `${evil} returned ${res.status}`);
    assert.ok(!/root:/.test(res.text), `${evil} leaked a file`);
  }
});

test('an oversized body is refused rather than buffered', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await tokenFor('alice@example.com', 'sub-alice');
  // A small server has little memory and often no swap; an unbounded body is a way to kill it.
  const huge = { row: row('s1'), beats: { rr: new Array(900_000).fill(1234.5678) } };
  const res = await fetch(`${s.base}/api/sessions/s1`, {
    method: 'PUT',
    headers: { [ACCESS_JWT_HEADER]: token, 'content-type': 'application/json' },
    body: JSON.stringify(huge)
  }).catch(() => ({ status: 413 }));
  assert.ok(res.status === 413 || res.status === 400, `expected refusal, got ${res.status}`);
});

test('logs carry no identifying or clinical detail', async (t) => {
  const lines = [];
  const dir = mkdtempSync(join(tmpdir(), 'hrv-log-'));
  const db = openDatabase(join(dir, 'hrv.db'));
  const app = createApp({
    verifier: createAccessVerifier({ teamDomain: 'acme', aud: AUD, keySet }),
    allowlist: createAllowlist(FAMILY), db,
    config: { environment: 'test', family: FAMILY },
    log: (e) => lines.push(JSON.stringify(e))
  });
  const server = app.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => server.close(r)); db.close(); });

  const port = server.address().port;
  await fetch(`http://127.0.0.1:${port}/api/sessions/s1`, {
    method: 'PUT',
    headers: { [ACCESS_JWT_HEADER]: await tokenFor('alice@example.com', 'sub-alice'), 'content-type': 'application/json' },
    body: JSON.stringify({ row: row('s1', { rmssd: 26.2 }), beats: beats() })
  });

  const all = lines.join('\n');
  assert.ok(all.length > 0, 'something should have been logged');
  // A log of request bodies would be a second unencrypted copy of a medical record on disk,
  // outside whatever backs the database up. Assert that it never happens.
  for (const leak of ['alice@example.com', 'sub-alice', '26.2', '900', 'CorSense', 'eyJ']) {
    assert.ok(!all.includes(leak), `log leaked ${leak}: ${all}`);
  }
  assert.match(all, /"status":201/);
});

test('a 403 says which account was refused, so the app can be specific', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('stranger@example.com', 'sub-x') });
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'not_allowlisted');
  // The caller's OWN address, and only after Cloudflare authenticated them. It is the one fact
  // needed to act on the refusal, and its absence is what made the first real login confusing.
  assert.equal(res.json.signed_in_as, 'stranger@example.com');
});

test('a 401 does NOT echo an address back, since nothing was authenticated', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  const res = await s.req('/api/me');
  assert.equal(res.status, 401);
  assert.equal(res.json.signed_in_as, undefined);
});

// ---------------------------------------------------------------------------------------
// Guest mode: usable trainer, no record on this machine
// ---------------------------------------------------------------------------------------

async function startWithGuests() {
  const dir = mkdtempSync(join(tmpdir(), 'hrv-guest-'));
  const db = openDatabase(join(dir, 'hrv.db'));
  const app = createApp({
    verifier: createAccessVerifier({ teamDomain: 'acme', aud: AUD, keySet }),
    allowlist: createAllowlist(FAMILY, { allowGuests: true }),
    db, config: { environment: 'test', family: FAMILY }, log: () => {}
  });
  const server = app.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    db,
    close: async () => { await new Promise((r) => server.close(r)); db.close(); },
    req: async (path, { method = 'GET', token = null, body = null } = {}) => {
      const headers = {};
      if (token) headers[ACCESS_JWT_HEADER] = token;
      if (body) headers['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, json };
    }
  };
}

test('with guests off, a stranger is refused entirely — the default', async (t) => {
  const s = await startServer();          // allowGuests defaults to false
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('stranger@example.com', 'sub-str') });
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'not_allowlisted');
});

test('a guest gets in, is told plainly that nothing is kept, and has no subject', async (t) => {
  const s = await startWithGuests();
  t.after(() => s.close());
  const res = await s.req('/api/me', { token: await tokenFor('stranger@example.com', 'sub-str') });
  assert.equal(res.status, 200);
  assert.equal(res.json.role, 'guest');
  assert.equal(res.json.sub, null, 'a guest must not be handed a subject to sync against');
  assert.match(res.json.message, /gone when the tab closes/);
});

test('a guest cannot reach any storage route, in either direction', async (t) => {
  const s = await startWithGuests();
  t.after(() => s.close());
  const guest = await tokenFor('stranger@example.com', 'sub-str');

  for (const [method, path] of [
    ['GET', '/api/sessions'], ['GET', '/api/sessions/x/beats'], ['PUT', '/api/sessions/x']
  ]) {
    const res = await s.req(path, { method, token: guest, body: method === 'PUT' ? { row: row('x') } : null });
    assert.equal(res.status, 403, `${method} ${path} was not refused`);
    assert.equal(res.json.error, 'guest_ephemeral');
  }
});

test('a guest leaves no trace at all — no user row, no session, nothing to fill a disk with', async (t) => {
  const s = await startWithGuests();
  t.after(() => s.close());

  // Many different guests, each hitting the one route they can reach.
  for (let i = 0; i < 25; i++) {
    await s.req('/api/me', { token: await tokenFor(`guest${i}@example.com`, `sub-g${i}`) });
    await s.req('/api/sessions/s', { method: 'PUT', token: await tokenFor(`guest${i}@example.com`, `sub-g${i}`), body: { row: row('s') } });
  }
  const raw = s.db.unsafeRawHandleForMigrationsOnly;
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'guests must not create user rows');
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM beats').get().n, 0);
});

test('guest mode does not weaken members: they still get their own record', async (t) => {
  const s = await startWithGuests();
  t.after(() => s.close());
  const alice = await tokenFor('alice@example.com', 'sub-alice');

  const me = await s.req('/api/me', { token: alice });
  assert.equal(me.json.role, 'member');
  assert.equal(me.json.sub, 'sub-alice');
  assert.equal((await s.req('/api/sessions/s1', { method: 'PUT', token: alice, body: { row: row('s1'), beats: beats() } })).status, 201);

  // And a guest still cannot see it, even knowing the id.
  const guest = await tokenFor('stranger@example.com', 'sub-str');
  assert.equal((await s.req('/api/sessions/s1/beats', { token: guest })).status, 403);
  assert.equal((await s.req('/api/sessions', { token: guest })).status, 403);
});

test('a guest whose address is later added becomes a member with no migration', async (t) => {
  // The realistic path: someone tries it as a guest, likes it, gets added to family.json.
  const s = await startWithGuests();
  t.after(() => s.close());
  const token = await tokenFor('newcomer@example.com', 'sub-new');
  assert.equal((await s.req('/api/me', { token })).json.role, 'guest');

  const widened = createAllowlist([...FAMILY, { email: 'newcomer@example.com' }], { allowGuests: true });
  assert.equal(widened.roleFor({ sub: 'sub-new', email: 'newcomer@example.com' }), 'member');
});
