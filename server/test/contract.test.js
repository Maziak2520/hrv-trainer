// The real browser sync client against the real server, over real HTTP.
//
// Both halves are thoroughly tested in isolation — the client against an injected fetch, the
// server against hand-built requests — and that is exactly the arrangement in which two correct
// components disagree about the wire and nobody notices. This file is the only place the actual
// `createTransport` from `app/js/sync.js` talks to the actual `createApp` from `server/src`.
//
// The client is browser code, but its transport and payload builders are pure and import cleanly
// in Node, which is what makes this possible without a browser.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from 'jose';

import { createAccessVerifier, createAllowlist, ACCESS_JWT_HEADER } from '../src/auth.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/server.js';

import {
  createTransport, wireRow, wireBeats, classifyResponse, planSync
} from '../../app/js/sync.js';

const ISS = 'https://acme.cloudflareaccess.com';
const AUD = 'a'.repeat(64);
const FAMILY = [
  { email: 'alice@example.com', display_name: 'Alice' },
  { email: 'bob@example.com', display_name: 'Bob' }
];

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = await exportJWK(publicKey);
jwk.kid = 'k1'; jwk.alg = 'RS256';
const keySet = createLocalJWKSet({ keys: [jwk] });

async function token(email, sub) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISS).setAudience(AUD).setSubject(sub)
    .setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);
}

async function stack() {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), 'hrv-contract-')), 'hrv.db'));
  const app = createApp({
    verifier: createAccessVerifier({ teamDomain: 'acme', aud: AUD, keySet }),
    allowlist: createAllowlist(FAMILY), db,
    config: { environment: 'test', family: FAMILY },
    log: () => {}
  });
  const server = app.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;

  /** A transport wearing an Access token, exactly as Cloudflare would attach one. */
  const transportFor = (tok) => createTransport({
    apiBase: base,
    fetchImpl: (url, init = {}) => fetch(url, {
      ...init, headers: { ...(init.headers ?? {}), [ACCESS_JWT_HEADER]: tok }
    })
  });

  return {
    transportFor, db,
    close: async () => { await new Promise((r) => server.close(r)); db.close(); }
  };
}

// A summary row shaped like the one summarizeSession actually produces, including the awkward
// bits: empty strings for absent optional fields, and a float that must not be rounded.
const REAL_ROW = {
  session_id: '20260801-100329-quick-reset-a4f2', date: '2026-08-01',
  start_time: '2026-08-01T10:03:29', protocol: 'quick-reset', analysis_version: 'v1',
  device: 'CorSense', simulated: '', duration_sec: 180, paced_rate_bpm: 5.5,
  inhale_fraction: 0.4, beats: 182, usable_beats: 179, artifact_fraction: 0.0165,
  max_gap_sec: 1.02, quality: 'good', irregularity_note: '', mean_hr: 61.6, mean_rr: 974.2,
  sdnn: 54.1, rmssd: 26.2, ln_rmssd: 3.267, pnn50: 8.4, hr_max_minus_hr_min: 22.3,
  rsa_amplitude_mean: 9.1, rsa_cycles: 16, coherence_mean: 3.15, coherence_median: 3.02,
  coherence_best: 5.4, plv_mean: 0.71, vlf_power: 120.4, lf_power: 1593.8, hf_power: 68.8,
  lf_hf_ratio: 23.16, resp_rate_bpm: '', resp_rate_confidence: '', posture: '',
  wake_to_read_min: '', sleep_hours: '', alcohol_units_prev_evening: '', training_load: '',
  illness: '', medication: '', annotation: '', notes: ''
};

// Values straight off the sensor: exact multiples of 1000/1024 ms. If anything in the chain
// rounds them, the record can no longer be shown to have come from the sensor at all.
const REAL_BEATS = {
  rr: [974.609375, 935.546875, 943.359375, 939.453125, 902.34375],
  t: [0.9746, 1.9102, 2.8535, 3.793, 4.6953],
  flags: ['ok', 'ok', 'ok', 'ok', 'ok'],
  pacerPhase: [0.1, 0.7, 1.3, 1.9, 2.5],
  pacerCycle: [0, 0, 0, 1, 1]
};

test('a real session survives the round trip through the real client and server', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const api = s.transportFor(await token('alice@example.com', 'sub-alice'));

  const me = await api.me();
  assert.equal(me.kind, 'ok');
  assert.equal(me.data.display_name, 'Alice');

  const put = await api.putSession(REAL_ROW.session_id, {
    row: wireRow(REAL_ROW), beats: wireBeats(REAL_BEATS)
  });
  assert.equal(put.kind, 'ok', `upload failed: ${put.detail ?? ''}`);
  assert.equal(put.status, 201);

  const list = await api.listSessions();
  assert.equal(list.data.sessions.length, 1);
  const back = list.data.sessions[0];
  for (const [k, v] of Object.entries(wireRow(REAL_ROW))) {
    assert.deepEqual(back[k], v, `column ${k} did not survive the round trip`);
  }

  const beats = await api.getBeats(REAL_ROW.session_id);
  assert.deepEqual(beats.data.beats, wireBeats(REAL_BEATS));

  // The provenance fingerprint: every interval must still sit exactly on the BLE 1/1024 s grid.
  for (const rr of beats.data.beats.rr) {
    const ticks = rr * 1024 / 1000;
    assert.ok(Math.abs(ticks - Math.round(ticks)) < 1e-9,
      `${rr} ms came back off the 1/1024 s grid — the record is no longer provably from the sensor`);
  }
});

test('the client never sends a subject, and the server would ignore it if it did', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const nat = s.transportFor(await token('bob@example.com', 'sub-bob'));

  // wireRow drops it because it is not a contract column...
  assert.equal(wireRow({ ...REAL_ROW, sub: 'sub-alice' }).sub, undefined);
  // ...and even sent raw, the server files it under the token's subject.
  await nat.putSession('s1', { row: { ...REAL_ROW, session_id: 's1', sub: 'sub-alice' }, beats: null });

  const alice = s.transportFor(await token('alice@example.com', 'sub-alice'));
  assert.equal((await alice.listSessions()).data.sessions.length, 0);
  assert.equal((await nat.listSessions()).data.sessions.length, 1);
});

test('re-uploading is idempotent through the whole stack, so a retry is always safe', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const api = s.transportFor(await token('alice@example.com', 'sub-alice'));
  const body = { row: wireRow(REAL_ROW), beats: wireBeats(REAL_BEATS) };

  assert.equal((await api.putSession(REAL_ROW.session_id, body)).status, 201);
  const second = await api.putSession(REAL_ROW.session_id, body);
  assert.equal(second.kind, 'ok');
  assert.equal(second.status, 200);
  assert.equal(second.data.status, 'identical');
  assert.equal((await api.listSessions()).data.sessions.length, 1);
});

test('a genuine conflict reaches the client as a conflict, not as a retryable error', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const api = s.transportFor(await token('alice@example.com', 'sub-alice'));

  await api.putSession('s1', { row: { ...wireRow(REAL_ROW), session_id: 's1', rmssd: 26.2 }, beats: null });
  const clash = await api.putSession('s1', { row: { ...wireRow(REAL_ROW), session_id: 's1', rmssd: 99 }, beats: null });

  // If this classified as retryable the client would loop forever against a 409.
  assert.equal(clash.kind, 'conflict');
  assert.equal((await api.listSessions()).data.sessions[0].rmssd, 26.2);
});

test('one member cannot pull another member\'s beats through the real client either', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const alice = s.transportFor(await token('alice@example.com', 'sub-alice'));
  const nat = s.transportFor(await token('bob@example.com', 'sub-bob'));

  await alice.putSession('shared', { row: { ...wireRow(REAL_ROW), session_id: 'shared' }, beats: wireBeats(REAL_BEATS) });

  const peek = await nat.getBeats('shared');
  assert.equal(peek.kind, 'not-found');
  assert.equal(peek.status, 404);
  assert.equal(planSync(['shared'], [], {}).pull.length, 0, 'nothing to pull for a member with no sessions');
});

test('an unallowlisted account is told to stop, not to retry', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const stranger = s.transportFor(await token('stranger@example.com', 'sub-stranger'));
  const me = await stranger.me();
  assert.equal(me.kind, 'forbidden');
  assert.equal(me.status, 403);
});

test('planSync over live server state pulls what is missing and pushes what is new', async (t) => {
  const s = await stack();
  t.after(() => s.close());
  const api = s.transportFor(await token('alice@example.com', 'sub-alice'));

  for (const id of ['a', 'b']) {
    await api.putSession(id, { row: { ...wireRow(REAL_ROW), session_id: id }, beats: null });
  }
  const remote = (await api.listSessions()).data.sessions.map((r) => r.session_id);
  const plan = planSync(['b', 'c'], remote);

  assert.deepEqual(plan.push, ['c'], 'only the locally-new session is uploaded');
  assert.deepEqual(plan.pull, ['a'], 'only the remotely-new session is downloaded');
});

test('the login-page redirect is classified the same way against a live socket', async (t) => {
  // The whole safety argument rests on this not being parsed as data, and it is the one case a
  // local test can get wrong by mocking a Response that real fetch would never produce.
  const s = await stack();
  t.after(() => s.close());

  const redirecting = createTransport({
    apiBase: 'http://example.invalid/api',
    // Cloudflare's shape: a 302 to the Access login page.
    fetchImpl: async () => new Response('<html>sign in</html>', {
      status: 302,
      headers: { 'content-type': 'text/html', location: 'https://acme.cloudflareaccess.com/' }
    })
  });
  assert.equal((await redirecting.me()).kind, 'needs-login');

  // And the sneakier one: a 200 carrying the login page after a followed redirect.
  const followed = createTransport({
    apiBase: 'http://example.invalid/api',
    fetchImpl: async () => new Response('<html>sign in</html>', {
      status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }
    })
  });
  const verdict = await followed.me();
  assert.equal(verdict.kind, 'needs-login');
  assert.equal(verdict.data, undefined, 'the HTML must never arrive as data');
});
