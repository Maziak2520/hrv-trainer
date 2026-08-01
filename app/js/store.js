// Persistence.
//
// IndexedDB is canonical: it is the only store the browser can write to reliably, and a
// session is safe the moment it lands there. The CSV files under data/ are an explicit export,
// written through a File System Access directory handle the user grants once. A browser cannot
// silently treat a file on disk as its source of truth, and claiming otherwise would be a lie
// about where the data actually is.
//
// The database is namespaced per identity, and that is not a nicety. This app used one fixed
// database called `hrv` with nothing in it scoping a row to a person. On a shared family laptop
// the second person to open the app saw the first person's entire clinical record, and once sync
// exists the queue would have PUT those sessions under the second person's subject -- permanently
// mis-attributing someone else's HRV, artifact rate and irregularity trend. Deriving the database
// name from the subject makes that structurally impossible rather than something four call sites
// have to remember.
//
// Three cases exist and all three are real:
//   - signed in            -> `hrv-u-<escaped sub>`
//   - never signed in yet  -> `hrv-local`, which can later be CLAIMED by an identity
//   - the legacy `hrv` db  -> migrated once into `hrv-local`, never deleted
//
// Claiming is deliberately an explicit user action rather than something that happens on first
// login. On a shared laptop, person A recording offline and person B signing in first is exactly
// the mis-attribution above, wearing a different hat.
//
// A fourth case was added with guest mode and it is not a database at all: `useEphemeralStore()`
// swaps the session functions below onto an in-memory store (see guest.js), and while one is
// installed every function here that would open, create or delete a database refuses instead. That
// is the only way "a guest leaves nothing behind" can be a property of this module rather than a
// rule four call sites have to remember -- and a differently-named database would not do, because
// it would still be sitting on a shared laptop tomorrow.

import { ANALYSIS_VERSION, STORAGE } from './config.js';

const DB_PREFIX = 'hrv';

/** Where sessions go before anyone has signed in, and on a device that is offline at first run. */
export const LOCAL_DB_NAME = `${DB_PREFIX}-local`;

/** The single fixed database used before this app had identities. Read once, then left alone. */
export const LEGACY_DB_NAME = 'hrv';

const DB_VERSION = 2;
const STORE_SESSIONS = 'sessions';
const STORE_BEATS = 'beats';
const STORE_SETTINGS = 'settings';
const STORE_SYNC = 'sync';

const SETTING_IDENTITY = 'identity';
const SETTING_CLAIMED_BY = 'claimedBy';
const SETTING_LEGACY_MIGRATED = 'legacyMigratedAt';

/**
 * Fired after a session has landed in IndexedDB, never before.
 *
 * The sync client listens here rather than being called from the session screen, so the ordering
 * "save first, queue second" is structural: there is no code path that can queue a session that
 * is not already durable, and no sync failure can delay or lose a measurement.
 */
export const storeEvents = new EventTarget();

// ---------------------------------------------------------------------------
// Identity -> database name. Pure, and tested as such.
// ---------------------------------------------------------------------------

/**
 * Escape an opaque subject into something safe to put in a database name.
 *
 * A `sub` is opaque: Cloudflare Access hands back a UUID today, but nothing in the contract says
 * it cannot contain a slash, a NUL, a right-to-left override or an emoji. Two properties matter,
 * and only the second is obvious:
 *
 *   1. the result is boring ASCII, so it cannot confuse a devtools listing or a log line;
 *   2. the mapping is INJECTIVE -- two different subjects can never produce the same name.
 *
 * A "replace anything unusual with an underscore" sanitiser fails (2) spectacularly: `a/b` and
 * `a:b` would collide, and a collision here means two people sharing one medical record. So this
 * is a reversible escape instead: alphanumerics pass through, everything else including the
 * escape character itself becomes `_<four hex digits of the UTF-16 code unit>`. Because a literal
 * `_` can never appear unescaped, decoding is unambiguous and the mapping is one-to-one.
 *
 * Only a pathologically long subject falls back to a hash, and that fallback lives in
 * `dbNameForIdentity` under its own `hrv-h-` prefix rather than inside the key -- an in-key
 * sentinel would be ambiguous with a subject that happens to start with the same character, which
 * is precisely the class of bug this function exists to avoid.
 */
export function encodeIdentityKey(sub) {
  if (typeof sub !== 'string' || sub === '') {
    // Access service tokens produce `sub === ""`. Every such request would otherwise collapse
    // into one shared database, which is the same bug this whole module exists to prevent.
    throw new Error('an identity must have a non-empty subject');
  }
  let out = '';
  for (let i = 0; i < sub.length; i++) {
    const code = sub.charCodeAt(i);
    const alnum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    out += alnum ? sub[i] : `_${code.toString(16).padStart(4, '0')}`;
  }
  return out;
}

/** Exact inverse of encodeIdentityKey. Exists so the escape is verifiable rather than asserted. */
export function decodeIdentityKey(key) {
  if (typeof key !== 'string') return null;
  let out = '';
  for (let i = 0; i < key.length; i++) {
    if (key[i] !== '_') { out += key[i]; continue; }
    out += String.fromCharCode(parseInt(key.slice(i + 1, i + 5), 16));
    i += 4;
  }
  return out;
}

/** FNV-1a run twice with different offsets, giving 64 bits without a crypto dependency. */
function hash64Hex(str) {
  const fnv = (seed) => {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h = Math.imul(h ^ (c & 0xff), 0x01000193);
      h = Math.imul(h ^ ((c >>> 8) & 0xff), 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  };
  return fnv(0x811c9dc5) + fnv(0x9e3779b9);
}

/** The database this subject's record lives in. A null subject means the not-signed-in store. */
export function dbNameForIdentity(sub) {
  if (sub === null || sub === undefined || sub === '') return LOCAL_DB_NAME;
  const key = encodeIdentityKey(sub);
  // Its own prefix, so the escaped and hashed namespaces can never be confused for one another.
  if (key.length > STORAGE.maxIdentityKeyChars) return `${DB_PREFIX}-h-${hash64Hex(sub)}`;
  return `${DB_PREFIX}-u-${key}`;
}

/**
 * Does the identity a store belongs to match the identity now signed in?
 *
 * The answer is never "carry on anyway". When it is `mismatch` the caller must refuse to sync and
 * offer to clear the device, because syncing would upload one person's sessions under another
 * person's subject and the server has no DELETE to undo it with.
 */
export function compareIdentity(storedSub, currentSub) {
  const stored = storedSub || null;
  const current = currentSub || null;

  if (!stored && !current) {
    return { status: 'local-only', canSync: false, refuse: false,
      message: 'Not signed in. Sessions are being kept on this device only.' };
  }
  if (!stored && current) {
    return { status: 'claimable', canSync: true, refuse: false,
      message: 'This store has no owner recorded yet and can be claimed by the signed-in identity.' };
  }
  if (stored && !current) {
    return { status: 'signed-out', canSync: false, refuse: false,
      message: 'Signed out. The record on this device is readable, but nothing will be synced until you sign in again.' };
  }
  if (stored === current) {
    return { status: 'match', canSync: true, refuse: false, message: 'This device belongs to the signed-in identity.' };
  }
  return {
    status: 'mismatch',
    canSync: false,
    refuse: true,
    message: 'The data on this device belongs to a different account from the one now signed in. ' +
      'Nothing will be uploaded, because uploading it would file one person\'s sessions under ' +
      'another person\'s name and there is no way to take that back.'
  };
}

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

let activeDbName = LOCAL_DB_NAME;
let activeIdentity = null;
let activeVerdict = compareIdentity(null, null);
let dbPromise = null;

/**
 * The in-memory store a guest gets, or null for everybody else.
 *
 * While this is set there is no database: not an empty one, not a differently-named one, none. Every
 * function below either delegates to it or refuses outright, which is why the guest path cannot
 * accidentally create `hrv-local` on its way past.
 */
let ephemeral = null;

/** The verdict a guest gets. Nothing stored to compare against, and nothing may ever be uploaded. */
export const EPHEMERAL_VERDICT = Object.freeze({
  status: 'guest',
  canSync: false,
  refuse: false,
  message: 'Guest. This tab is the only place these sessions exist, and closing it loses them.'
});

/**
 * Install (or remove) the in-memory store.
 *
 * Called once at boot, before anything reads a session. Passing null puts the module back on
 * IndexedDB, which is only used by the tests -- a real tab is either a member's or a guest's for
 * its whole life.
 */
export function useEphemeralStore(store) {
  if (store && typeof store.saveSession !== 'function') {
    throw new Error('an ephemeral store must provide the same session functions as this module');
  }
  ephemeral = store ?? null;
  if (!ephemeral) {
    // Only the tests come back this way. Restoring the pre-login verdict rather than leaving the
    // guest one behind matters because the account bar reads it, and a stale "guest" would be shown
    // to a member.
    activeVerdict = compareIdentity(null, activeIdentity?.sub ?? null);
    return;
  }
  // If a database was somehow opened before this point, let go of it rather than keep a handle to
  // something a guest must not be writing to. `activeDbName` is deliberately NOT cleared -- it is
  // masked by currentDbName() instead, so nothing here can leave the module pointing at a database
  // literally called "null" if the store is ever swapped back.
  closeActive();
  activeIdentity = null;
  activeVerdict = EPHEMERAL_VERDICT;
}

export function isEphemeral() { return ephemeral !== null; }

/** Guard for everything that would touch IndexedDB. Loud, because silence is how data leaks. */
function refuseWhenEphemeral(what) {
  if (ephemeral) {
    throw new Error(`${what} is not available in guest mode: a guest's data never touches IndexedDB`);
  }
}

/** Null in guest mode, because naming a database that does not exist is a lie the UI would repeat. */
export function currentDbName() { return ephemeral ? null : activeDbName; }
export function currentIdentity() { return activeIdentity; }
export function identityVerdict() { return activeVerdict; }

function upgrade(db) {
  if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
    const s = db.createObjectStore(STORE_SESSIONS, { keyPath: 'session_id' });
    s.createIndex('by_date', 'date');
    s.createIndex('by_protocol', 'protocol');
  }
  if (!db.objectStoreNames.contains(STORE_BEATS)) {
    db.createObjectStore(STORE_BEATS, { keyPath: 'session_id' });
  }
  if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
    db.createObjectStore(STORE_SETTINGS);
  }
  // Sync bookkeeping is deliberately NOT a column on the session row. The row is uploaded
  // verbatim, and the server answers 409 when a row it already holds differs -- so a local-only
  // field written into the row after upload would turn every later retry into a false conflict.
  if (!db.objectStoreNames.contains(STORE_SYNC)) {
    db.createObjectStore(STORE_SYNC, { keyPath: 'session_id' });
  }
}

function openDatabase(name, version = DB_VERSION) {
  return new Promise((resolve, reject) => {
    const req = version ? indexedDB.open(name, version) : indexedDB.open(name);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error(
      `Another tab is holding "${name}" open at an older version. Close the other tabs and reload.`));
  });
}

export function openDb() {
  // The single choke point. Every read and write below goes through here, so one guard covers all
  // of them and a function added later inherits it for free.
  refuseWhenEphemeral('opening the local database');
  if (!dbPromise) dbPromise = openDatabase(activeDbName);
  return dbPromise;
}

function closeActive() {
  const p = dbPromise;
  dbPromise = null;
  if (p) p.then((db) => db.close()).catch(() => { /* it was never open */ });
}

function tx(db, store, mode) {
  return db.transaction(store, mode).objectStore(store);
}

function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// ---------------------------------------------------------------------------
// Switching identity
// ---------------------------------------------------------------------------

/**
 * Point the store at the signed-in identity, or at the local store when there is none.
 *
 * Must be awaited before anything else touches the database, which is why the app shell does it
 * before its first render. Returns the verdict so the caller can refuse to sync, and a claim offer
 * when there is pre-login data that could belong to this person.
 */
export async function useIdentity(identity) {
  // A guest has no identity to point a database at, and calling this would CREATE one. The app
  // shell is expected not to call it; this makes the mistake impossible rather than unlikely.
  refuseWhenEphemeral('switching identity');
  const sub = identity?.sub || null;
  const name = dbNameForIdentity(sub);

  if (name !== activeDbName) closeActive();
  activeDbName = name;
  activeIdentity = identity ?? null;

  const db = await openDb();
  const stored = await promisify(tx(db, STORE_SETTINGS, 'readonly').get(SETTING_IDENTITY));
  activeVerdict = compareIdentity(stored?.sub ?? null, sub);

  if (activeVerdict.status === 'mismatch') {
    // Do not write, do not migrate, do not claim. The caller shows the blocking screen.
    return { verdict: activeVerdict, dbName: name, identity: activeIdentity, storedIdentity: stored ?? null, claimOffer: null };
  }

  if (activeVerdict.status === 'claimable') {
    await promisify(tx(db, STORE_SETTINGS, 'readwrite').put(
      { sub, email: identity.email ?? null, display_name: identity.display_name ?? null, recordedAt: new Date().toISOString() },
      SETTING_IDENTITY));
    activeVerdict = compareIdentity(sub, sub);
  }

  if (name === LOCAL_DB_NAME) await migrateLegacyDatabase();

  const claimOffer = sub ? await pendingClaim() : null;
  await requestPersistentStorage();

  return { verdict: activeVerdict, dbName: name, identity: activeIdentity, storedIdentity: stored ?? null, claimOffer };
}

/**
 * The one-time migration off the fixed `hrv` database.
 *
 * The legacy database is copied, never moved: an interrupted migration must be able to run again,
 * and this record has a standing rule that nothing is deleted to make an operation tidy.
 */
async function migrateLegacyDatabase() {
  const db = await openDb();
  const done = await promisify(tx(db, STORE_SETTINGS, 'readonly').get(SETTING_LEGACY_MIGRATED));
  if (done) return { copied: 0, alreadyDone: true };

  // Opening without a version never triggers an upgrade on an existing database, so this cannot
  // damage the legacy store. It does CREATE an empty one if it is absent -- which is then removed
  // again, because leaving a stray database behind would be its own small lie about what exists.
  let created = false;
  const legacy = await new Promise((resolve, reject) => {
    const req = indexedDB.open(LEGACY_DB_NAME);
    req.onupgradeneeded = () => { created = true; };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(() => null);

  if (!legacy) return { copied: 0, alreadyDone: false };

  if (created || !legacy.objectStoreNames.contains(STORE_SESSIONS)) {
    legacy.close();
    if (created) indexedDB.deleteDatabase(LEGACY_DB_NAME);
    await promisify(tx(db, STORE_SETTINGS, 'readwrite').put(new Date().toISOString(), SETTING_LEGACY_MIGRATED));
    return { copied: 0, alreadyDone: false };
  }

  const copied = await copyRecords(legacy, db);
  legacy.close();
  await promisify(tx(db, STORE_SETTINGS, 'readwrite').put(new Date().toISOString(), SETTING_LEGACY_MIGRATED));
  return { copied, alreadyDone: false };
}

/** Copy sessions and beats that the target does not already have. Append-only, like the server. */
async function copyRecords(from, to) {
  const rows = await promisify(tx(from, STORE_SESSIONS, 'readonly').getAll());
  const existing = new Set(await promisify(tx(to, STORE_SESSIONS, 'readonly').getAllKeys()));
  let copied = 0;
  for (const row of rows) {
    if (existing.has(row.session_id)) continue;
    await promisify(tx(to, STORE_SESSIONS, 'readwrite').put(row));
    if (from.objectStoreNames.contains(STORE_BEATS)) {
      const beats = await promisify(tx(from, STORE_BEATS, 'readonly').get(row.session_id));
      if (beats) await promisify(tx(to, STORE_BEATS, 'readwrite').put(beats));
    }
    copied++;
  }
  return copied;
}

/** How many pre-login sessions are sitting in the local store waiting to be claimed. */
export async function pendingClaim() {
  // Nothing to claim into and nothing to claim from: a guest has no store that outlives the tab.
  if (ephemeral) return null;
  if (activeDbName === LOCAL_DB_NAME) return null;
  let local = null;
  try {
    local = await openDatabase(LOCAL_DB_NAME);
  } catch {
    return null;
  }
  try {
    const claimedBy = await promisify(tx(local, STORE_SETTINGS, 'readonly').get(SETTING_CLAIMED_BY));
    if (claimedBy) return null;   // already handed to someone; never offered twice
    const count = await promisify(tx(local, STORE_SESSIONS, 'readonly').count());
    return count > 0 ? { count } : null;
  } finally {
    local.close();
  }
}

/**
 * Move the pre-login sessions into the signed-in identity's store.
 *
 * Explicit, and named after what it costs: once these sessions carry a subject they can be
 * uploaded, and the server has no DELETE. The local store keeps its copy and is marked claimed so
 * the offer is never made to a second person on the same laptop.
 */
export async function claimLocalStore() {
  refuseWhenEphemeral('claiming the local store');
  if (!activeIdentity?.sub) throw new Error('nothing to claim into: no identity is signed in');
  if (activeVerdict.refuse) throw new Error('this device is blocked on an identity mismatch');
  const local = await openDatabase(LOCAL_DB_NAME);
  try {
    const db = await openDb();
    const copied = await copyRecords(local, db);
    await promisify(tx(local, STORE_SETTINGS, 'readwrite').put(
      { sub: activeIdentity.sub, at: new Date().toISOString() }, SETTING_CLAIMED_BY));
    return { copied };
  } finally {
    local.close();
  }
}

/** Decline the claim without copying anything, so the offer stops being made. */
export async function declineLocalStore() {
  refuseWhenEphemeral('declining the local store');
  const local = await openDatabase(LOCAL_DB_NAME);
  try {
    await promisify(tx(local, STORE_SETTINGS, 'readwrite').put(
      { sub: null, declined: true, at: new Date().toISOString() }, SETTING_CLAIMED_BY));
  } finally {
    local.close();
  }
}

/**
 * Delete one database outright. The only destructive operation in this module, and it is never
 * called except from a button the user pressed after reading what it does.
 */
export async function clearDeviceData(dbName = activeDbName) {
  // There is nothing to clear in guest mode, and deleteDatabase on a guessed name would be a
  // destructive operation aimed at somebody else's record.
  refuseWhenEphemeral('clearing device data');
  if (dbName === activeDbName) closeActive();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();   // another tab holds it; it goes when that tab closes
  });
}

// ---------------------------------------------------------------------------
// Storage durability
// ---------------------------------------------------------------------------

let persistence = { supported: false, granted: false, checked: false };

/** What the browser has actually promised about keeping this data. Never a guess. */
export function storagePersistence() { return { ...persistence }; }

/**
 * Ask the browser not to evict this database.
 *
 * "Local-first means nothing is ever lost" is only true with this, and it is weaker on Safari
 * whatever the answer here: Safari evicts script-writable storage after seven days without
 * interaction, and persist() does not exempt IndexedDB from that. The honest statement is
 * "the export and the server copy are the durable ones", which is what the UI says.
 */
export async function requestPersistentStorage() {
  if (persistence.checked) return storagePersistence();
  const s = typeof navigator !== 'undefined' ? navigator.storage : null;
  if (!s || typeof s.persist !== 'function') {
    persistence = { supported: false, granted: false, checked: true };
    return storagePersistence();
  }
  try {
    const already = typeof s.persisted === 'function' ? await s.persisted() : false;
    const granted = already || await s.persist();
    persistence = { supported: true, granted: !!granted, checked: true };
  } catch {
    persistence = { supported: true, granted: false, checked: true };
  }
  return storagePersistence();
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

// Everything from here down is what the views actually import. Each function delegates when a guest
// store is installed, so the session screen, the results screen and history are identical code in
// both modes -- the only difference is where the row lands. The guest store announces its saves on
// its own EventTarget rather than on `storeEvents` below, which is what makes it impossible for a
// guest's session to schedule a sync run: nothing the sync client listens to ever fires.

export async function saveSession(summary, beats) {
  if (ephemeral) return ephemeral.saveSession(summary, beats);
  const db = await openDb();
  await promisify(tx(db, STORE_SESSIONS, 'readwrite').put(summary));
  if (beats) {
    await promisify(tx(db, STORE_BEATS, 'readwrite').put({ session_id: summary.session_id, ...beats }));
  }
  // Only now, with the session durable, is anyone told about it.
  storeEvents.dispatchEvent(new CustomEvent('session-saved', { detail: { session_id: summary.session_id } }));
  return summary.session_id;
}

export async function listSessions({ protocol = null } = {}) {
  if (ephemeral) return ephemeral.listSessions({ protocol });
  const db = await openDb();
  const all = await promisify(tx(db, STORE_SESSIONS, 'readonly').getAll());
  const rows = protocol ? all.filter((r) => r.protocol === protocol) : all;
  return rows.sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
}

export async function getBeats(sessionId) {
  if (ephemeral) return ephemeral.getBeats(sessionId);
  const db = await openDb();
  return promisify(tx(db, STORE_BEATS, 'readonly').get(sessionId));
}

/**
 * Local delete. Purely local: there is no DELETE in the API and none is implied here.
 *
 * A session the server already holds therefore comes back on the next pull, which is deliberate --
 * a device whose IndexedDB was evicted must not be able to propagate that emptiness. The history
 * screen says so before the button does anything.
 */
export async function deleteSession(sessionId) {
  if (ephemeral) return ephemeral.deleteSession(sessionId);
  const db = await openDb();
  await promisify(tx(db, STORE_SESSIONS, 'readwrite').delete(sessionId));
  await promisify(tx(db, STORE_BEATS, 'readwrite').delete(sessionId));
  await promisify(tx(db, STORE_SYNC, 'readwrite').delete(sessionId));
}

export async function getSetting(key, fallback = null) {
  if (ephemeral) return ephemeral.getSetting(key, fallback);
  const db = await openDb();
  const v = await promisify(tx(db, STORE_SETTINGS, 'readonly').get(key));
  return v === undefined ? fallback : v;
}

export async function setSetting(key, value) {
  if (ephemeral) return ephemeral.setSetting(key, value);
  const db = await openDb();
  return promisify(tx(db, STORE_SETTINGS, 'readwrite').put(value, key));
}

// ---------------------------------------------------------------------------
// Sync bookkeeping
// ---------------------------------------------------------------------------
//
// One record per session: 'synced', 'conflict' or 'rejected', and when. Kept beside the sessions
// rather than inside them so the uploaded row stays byte-identical to the row that was recorded.

export async function getSyncRecord(sessionId) {
  if (ephemeral) return ephemeral.getSyncRecord(sessionId);
  const db = await openDb();
  return promisify(tx(db, STORE_SYNC, 'readonly').get(sessionId));
}

export async function setSyncRecord(sessionId, record) {
  // The guest store throws here rather than shrugging. There is no server-side record to be in any
  // state relative to, so a write means something has started a queue that should not exist.
  if (ephemeral) return ephemeral.setSyncRecord(sessionId, record);
  const db = await openDb();
  return promisify(tx(db, STORE_SYNC, 'readwrite').put({ session_id: sessionId, ...record }));
}

export async function listSyncRecords() {
  if (ephemeral) return ephemeral.listSyncRecords();
  const db = await openDb();
  const all = await promisify(tx(db, STORE_SYNC, 'readonly').getAll());
  return new Map(all.map((r) => [r.session_id, r]));
}

/**
 * The narrow view of this module that the sync client is given.
 *
 * The client takes its storage as an injected object so it can be exercised in Node against a
 * plain Map. That is not test convenience for its own sake: the redirect-instead-of-401 case and
 * the 409 case are the two that must be right, and neither should need a browser to prove.
 */
export function syncStoreAdapter() {
  // Not "an adapter that does nothing" for a guest, but no adapter at all. A guest cannot sync --
  // the server answers 403 `guest_ephemeral` to every route but /api/me -- so a client built on
  // this would only ever produce failures, and building one at all is the bug worth catching.
  refuseWhenEphemeral('the sync store adapter');
  return { listSessions, getBeats, saveSession, getSyncRecord, setSyncRecord, listSyncRecords };
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * Column order for data/sessions.csv. Append-only: new columns go on the end so an older file
 * stays readable. `medication` and `annotation` are here from the first version on purpose --
 * starting a beta-blocker, or a change in anticoagulation, is a step discontinuity in every
 * metric below, and a record with nowhere to write that down cannot be interpreted later.
 */
export const SESSION_COLUMNS = [
  'session_id', 'date', 'start_time', 'protocol', 'analysis_version', 'device', 'simulated',
  'duration_sec', 'paced_rate_bpm', 'inhale_fraction',
  'beats', 'usable_beats', 'artifact_fraction', 'max_gap_sec', 'quality', 'irregularity_note',
  'mean_hr', 'mean_rr', 'sdnn', 'rmssd', 'ln_rmssd', 'pnn50', 'hr_max_minus_hr_min',
  'rsa_amplitude_mean', 'rsa_cycles',
  'coherence_mean', 'coherence_median', 'coherence_best', 'plv_mean',
  'vlf_power', 'lf_power', 'hf_power', 'lf_hf_ratio',
  'resp_rate_bpm', 'resp_rate_confidence',
  'posture', 'wake_to_read_min', 'sleep_hours', 'alcohol_units_prev_evening',
  'training_load', 'illness', 'medication', 'annotation', 'notes',
  // Orthostatic test, appended so older files stay readable.
  'stand_at_sec', 'hr_before', 'hr_after', 'hr_rise', 'rmssd_before', 'rmssd_after'
];

function csvCell(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function sessionsToCsv(rows, columns = SESSION_COLUMNS) {
  const lines = [columns.join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c])).join(','));
  return lines.join('\n') + '\n';
}

/**
 * Per-session raw beats. The audit trail: every metric above is recomputable from this.
 *
 * `rr_ticks` is the integer the sensor actually sent -- the Bluetooth Heart Rate Measurement
 * characteristic carries each interval as a uint16 in units of 1/1024 s. It is written because
 * it is the one field that PROVES where the data came from: a real interval is an exact
 * multiple of 1000/1024 ms, and synthetic intervals essentially never are. `rr_ms` used to be
 * rounded to two decimals here, which quietly destroyed that fingerprint in the exported file
 * and made a genuine recording indistinguishable from a fabricated one on disk. Six decimals
 * now, plus the integer, so the evidence survives the round trip.
 */
export function beatsToCsv(beats) {
  const lines = ['beat_index,t_sec,rr_ms,rr_ticks,flag,pacer_phase_rad,pacer_cycle'];
  for (let i = 0; i < beats.rr.length; i++) {
    const ticks = beats.rr[i] * 1024 / 1000;
    lines.push([
      i,
      beats.t[i].toFixed(4),
      beats.rr[i].toFixed(6),
      Math.abs(ticks - Math.round(ticks)) < 1e-6 ? Math.round(ticks) : '',
      beats.flags[i],
      Number.isFinite(beats.pacerPhase?.[i]) ? beats.pacerPhase[i].toFixed(4) : '',
      Number.isFinite(beats.pacerCycle?.[i]) ? beats.pacerCycle[i] : ''
    ].join(','));
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Export to the data/ folder via File System Access
// ---------------------------------------------------------------------------

/**
 * False in guest mode, and that is a decision rather than a limitation.
 *
 * The folder export is the family record's own `data/` directory: it rewrites sessions.csv from the
 * whole store and keeps a granted directory handle around for next time. Neither makes sense for
 * somebody passing through, and a handle to a family folder is not something a guest session should
 * be able to acquire. Guests get the plain download instead, which is offered far more prominently
 * than it is to a member precisely because it is their only way to keep anything.
 */
export function fileSystemAccessSupported() {
  if (ephemeral) return false;
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

/** Must be called from a user gesture. Stores the handle so later exports need no picker. */
export async function chooseDataFolder() {
  refuseWhenEphemeral('choosing a data folder');
  if (!fileSystemAccessSupported()) throw new Error('This browser cannot write to a folder. Use the download buttons instead.');
  const handle = await window.showDirectoryPicker({ id: 'hrv-data', mode: 'readwrite' });
  await setSetting('dataDirHandle', handle);
  return handle;
}

export async function dataFolderStatus() {
  const handle = await getSetting('dataDirHandle');
  if (!handle) return { granted: false, handle: null, reason: 'no folder chosen yet' };
  const perm = await handle.queryPermission({ mode: 'readwrite' });
  return { granted: perm === 'granted', handle, reason: perm };
}

/** Re-requesting permission needs a user gesture, so this is called from a button. */
export async function ensureDataFolder() {
  const { handle } = await dataFolderStatus();
  if (!handle) return chooseDataFolder();
  const perm = await handle.requestPermission({ mode: 'readwrite' });
  if (perm !== 'granted') throw new Error('Permission to write the data folder was declined.');
  return handle;
}

async function writeFile(dirHandle, path, contents) {
  const parts = path.split('/');
  let dir = dirHandle;
  for (const part of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  const fileHandle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const w = await fileHandle.createWritable();
  await w.write(contents);
  await w.close();
}

/**
 * Rewrite data/sessions.csv from IndexedDB and write any missing per-session beat files.
 *
 * A full rewrite rather than an append: IndexedDB is the source of truth, so regenerating the
 * whole file keeps the two from diverging, and at a few hundred rows the cost is nothing.
 */
export async function exportToDataFolder() {
  refuseWhenEphemeral('exporting to the data folder');
  const handle = await ensureDataFolder();
  const rows = await listSessions();
  await writeFile(handle, 'sessions.csv', sessionsToCsv(rows));

  let beatFiles = 0;
  for (const row of rows) {
    const beats = await getBeats(row.session_id);
    if (!beats?.rr?.length) continue;
    await writeFile(handle, `rr/${row.session_id}.csv`, beatsToCsv(beats));
    beatFiles++;
  }
  return { sessions: rows.length, beatFiles, analysisVersion: ANALYSIS_VERSION };
}

/** Fallback when File System Access is unavailable: plain downloads. */
export function downloadCsv(filename, text) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
