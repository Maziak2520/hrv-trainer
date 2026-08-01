// Guest mode: the browser half.
//
// The server decides who is a guest and this file never second-guesses it. When the server was
// started with HRV_ALLOW_GUESTS=yes, anyone Cloudflare Access admits who is not in family.json
// gets `role: "guest"` from GET /api/me and a 403 `guest_ephemeral` from every other route: no
// user row, no sessions, nothing that can be read or written. With guests off, that same person
// gets the older 403 `not_allowlisted` dead end instead, and nothing here changes that path.
//
// So there are exactly two jobs here: a store that forgets, and a decision function that says
// which store the app shell is talking to.
//
// Why the guest store is in memory rather than a database the app promises to ignore. "Ephemeral"
// in a browser cannot mean IndexedDB: a database outlives the tab, the reload and the person, and
// this app is expected to be opened on a shared family laptop. A stranger's heart-rate record left
// behind in a database nobody recognises is the same leftover that per-identity databases were
// introduced to prevent -- and "we never look at it" is not a property, it is a promise. In memory
// there is nothing to leave behind, and a reload is indistinguishable from a wipe.
//
// Everything in this file is pure logic and runs in Node. See tests/guest.test.js, which asserts
// against an indexedDB stub that fails the test if anything so much as calls it.

/** The two roles GET /api/me can report. Mirrors server/src/auth.js; not imported across that line. */
export const ROLE_GUEST = 'guest';
export const ROLE_MEMBER = 'member';

/** The `error` a guest gets from every route that is not /api/me. */
export const GUEST_ERROR = 'guest_ephemeral';

/** Which store the shell should install. Names rather than booleans, so a log line says which. */
export const STORE_EPHEMERAL = 'ephemeral';
export const STORE_PERSISTENT = 'persistent';

/**
 * Said when the server sent no message of its own.
 *
 * A display string, not configuration: the server owns the wording and this is the floor under it,
 * because a guest banner with nothing in it would be worse than a slightly different sentence.
 */
export const GUEST_FALLBACK_MESSAGE =
  'Guest. Nothing you record is saved anywhere but this browser tab, and it is gone when the tab ' +
  'closes. Export before you finish if you want to keep it.';

/**
 * What GET /api/me means for storage and sync. Pure, so the boot decision is testable.
 *
 * Takes a verdict from sync.js `createTransport().me()` -- `{ kind, status, data? }` -- and returns
 * what the shell must do. The two properties that matter are `store` and `mayStartSync`, and the
 * guest case is the only one where they disagree with the member case:
 *
 *   member     persistent store, identity opened, sync eligible
 *   guest      ephemeral store, NO identity (opening one creates a database), sync never started
 *   refused    no store at all -- an account that can never own a record must not create one
 *   anonymous  offline, expired, or a server that is not there: the existing local-only app
 */
export function accessModeFor(verdict) {
  const data = verdict?.data ?? null;

  if (verdict?.kind === 'ok' && data?.role === ROLE_GUEST) {
    return {
      role: ROLE_GUEST,
      store: STORE_EPHEMERAL,
      // Both false and both load-bearing. `useIdentity` opens -- and therefore creates -- a
      // database, and a sync client with an empty queue is still a client somebody can start.
      useIdentity: false,
      mayStartSync: false,
      identity: null,
      email: data.email ?? null,
      message: data.message ?? GUEST_FALLBACK_MESSAGE,
      refusal: null
    };
  }

  if (verdict?.kind === 'ok' && data?.sub) {
    return {
      role: ROLE_MEMBER,
      store: STORE_PERSISTENT,
      useIdentity: true,
      mayStartSync: true,
      identity: data,
      email: data.email ?? null,
      message: null,
      refusal: null
    };
  }

  if (verdict?.kind === 'forbidden') {
    // Includes a `guest_ephemeral` 403 on /api/me itself, which the server does not send. If it
    // ever did, the honest reading is still "this account cannot use the app", so it lands on the
    // dead end rather than being optimistically upgraded to a working guest session.
    return {
      role: 'refused',
      store: null,
      useIdentity: false,
      mayStartSync: false,
      identity: null,
      email: data?.signed_in_as ?? data?.email ?? null,
      message: null,
      refusal: {
        signedInAs: data?.signed_in_as ?? null,
        message: data?.message ?? verdict?.detail ?? null
      }
    };
  }

  return {
    role: 'anonymous',
    store: STORE_PERSISTENT,
    useIdentity: true,
    mayStartSync: true,      // the store's own identity verdict has the final say
    identity: null,
    email: null,
    message: null,
    refusal: null
  };
}

/** A 403 that means "you are a guest", as opposed to "you are not on the list". */
export function isGuestRefusal(verdict) {
  return Number(verdict?.status) === 403 && verdict?.data?.error === GUEST_ERROR;
}

/**
 * Should closing the tab be interrupted?
 *
 * Only when there is something to lose. A warning on a tab with nothing recorded, or with
 * everything already downloaded, trains the user to dismiss the dialog without reading it -- and
 * the one time it matters is the time they would need to read it.
 */
export function shouldWarnBeforeUnload({ sessionCount = 0, unexportedCount = 0 } = {}) {
  return sessionCount > 0 && unexportedCount > 0;
}

/** Structured-clone if the runtime has it, so a stored row cannot be mutated from outside. */
function snapshot(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

/**
 * The guest store: everything store.js does for a session, in memory, for one tab.
 *
 * Deliberately the same function names and return shapes as the IndexedDB path, so store.js can
 * hand this to the session screen, the results screen and history without any of them knowing
 * which store they have. Two details are not cosmetic:
 *
 *   - rows and beats are snapshotted on the way in. IndexedDB structured-clones them, so a
 *     recorder that kept mutating its arrays could not change a session already saved. Holding the
 *     caller's reference instead would make the guest store quietly less honest than the real one.
 *   - `setSyncRecord` throws. A guest has no record on the server, so there is nothing to book-keep
 *     about; a future change that starts the sync client for a guest must fail loudly here rather
 *     than build a queue nobody wanted.
 *
 * The 'session-saved' event goes to this store's OWN EventTarget, never to store.js `storeEvents`.
 * That is what makes "a guest never enqueues anything" structural: the sync client listens on
 * `storeEvents`, and in guest mode nothing ever fires there.
 */
export function createEphemeralStore({ now = () => Date.now() } = {}) {
  const sessions = new Map();
  const beatsById = new Map();
  const settings = new Map();
  const exported = new Set();
  const events = new EventTarget();
  let lastExportAt = null;

  function unexportedIds() {
    return [...sessions.keys()].filter((id) => !exported.has(id));
  }

  return {
    /** Marks this object as the guest store wherever a check is cheaper than a type. */
    ephemeral: true,

    /** Saves and deletions are announced here and nowhere else. */
    events,

    async saveSession(summary, beats) {
      const row = snapshot(summary);
      sessions.set(row.session_id, row);
      if (beats) beatsById.set(row.session_id, { session_id: row.session_id, ...snapshot(beats) });
      // A newly recorded session is by definition not exported yet, even if an earlier download
      // marked everything that existed at the time. Re-saving an id counts as new for the same
      // reason: the file the user already downloaded no longer matches what is here.
      exported.delete(row.session_id);
      // 'session-saved' mirrors store.js so the name means the same thing in both stores;
      // 'changed' is what the banner and the header chip listen to, because a deletion moves the
      // counts they show just as much as a save does.
      events.dispatchEvent(new CustomEvent('session-saved', { detail: { session_id: row.session_id } }));
      events.dispatchEvent(new CustomEvent('changed', { detail: { session_id: row.session_id } }));
      return row.session_id;
    },

    async listSessions({ protocol = null } = {}) {
      const all = [...sessions.values()];
      const rows = protocol ? all.filter((r) => r.protocol === protocol) : all;
      return rows.sort((a, b) => String(a.start_time).localeCompare(String(b.start_time)));
    },

    async getBeats(sessionId) {
      return beatsById.get(sessionId);
    },

    async deleteSession(sessionId) {
      sessions.delete(sessionId);
      beatsById.delete(sessionId);
      exported.delete(sessionId);
      events.dispatchEvent(new CustomEvent('changed', { detail: { session_id: sessionId } }));
    },

    async getSetting(key, fallback = null) {
      return settings.has(key) ? settings.get(key) : fallback;
    },

    async setSetting(key, value) {
      settings.set(key, value);
      return value;
    },

    // --- sync bookkeeping, which a guest has none of ------------------------------------------

    async getSyncRecord() { return undefined; },

    async setSyncRecord() {
      throw new Error('guest mode has no sync queue: a guest has no record on the server to sync with');
    },

    async listSyncRecords() { return new Map(); },

    // --- export tracking ----------------------------------------------------------------------

    /**
     * Remember that these sessions have been downloaded.
     *
     * "Downloaded" rather than "definitely on disk", because the browser does not tell us what
     * happened to the file. The warning exists so nobody loses a session without being asked, not
     * to audit the download folder -- and nagging after an export is how a warning gets ignored.
     */
    markExported(ids = null) {
      const list = ids ?? [...sessions.keys()];
      let marked = 0;
      for (const id of list) {
        if (!sessions.has(id) || exported.has(id)) continue;
        exported.add(id);
        marked++;
      }
      if (marked) lastExportAt = now();
      return marked;
    },

    unexportedIds,
    sessionCount() { return sessions.size; },
    exportedCount() { return exported.size; },
    lastExportAt() { return lastExportAt; },

    /** The beforeunload condition, in one place so the handler cannot get it subtly different. */
    needsExportWarning() {
      return shouldWarnBeforeUnload({ sessionCount: sessions.size, unexportedCount: unexportedIds().length });
    }
  };
}
