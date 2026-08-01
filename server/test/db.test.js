import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase, canonicalJson, contentHash, normaliseForHash } from '../src/db.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = () => join(mkdtempSync(join(tmpdir(), 'hrv-db-')), 'hrv.db');

const ALICE = 'google-oauth2|alice';
const BOB = 'google-oauth2|bob';

function row(id, extra = {}) {
  return {
    session_id: id, start_time: '2026-08-01T07:00:00', date: '2026-08-01',
    protocol: 'paced-daily', analysis_version: 'v1', device: 'CorSense',
    rmssd: 26.2, mean_hr: 61.6, ...extra
  };
}
const beats = (n = 3) => ({
  rr: Array.from({ length: n }, (_, i) => 900 + i),
  t: Array.from({ length: n }, (_, i) => i + 1),
  flags: Array.from({ length: n }, () => 'ok'),
  pacerCycle: Array.from({ length: n }, () => 0)
});

// ---------------------------------------------------------------------------------------
// The structural property: no unscoped access exists
// ---------------------------------------------------------------------------------------

test('every query against sessions or beats is scoped by sub, checked in the source', () => {
  // A source-level assertion on purpose. The review's finding was that per-user isolation must be
  // enforced BELOW the route rather than remembered in each one; this is what stops that guarantee
  // decaying the next time someone adds a statement in a hurry.
  const src = readFileSync(join(HERE, '..', 'src', 'db.js'), 'utf8');

  // Pull out the SQL actually handed to prepare(), rather than pattern-matching loose text.
  const prepared = [...src.matchAll(/\bprepare\(\s*(`[^`]*`|'[^']*'|"[^"]*")\s*\)/g)]
    .map((m) => m[1].slice(1, -1));
  assert.ok(prepared.length >= 8, `expected the prepared statements to be found, got ${prepared.length}`);

  const touching = prepared.filter((s) => /\b(sessions|beats)\b/i.test(s));
  assert.ok(touching.length >= 6, `expected several statements against sessions/beats, found ${touching.length}`);

  for (const s of touching) {
    assert.match(
      s, /\bsub\s*=\s*\?|\(\s*sub\s*,/,
      `a statement touching sessions/beats is not scoped by sub:\n${s.trim()}`
    );
  }

  // And nothing outside those tables' DDL may reference them without a scope either.
  const strays = [...src.matchAll(/\bFROM\s+(sessions|beats)\b[\s\S]{0,120}/gi)]
    .map((m) => m[0])
    .filter((s) => !/\bsub\s*=\s*\?/.test(s));
  assert.deepEqual(strays, [], `unscoped FROM found:\n${strays.join('\n---\n')}`);
});

test('the database handle exposes no way to read sessions without a subject', () => {
  const db = openDatabase(tmp());
  const surface = Object.keys(db);
  for (const forbidden of ['listSessions', 'getBeats', 'putSession', 'getSession', 'allSessions']) {
    assert.ok(!surface.includes(forbidden), `${forbidden} must only exist on a scoped handle`);
  }
  assert.deepEqual(
    surface.filter((k) => !k.startsWith('unsafe')).sort(),
    ['close', 'forSubject', 'snapshot', 'upsertUser']
  );
  db.close();
});

test('forSubject refuses an empty subject — what a service token would produce', () => {
  const db = openDatabase(tmp());
  for (const bad of ['', null, undefined, 0]) {
    assert.throws(() => db.forSubject(bad), /non-empty subject/);
  }
  db.close();
});

// ---------------------------------------------------------------------------------------
// Isolation between family members
// ---------------------------------------------------------------------------------------

test('one member cannot see or reach another member\'s sessions or beats', () => {
  const db = openDatabase(tmp());
  const alice = db.forSubject(ALICE);
  const bob = db.forSubject(BOB);

  alice.putSession(row('20260801-070000-paced-daily-x1'), beats());
  assert.equal(alice.count(), 1);
  assert.equal(bob.count(), 0);
  assert.deepEqual(bob.listSessions(), []);

  // The IDOR: Bob knows the id — they are timestamped and enumerable — and asks for the beats.
  assert.equal(bob.getBeats('20260801-070000-paced-daily-x1'), null);
  assert.notEqual(alice.getBeats('20260801-070000-paced-daily-x1'), null);
  db.close();
});

test('the same session id under two members is two separate records, not a collision', () => {
  const db = openDatabase(tmp());
  const id = '20260801-070000-paced-daily-x1';
  db.forSubject(ALICE).putSession(row(id, { rmssd: 20 }), beats(3));
  const bobResult = db.forSubject(BOB).putSession(row(id, { rmssd: 55 }), beats(4));

  assert.equal(bobResult.status, 'created', 'Bob must not get a conflict from Alice\'s id');
  assert.equal(db.forSubject(ALICE).listSessions()[0].rmssd, 20);
  assert.equal(db.forSubject(BOB).listSessions()[0].rmssd, 55);
  db.close();
});

test('a sub smuggled in the request body is ignored', () => {
  const db = openDatabase(tmp());
  db.forSubject(ALICE).putSession(row('s1', { sub: BOB }), beats());
  assert.equal(db.forSubject(BOB).count(), 0, 'the body must never choose the owner');
  assert.equal(db.forSubject(ALICE).count(), 1);
  assert.equal(db.forSubject(ALICE).listSessions()[0].sub, undefined, 'sub is not stored in the row');
  db.close();
});

// ---------------------------------------------------------------------------------------
// Append-only semantics
// ---------------------------------------------------------------------------------------

test('re-uploading the identical session is idempotent, not a conflict', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  assert.equal(a.putSession(row('s1'), beats()).status, 'created');
  assert.equal(a.putSession(row('s1'), beats()).status, 'identical');
  // Key order must not matter, or a retry from a different client would look like a conflict.
  const reordered = Object.fromEntries(Object.entries(row('s1')).reverse());
  assert.equal(a.putSession(reordered, beats()).status, 'identical');
  assert.equal(a.count(), 1);
  db.close();
});

test('a different body under an existing id is a conflict and changes nothing', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  a.putSession(row('s1', { rmssd: 26.2 }), beats());

  assert.equal(a.putSession(row('s1', { rmssd: 99.9 }), beats()).status, 'conflict');
  assert.equal(a.listSessions()[0].rmssd, 26.2, 'the stored session must be untouched');

  // Differing only in the beats is also a conflict — the raw record is the audit trail.
  assert.equal(a.putSession(row('s1'), beats(9)).status, 'conflict');
  assert.deepEqual(a.getBeats('s1').rr.length, 3);
  db.close();
});

test('there is no delete on a scoped handle', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  for (const k of ['delete', 'deleteSession', 'remove', 'clear', 'drop']) {
    assert.equal(typeof a[k], 'undefined', `${k} must not exist — sync is append-only`);
  }
  db.close();
});

// ---------------------------------------------------------------------------------------
// Queries and round-tripping
// ---------------------------------------------------------------------------------------

test('listSessions filters by since and returns rows in time order', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  a.putSession(row('s3', { start_time: '2026-08-03T07:00:00' }), null);
  a.putSession(row('s1', { start_time: '2026-08-01T07:00:00' }), null);
  a.putSession(row('s2', { start_time: '2026-08-02T07:00:00' }), null);

  assert.deepEqual(a.listSessions().map((r) => r.session_id), ['s1', 's2', 's3']);
  assert.deepEqual(
    a.listSessions({ since: '2026-08-02T00:00:00' }).map((r) => r.session_id),
    ['s2', 's3']
  );
  db.close();
});

test('beats round-trip exactly, including rr_ticks-grade precision', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  const precise = { rr: [974.609375, 935.546875], t: [0.9746, 1.9102], flags: ['ok', 'ok'], pacerCycle: [0, 0] };
  a.putSession(row('s1'), precise);
  // The provenance check depends on intervals landing exactly on the 1/1024 s grid, so storage
  // must not round them. This is the same mistake the CSV export made.
  assert.deepEqual(a.getBeats('s1'), precise);
  db.close();
});

test('a session with no beats is allowed and reports null rather than throwing', () => {
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);
  a.putSession(row('s1'), null);
  assert.equal(a.getBeats('s1'), null);
  assert.equal(a.count(), 1);
  db.close();
});

// ---------------------------------------------------------------------------------------
// Users, hashing, snapshot
// ---------------------------------------------------------------------------------------

test('upsertUser records first_seen once and moves last_seen', () => {
  let clock = '2026-08-01T00:00:00.000Z';
  const db = openDatabase(tmp(), { nowIso: () => clock });
  const first = db.upsertUser({ sub: ALICE, email: 'a@example.com', displayName: 'Alice' });
  clock = '2026-08-09T00:00:00.000Z';
  const later = db.upsertUser({ sub: ALICE, email: 'new@example.com' });

  assert.equal(later.first_seen, first.first_seen);
  assert.equal(later.last_seen, clock);
  assert.equal(later.email, 'new@example.com');
  assert.equal(later.display_name, 'Alice', 'an omitted display name must not erase the stored one');
  db.close();
});

test('a blank field and an absent field are the same session, not a conflict', () => {
  // The failure this prevents: two app versions describe the identical session slightly
  // differently -- one sends notes:"" , the other omits notes -- and the second upload is told it
  // conflicts with itself. A 409 must never be retried, so that session could never sync from
  // that device again. Adding or removing a column would trigger it fleet-wide.
  const db = openDatabase(tmp());
  const a = db.forSubject(ALICE);

  const verbose = row('s1', { notes: '', medication: '', resp_rate_bpm: '', illness: null });
  const terse = row('s1');
  assert.equal(a.putSession(verbose, beats()).status, 'created');
  assert.equal(a.putSession(terse, beats()).status, 'identical', 'blank vs absent must not conflict');

  // A column that did not exist when the session was first uploaded must not conflict either.
  assert.equal(a.putSession({ ...terse, some_future_column: '' }, beats()).status, 'identical');

  // But a real value still does conflict -- this must not have become permissive.
  assert.equal(a.putSession(row('s1', { notes: 'felt dizzy' }), beats()).status, 'conflict');
  assert.equal(a.putSession(row('s1', { rmssd: 99 }), beats()).status, 'conflict');
  db.close();
});

test('normaliseForHash strips only empties, and leaves arrays and zeroes alone', () => {
  assert.deepEqual(normaliseForHash({ a: 1, b: '', c: null, d: undefined, e: 0, f: false }),
    { a: 1, e: 0, f: false });
  // Zero is a measurement; blank is the absence of one. Conflating them would erase real data.
  assert.notDeepEqual(normaliseForHash({ artifact_fraction: 0 }), normaliseForHash({ artifact_fraction: '' }));
  // Beat arrays must survive untouched, including any zeroes in them.
  assert.deepEqual(normaliseForHash({ rr: [900, 0, 910] }).rr, [900, 0, 910]);
  assert.equal(normaliseForHash(null), null);
});

test('canonicalJson is order-independent and contentHash follows it', () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), canonicalJson({ a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.equal(contentHash({ x: 1, y: 2 }, null), contentHash({ y: 2, x: 1 }, null));
  assert.notEqual(contentHash({ x: 1 }, null), contentHash({ x: 2 }, null));
  assert.notEqual(contentHash({ x: 1 }, { rr: [1] }), contentHash({ x: 1 }, { rr: [2] }));
});

test('snapshot produces a readable database with the same contents', async () => {
  const path = tmp();
  const db = openDatabase(path);
  db.forSubject(ALICE).putSession(row('s1'), beats());
  const dest = `${path}.snapshot`;
  await db.snapshot(dest);
  db.close();

  // This is the backup primitive the deployment plan relies on. If it does not produce a
  // restorable file, the backup story is a belief rather than a backup.
  const restored = openDatabase(dest);
  assert.equal(restored.forSubject(ALICE).count(), 1);
  assert.deepEqual(restored.forSubject(ALICE).getBeats('s1').rr, beats().rr);
  restored.close();
});
