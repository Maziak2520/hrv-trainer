// Guest mode.
//
// A guest is someone Cloudflare Access let in who is not in family.json. The server gives them one
// route and nothing else: `role: "guest"` from GET /api/me, 403 `guest_ephemeral` everywhere else.
// The browser half has to match that with a store that keeps nothing, and the properties worth
// testing are all negative ones — no database, no queue, no retry, no silence.
//
// The important test in this file is the indexedDB tripwire. Every other property here can be
// satisfied by code that also, quietly, opens a database on the way past: `useIdentity` creates one
// merely by opening it, and an empty database on a shared family laptop is exactly the leftover
// guest mode exists to avoid. So the global is replaced with an object whose every method fails the
// test, and the whole guest path is driven through it.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEphemeralStore, accessModeFor, shouldWarnBeforeUnload, isGuestRefusal,
  STORE_EPHEMERAL, STORE_PERSISTENT, ROLE_GUEST, ROLE_MEMBER, GUEST_ERROR, GUEST_FALLBACK_MESSAGE
} from '../app/js/guest.js';
import {
  useEphemeralStore, isEphemeral, currentDbName, EPHEMERAL_VERDICT,
  saveSession, listSessions, getBeats, deleteSession, getSetting, setSetting,
  getSyncRecord, setSyncRecord, listSyncRecords, syncStoreAdapter,
  useIdentity, openDb, clearDeviceData, pendingClaim, claimLocalStore, exportToDataFolder,
  fileSystemAccessSupported, sessionsToCsv, beatsToCsv, SESSION_COLUMNS
} from '../app/js/store.js';
import {
  classifyResponse, isFatal, isRetryable, createTransport, SyncClient, SYNC_STATE
} from '../app/js/sync.js';
import { makeSessionId } from '../app/js/session.js';
import { SYNC } from '../app/js/config.js';

// ---------------------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------------------

/**
 * An indexedDB that cannot be used without being noticed.
 *
 * Installed for the whole file. Nothing in guest mode may reach it, so any recorded touch is a
 * failure — and it is installed globally rather than per test so a stray call from an unexpected
 * place is caught too.
 */
const idbTouches = [];
globalThis.indexedDB = new Proxy({}, {
  get(_target, prop) {
    return (...args) => {
      idbTouches.push({ method: String(prop), args });
      throw new Error(`guest mode touched indexedDB.${String(prop)}`);
    };
  }
});

function assertNoIndexedDb(message = 'a guest must never touch IndexedDB') {
  assert.deepEqual(idbTouches.map((t) => t.method), [], `${message} (touched: ${idbTouches.map((t) => t.method).join(', ')})`);
}

function row(id, extra = {}) {
  return {
    session_id: id, date: '2026-08-01', start_time: `2026-08-01T07:00:00`,
    protocol: 'paced-daily', rmssd: 42, ...extra
  };
}

function beats() {
  return { rr: [1000, 990, 1010], t: [0, 1, 2], flags: [0, 0, 1], pacerPhase: [0, 1, 2], pacerCycle: [0, 0, 1] };
}

/** A Response-alike, matching the one in sync.test.js. */
function fakeResponse({ status = 200, contentType = 'application/json', body = {} } = {}) {
  return {
    status,
    redirected: false,
    type: 'basic',
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    json: async () => body
  };
}

/** Exactly what the server sends a guest from every route but /api/me. */
function guestRefusal() {
  return fakeResponse({
    status: 403,
    body: {
      error: GUEST_ERROR,
      role: ROLE_GUEST,
      message: 'Guests have no record on this server. Nothing is stored and nothing can be read.'
    }
  });
}

const meAsGuest = {
  kind: 'ok',
  status: 200,
  data: {
    role: ROLE_GUEST, sub: null, email: 'stranger@example.com', display_name: null,
    environment: 'production',
    message: 'Guest. Nothing you record is saved anywhere but this browser tab.'
  }
};

const meAsMember = {
  kind: 'ok',
  status: 200,
  data: {
    role: ROLE_MEMBER, sub: 'sub-alice', email: 'alice@example.com', display_name: 'Alice',
    environment: 'production', session_count: 12
  }
};

// ---------------------------------------------------------------------------------------
// The ephemeral store itself
// ---------------------------------------------------------------------------------------

test('the ephemeral store keeps what was recorded and hands it back in order', async () => {
  const store = createEphemeralStore();
  const early = '20260801-070000-paced-daily-aaaa';
  const late = '20260801-190000-wind-down-bbbb';

  assert.equal(await store.saveSession(row(late, { start_time: '2026-08-01T19:00:00', protocol: 'wind-down' }), beats()), late);
  assert.equal(await store.saveSession(row(early), beats()), early);

  const rows = await store.listSessions();
  assert.deepEqual(rows.map((r) => r.session_id), [early, late], 'sorted by start_time, as IndexedDB is');
  assert.equal(store.sessionCount(), 2);

  const kept = await store.getBeats(early);
  assert.equal(kept.session_id, early, 'the beats record carries its own id, as the stored one does');
  assert.deepEqual(kept.rr, [1000, 990, 1010]);
  assert.deepEqual(kept.flags, [0, 0, 1]);

  assert.deepEqual((await store.listSessions({ protocol: 'wind-down' })).map((r) => r.session_id), [late]);

  await store.deleteSession(late);
  assert.equal(store.sessionCount(), 1);
  assert.equal(await store.getBeats(late), undefined, 'the beats go with the session');

  assert.equal(await store.getSetting('nothing-set-yet', 'fallback'), 'fallback');
  await store.setSetting('lastProtocol', 'paced-daily');
  assert.equal(await store.getSetting('lastProtocol'), 'paced-daily');

  assertNoIndexedDb();
});

test('two ephemeral stores never share state', async () => {
  // Two tabs are two stores and neither is the other's history. A module-level Map shared between
  // instances would put one guest's session in front of the next person to open the app.
  const a = createEphemeralStore();
  const b = createEphemeralStore();

  await a.saveSession(row('20260801-070000-paced-daily-aaaa'), beats());
  await a.setSetting('shared?', 'no');

  assert.equal(a.sessionCount(), 1);
  assert.equal(b.sessionCount(), 0);
  assert.deepEqual(await b.listSessions(), []);
  assert.equal(await b.getBeats('20260801-070000-paced-daily-aaaa'), undefined);
  assert.equal(await b.getSetting('shared?'), null);
  assert.equal(b.needsExportWarning(), false, 'and one store\'s unexported session is not the other\'s problem');

  assertNoIndexedDb();
});

test('a saved session cannot be changed by mutating what was handed in', async () => {
  // IndexedDB structured-clones on the way in, so the recorder going on to mutate its own arrays
  // cannot alter a session already saved. The in-memory store has to behave the same or the two
  // stores would disagree about what "saved" means.
  const store = createEphemeralStore();
  const id = '20260801-070000-paced-daily-aaaa';
  const summary = row(id);
  const b = beats();

  await store.saveSession(summary, b);
  summary.rmssd = 999;
  b.rr.push(1234);

  const [stored] = await store.listSessions();
  assert.equal(stored.rmssd, 42);
  assert.equal((await store.getBeats(id)).rr.length, 3);
});

// ---------------------------------------------------------------------------------------
// No IndexedDB. The point of the whole mode.
// ---------------------------------------------------------------------------------------

test('the whole guest path runs without touching IndexedDB', async () => {
  const store = createEphemeralStore();
  useEphemeralStore(store);
  try {
    assert.equal(isEphemeral(), true);
    // Not a database with another name. No database, so nothing to name.
    assert.equal(currentDbName(), null);

    const id = '20260801-070000-paced-daily-aaaa';

    // Everything the session screen, the results screen and history call, through the same module
    // exports a member's app uses. None of them may reach the global above.
    await saveSession(row(id), beats());
    assert.deepEqual((await listSessions()).map((r) => r.session_id), [id]);
    assert.deepEqual((await getBeats(id)).rr, [1000, 990, 1010]);
    assert.equal(await getSyncRecord(id), undefined);
    assert.deepEqual(await listSyncRecords(), new Map(), 'history asks for these; an empty Map is the answer');
    await setSetting('k', 'v');
    assert.equal(await getSetting('k'), 'v');
    assert.equal(fileSystemAccessSupported(), false, 'the folder export stays members-only');
    await deleteSession(id);
    assert.deepEqual(await listSessions(), []);

    // And the functions that could only mean a database refuse rather than quietly making one.
    // `useIdentity` is the dangerous one: opening a database is how you create it.
    await assert.rejects(() => useIdentity({ sub: 'sub-guest' }), /guest mode/);
    assert.throws(() => openDb(), /guest mode/);
    await assert.rejects(() => clearDeviceData('hrv-local'), /guest mode/);
    await assert.rejects(() => claimLocalStore(), /guest mode/);
    await assert.rejects(() => exportToDataFolder(), /guest mode/);
    assert.equal(await pendingClaim(), null, 'there is no pre-login store to claim in this mode');

    assertNoIndexedDb();
  } finally {
    useEphemeralStore(null);
  }
});

test('a member is completely unaffected: the persistent path is still the one installed', () => {
  useEphemeralStore(null);
  assert.equal(isEphemeral(), false);
  assert.equal(currentDbName(), 'hrv-local', 'the default is still the pre-login database');

  // The adapter the sync client is built from is the real one again, with all six functions.
  const adapter = syncStoreAdapter();
  assert.deepEqual(Object.keys(adapter).sort(),
    ['getBeats', 'getSyncRecord', 'listSessions', 'listSyncRecords', 'saveSession', 'setSyncRecord']);
  for (const fn of Object.values(adapter)) assert.equal(typeof fn, 'function');

  assertNoIndexedDb('and nothing above needed to open a database to prove it');
});

// ---------------------------------------------------------------------------------------
// Which store the shell installs
// ---------------------------------------------------------------------------------------

test('a guest verdict selects the ephemeral store and a member verdict the persistent one', () => {
  const guest = accessModeFor(meAsGuest);
  assert.equal(guest.role, ROLE_GUEST);
  assert.equal(guest.store, STORE_EPHEMERAL);
  assert.equal(guest.useIdentity, false, 'useIdentity() would create a database');
  assert.equal(guest.mayStartSync, false);
  assert.equal(guest.identity, null, 'a guest has no subject, so there is no identity to open');
  assert.equal(guest.email, 'stranger@example.com');
  assert.match(guest.message, /saved anywhere but this browser tab/);

  const member = accessModeFor(meAsMember);
  assert.equal(member.role, ROLE_MEMBER);
  assert.equal(member.store, STORE_PERSISTENT);
  assert.equal(member.useIdentity, true);
  assert.equal(member.mayStartSync, true);
  assert.equal(member.identity.sub, 'sub-alice');

  // The server's message is used when it sends one, and there is a floor under it when it does not:
  // a guest banner with an empty sentence in it would be worse than a slightly different one.
  assert.equal(accessModeFor({ kind: 'ok', data: { role: ROLE_GUEST } }).message, GUEST_FALLBACK_MESSAGE);
});

test('the not-allowlisted dead end still behaves exactly as it did', () => {
  // Guests are opt-in on the server. With HRV_ALLOW_GUESTS unset, a non-member gets this instead,
  // and it must remain a dead end that opens no storage at all.
  const refused = accessModeFor({
    kind: 'forbidden',
    status: 403,
    data: { error: 'not_allowlisted', message: 'not on this application\'s allowlist', signed_in_as: 'stranger@example.com' }
  });
  assert.equal(refused.role, 'refused');
  assert.equal(refused.store, null, 'an account that can never own a record must not create one');
  assert.equal(refused.useIdentity, false);
  assert.equal(refused.mayStartSync, false);
  assert.equal(refused.refusal.signedInAs, 'stranger@example.com');
  assert.match(refused.refusal.message, /allowlist/);
});

test('offline, expired and half-deployed all still end in the local-only app', () => {
  for (const verdict of [
    null,
    { kind: 'network-error', status: 0 },
    { kind: 'needs-login', status: 200 },
    { kind: 'unauthenticated', status: 401 },
    { kind: 'server-error', status: 503 },
    { kind: 'ok', status: 200, data: {} }           // a server that answered with no subject
  ]) {
    const mode = accessModeFor(verdict);
    assert.equal(mode.role, 'anonymous', `${verdict?.kind ?? 'null'} must not be read as guest`);
    assert.equal(mode.store, STORE_PERSISTENT, 'a breathing trainer has to work on a train');
    assert.equal(mode.identity, null);
  }
});

// ---------------------------------------------------------------------------------------
// No queue, ever
// ---------------------------------------------------------------------------------------

test('a guest has no sync store to build a client on, and cannot enqueue anything', async () => {
  const store = createEphemeralStore();
  useEphemeralStore(store);
  try {
    // Not an adapter that fails politely: no adapter. A client constructed for a guest could only
    // ever produce 403s, and the bug worth catching is that it was constructed at all.
    assert.throws(() => syncStoreAdapter(), /guest mode/);

    // And the store refuses the one write a queue is made of, whoever calls it.
    await assert.rejects(() => setSyncRecord('20260801-070000-paced-daily-aaaa', { status: 'synced' }), /no sync queue/);
    await assert.rejects(() => store.setSyncRecord('x', { status: 'synced' }), /no sync queue/);
    assert.deepEqual(await store.listSyncRecords(), new Map());

    assertNoIndexedDb();
  } finally {
    useEphemeralStore(null);
  }
});

test('a sync client pointed at a guest store halts on the first refusal and writes nothing', async () => {
  // Belt and braces: the shell does not start a client for a guest, so this is what would happen if
  // some later change did. It must stop at the listing, never reach a write, and never ask anyone to
  // sign in again — they are signed in; that is how they got here.
  const store = createEphemeralStore();
  await store.saveSession(row('20260801-070000-paced-daily-aaaa'), beats());

  let calls = 0;
  const client = new SyncClient({
    transport: createTransport({
      fetchImpl: async () => { calls++; return guestRefusal(); }
    }),
    store,
    now: () => 1_000_000,
    sleep: async () => { throw new Error('a guest refusal must never be waited on and retried'); },
    rand: () => 0,
    config: { ...SYNC, maxRetries: 3 }
  });

  await client.syncNow();

  assert.equal(calls, 1, 'attempted exactly once');
  assert.equal(client.state, SYNC_STATE.BLOCKED);
  assert.notEqual(client.state, SYNC_STATE.NEEDS_LOGIN, 'a guest is signed in; asking them to sign in again is a loop');
  assert.equal(client.halted, true);
  assert.equal(store.sessionCount(), 1, 'the session recorded in this tab is untouched');
  assert.deepEqual(await store.listSyncRecords(), new Map(), 'and nothing was enqueued');

  // Halted means halted.
  await client.syncNow();
  assert.equal(calls, 1);

  assertNoIndexedDb();
});

test('a guest_ephemeral 403 is terminal, never retried and never a login prompt', async () => {
  const verdict = classifyResponse(guestRefusal());
  assert.equal(verdict.kind, 'forbidden');
  assert.equal(isRetryable(verdict.kind), false, 'nothing about waiting turns a guest into a member');
  assert.equal(isFatal(verdict.kind), true);
  assert.notEqual(verdict.kind, 'needs-login');

  // And the body is carried through, so the UI can tell "you are a guest" from "you are not on the
  // list" — two 403s that mean opposite things about whether the app is usable.
  const api = createTransport({ apiBase: '/api', fetchImpl: async () => guestRefusal() });
  const answered = await api.listSessions();
  assert.equal(answered.kind, 'forbidden');
  assert.equal(answered.data.error, GUEST_ERROR);
  assert.equal(isGuestRefusal(answered), true);

  const notAllowlisted = await createTransport({
    apiBase: '/api',
    fetchImpl: async () => fakeResponse({ status: 403, body: { error: 'not_allowlisted' } })
  }).listSessions();
  assert.equal(isGuestRefusal(notAllowlisted), false);
  assert.equal(isGuestRefusal({ status: 200, data: { error: GUEST_ERROR } }), false, 'the status has to agree too');
});

// ---------------------------------------------------------------------------------------
// Closing the tab
// ---------------------------------------------------------------------------------------

test('the beforeunload condition fires only when something would be lost', async () => {
  assert.equal(shouldWarnBeforeUnload({ sessionCount: 0, unexportedCount: 0 }), false);
  assert.equal(shouldWarnBeforeUnload({ sessionCount: 2, unexportedCount: 1 }), true);
  assert.equal(shouldWarnBeforeUnload({ sessionCount: 2, unexportedCount: 0 }), false);
  assert.equal(shouldWarnBeforeUnload(), false, 'a missing argument must not manufacture a warning');

  const store = createEphemeralStore({ now: () => 1_000_000 });
  const first = '20260801-070000-paced-daily-aaaa';
  const second = '20260801-190000-wind-down-bbbb';

  // Nothing recorded: no dialog. A warning on an empty tab teaches people to dismiss it unread.
  assert.equal(store.needsExportWarning(), false);
  assert.equal(store.lastExportAt(), null);

  await store.saveSession(row(first), beats());
  assert.equal(store.needsExportWarning(), true);
  assert.deepEqual(store.unexportedIds(), [first]);

  assert.equal(store.markExported([first]), 1);
  assert.equal(store.needsExportWarning(), false, 'after an export the warning would just be nagging');
  assert.equal(store.exportedCount(), 1);
  assert.equal(store.lastExportAt(), 1_000_000);
  assert.equal(store.markExported([first]), 0, 'marking twice is not a second export');

  // A second session after the download is unexported again, which is the case a single
  // "has exported" boolean would get wrong.
  await store.saveSession(row(second, { start_time: '2026-08-01T19:00:00' }), beats());
  assert.equal(store.needsExportWarning(), true);
  assert.deepEqual(store.unexportedIds(), [second]);

  // Marking everything, the way the download button does.
  assert.equal(store.markExported(), 1);
  assert.equal(store.needsExportWarning(), false);

  // Deleting the only unexported session removes the reason to warn: nothing is at risk.
  await store.saveSession(row('20260801-200000-quick-reset-cccc', { start_time: '2026-08-01T20:00:00' }), beats());
  assert.equal(store.needsExportWarning(), true);
  await store.deleteSession('20260801-200000-quick-reset-cccc');
  assert.equal(store.needsExportWarning(), false);

  assertNoIndexedDb();
});

test('the store announces every change, so the banner and the chip cannot go stale', async () => {
  // The banner counts sessions and unexported sessions. A deletion moves both, so a store that only
  // announced saves would leave "1 not downloaded" on screen after the last one was deleted.
  const store = createEphemeralStore();
  const seen = [];
  store.events.addEventListener('changed', (e) => seen.push(e.detail.session_id));
  store.events.addEventListener('session-saved', (e) => seen.push(`saved:${e.detail.session_id}`));

  const id = '20260801-070000-paced-daily-aaaa';
  await store.saveSession(row(id), beats());
  await store.deleteSession(id);

  assert.deepEqual(seen, [`saved:${id}`, id, id], 'a save announces both names; a delete announces the change');
});

test('re-saving a session id marks it unexported again', async () => {
  // Overwriting a session that was already downloaded means the downloaded file is stale. The safe
  // reading is that there is something to lose again.
  const store = createEphemeralStore();
  const id = '20260801-070000-paced-daily-aaaa';
  await store.saveSession(row(id), beats());
  store.markExported();
  assert.equal(store.needsExportWarning(), false);

  await store.saveSession(row(id, { rmssd: 55 }), beats());
  assert.equal(store.needsExportWarning(), true);
});

// ---------------------------------------------------------------------------------------
// What the guest can actually keep
// ---------------------------------------------------------------------------------------

test('the CSV a guest downloads is the same file a member exports', async () => {
  const store = createEphemeralStore();
  useEphemeralStore(store);
  try {
    const id = '20260801-070000-paced-daily-aaaa';
    await saveSession(row(id, { rmssd: 41.5, notes: 'a note, with a comma' }), beats());

    const csv = sessionsToCsv(await listSessions());
    const lines = csv.trim().split('\n');
    assert.equal(lines[0], SESSION_COLUMNS.join(','), 'the same columns, in the same order');
    assert.equal(lines.length, 2);
    assert.ok(lines[1].startsWith(`${id},2026-08-01,`));
    assert.ok(lines[1].includes('"a note, with a comma"'), 'and quoted the same way');

    // The raw intervals too: this is the audit trail, and it is all a guest can take away.
    const raw = beatsToCsv(await getBeats(id));
    assert.equal(raw.trim().split('\n').length, 4, 'a header and one line per beat');
    assert.match(raw.split('\n')[1], /^0,0\.0000,1000\.000000,1024,0,/, 'including the tick count that proves provenance');

    assertNoIndexedDb();
  } finally {
    useEphemeralStore(null);
  }
});

test('a guest verdict says plainly that nothing may be uploaded', () => {
  // The account bar reads this, and the one thing it must not do is offer a hopeful "Sync off".
  assert.equal(EPHEMERAL_VERDICT.canSync, false);
  assert.equal(EPHEMERAL_VERDICT.refuse, false, 'nothing to refuse: there is no record here to protect');
  assert.equal(EPHEMERAL_VERDICT.status, 'guest');
  assert.match(EPHEMERAL_VERDICT.message, /closing it loses them/);
  assert.ok(Object.isFrozen(EPHEMERAL_VERDICT));
});

// ---------------------------------------------------------------------------------------
// Session ids are still session ids
// ---------------------------------------------------------------------------------------

test('a guest mints the same shape of session id as anyone else', () => {
  // No special-casing: the id is what names the CSV a guest downloads, so it still has to be
  // timestamped, sortable as a plain string, and unique within the second.
  const at = new Date('2026-08-01T07:03:29');
  const id = makeSessionId(at, 'paced-daily');
  assert.match(id, /^20260801-070329-paced-daily-[0-9abcdefghjkmnpqrstvwxyz]{4}$/);

  const earlier = makeSessionId(new Date('2026-07-31T23:59:59'), 'paced-daily');
  const later = makeSessionId(new Date('2026-08-01T07:03:30'), 'paced-daily');
  assert.ok(earlier < id && id < later, `${earlier} < ${id} < ${later}`);

  const ids = new Set();
  for (let i = 0; i < 500; i++) ids.add(makeSessionId(at, 'paced-daily'));
  assert.ok(ids.size > 400, `only ${ids.size} distinct ids from 500 draws in the same second`);
});
