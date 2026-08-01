// Sync client: a background, append-only queue against the four routes in docs/api-contract.md.
//
// Three properties this file exists to guarantee, in the order they matter.
//
// 1. Recording is never at risk. A session is written to IndexedDB and only then does the store
//    announce it (see store.js `storeEvents`). Nothing here is on the recording path, nothing here
//    can delay a measurement, and a permanently failing queue costs the user nothing but a chip in
//    the header that says so.
//
// 2. Nothing is ever deleted, on either side. There is no DELETE in the contract and there is no
//    delete here. A device whose IndexedDB was evicted -- which Safari does after seven days
//    without interaction -- must not be able to propagate that emptiness to everyone else. The
//    plan is only ever "push what the server lacks, pull what this device lacks".
//
// 3. An expired Access session is detected rather than parsed. This is the trap the contract calls
//    the most commonly missed detail behind Cloudflare Access, and it is not paranoia: when the
//    session expires, fetch does not get a 401. Cloudflare answers with a REDIRECT to its login
//    page, `redirect: 'follow'` chases it, and the client is handed 200 OK with a page of HTML. A
//    client that trusts the status code writes a login page into the session store as if it were a
//    medical record. So `redirected` and the content-type are both checked before anything is
//    parsed, and the answer is to stop and ask for a sign-in -- never to retry.
//
// The HTTP layer is injected, so all of the above is exercised in Node with no browser and no
// network. See tests/sync.test.js.

import { SYNC } from './config.js';
import { SESSION_COLUMNS } from './store.js';

export const SYNC_STATE = Object.freeze({
  IDLE: 'idle',
  SYNCING: 'syncing',
  OFFLINE: 'offline',
  NEEDS_LOGIN: 'needs-login',
  CONFLICT: 'conflict',
  BLOCKED: 'blocked'
});

const JSON_MIME = 'application/json';

/** Only the beat arrays travel; the session id is already in the URL and in the row. */
const BEAT_FIELDS = ['rr', 't', 'flags', 'pacerPhase', 'pacerCycle'];

// ---------------------------------------------------------------------------
// Response classification -- the whole safety argument lives here
// ---------------------------------------------------------------------------

export function isJsonContentType(value) {
  if (typeof value !== 'string') return false;
  const essence = value.split(';')[0].trim().toLowerCase();
  return essence === JSON_MIME || essence.endsWith('+json');
}

/**
 * Decide what a response actually is, before a single byte of it is parsed.
 *
 * Order is deliberate and the first rule is the important one: a redirect to the Access login page
 * arrives as a perfectly ordinary `200 OK`, so the status must not be consulted first. `redirected`
 * is true whenever fetch followed a hop, and `type === 'opaqueredirect'` covers the manual-redirect
 * mode. A 2xx whose content-type is not JSON is treated the same way, because the only thing that
 * plausibly serves HTML from an API path is a sign-in page or an interstitial -- and in either case
 * parsing it is how HTML ends up stored as data.
 *
 * Kinds and what the caller must do with them:
 *   ok             parse it
 *   needs-login    stop the queue, ask for a sign-in. NEVER retry: retrying a redirect just
 *                  hammers Cloudflare with requests that cannot succeed
 *   unauthenticated / forbidden   stop cleanly, no retry
 *   conflict       this id exists on the server with different content. Record, surface, never
 *                  retry and never overwrite anything locally
 *   server-error / network-error  retry with backoff
 *   bad-request / not-found / unexpected  do not retry; retrying a deterministic rejection is a
 *                  loop, not resilience
 */
export function classifyResponse(res) {
  const status = Number(res?.status);
  const headers = res?.headers;
  const contentType = headers && typeof headers.get === 'function' ? headers.get('content-type') : null;

  if (res?.type === 'opaqueredirect' || res?.redirected === true || (status >= 300 && status < 400)) {
    return {
      kind: 'needs-login',
      status,
      detail: 'the request was redirected, which behind Cloudflare Access means the session has expired'
    };
  }
  if (status === 401) return { kind: 'unauthenticated', status, detail: 'the server rejected the token' };
  if (status === 403) return { kind: 'forbidden', status, detail: 'this account is not on the allowlist' };
  if (status === 409) return { kind: 'conflict', status, detail: 'the server holds a different session under this id' };
  if (status === 404) return { kind: 'not-found', status, detail: 'no such session for this account' };
  if (status === 400) return { kind: 'bad-request', status, detail: 'the server rejected the payload' };
  if (status >= 500) return { kind: 'server-error', status, detail: `server error ${status}` };
  if (status >= 200 && status < 300) {
    if (!isJsonContentType(contentType)) {
      return {
        kind: 'needs-login',
        status,
        detail: `expected JSON and got ${contentType || 'no content type'} — this is a sign-in page, not data`
      };
    }
    return { kind: 'ok', status };
  }
  return { kind: 'unexpected', status, detail: `unexpected status ${status}` };
}

/** Retrying these can plausibly succeed. Everything else is either fatal or deterministic. */
export function isRetryable(kind) {
  return kind === 'server-error' || kind === 'network-error';
}

/** These stop the queue rather than deferring it: no amount of waiting fixes a signed-out session. */
export function isFatal(kind) {
  return kind === 'needs-login' || kind === 'unauthenticated' || kind === 'forbidden';
}

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

/** Bounded and monotone: doubles from base up to the cap, and never past it. */
export function backoffDelayMs(attempt, config = SYNC) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = config.backoffBaseMs * Math.pow(config.backoffFactor, n);
  return Math.min(config.backoffMaxMs, raw);
}

/**
 * Spread retries out so a family's devices coming back online together do not arrive in lockstep.
 * Jitter only ever lengthens the wait, so the schedule stays bounded by backoffMaxMs * (1 + f).
 */
export function withJitter(delayMs, rand = Math.random, fraction = SYNC.backoffJitterFraction) {
  return Math.round(delayMs * (1 + fraction * rand()));
}

// ---------------------------------------------------------------------------
// Planning -- append-only by construction
// ---------------------------------------------------------------------------

/**
 * What to push and what to pull. There is no third list, and that is the point: a session present
 * on one side and absent on the other is always something to copy, never something to remove.
 */
export function planSync(localIds, remoteIds, { skip = [] } = {}) {
  const remote = new Set(remoteIds);
  const blocked = new Set(skip);
  const localSeen = new Set();
  const push = [];
  for (const id of localIds) {
    if (localSeen.has(id)) continue;
    localSeen.add(id);
    if (!remote.has(id) && !blocked.has(id)) push.push(id);
  }
  const pull = [];
  for (const id of remoteIds) {
    if (!localSeen.has(id)) pull.push(id);
  }
  return { push, pull };
}

/**
 * The row exactly as the contract defines it and nothing else.
 *
 * Filtering to the known columns is not tidiness. The server answers 409 when a row it already
 * holds differs from the one being sent, so any local-only field that crept into the row -- a
 * sync flag, a UI hint -- would turn a harmless retry into a permanent false conflict. `sub` is
 * not a column and therefore cannot be sent, which is the same rule the server applies from the
 * other side: identity comes from the token and from nowhere else.
 */
export function wireRow(row, columns = SESSION_COLUMNS) {
  const out = {};
  for (const c of columns) if (c !== 'sub' && row[c] !== undefined) out[c] = row[c];
  return out;
}

export function wireBeats(beats) {
  const out = {};
  for (const f of BEAT_FIELDS) if (Array.isArray(beats?.[f])) out[f] = beats[f];
  return out;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/**
 * The four routes, each returning a verdict rather than throwing.
 *
 * A thrown exception cannot carry "this was a redirect to a login page" without the caller
 * unwrapping error types, and that distinction is the one thing this client must never get wrong.
 */
export function createTransport({ fetchImpl = null, apiBase = SYNC.apiBase } = {}) {
  const doFetch = fetchImpl ?? ((...args) => globalThis.fetch(...args));

  async function call(path, init = null) {
    let res;
    try {
      res = await doFetch(`${apiBase}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...init,
        headers: { accept: JSON_MIME, ...(init?.headers ?? {}) }
      });
    } catch (err) {
      return { kind: 'network-error', status: 0, detail: err?.message ?? String(err) };
    }

    const verdict = classifyResponse(res);
    if (verdict.kind !== 'ok') {
      // Attach the error body when the server sent one as JSON. It is not needed to DECIDE
      // anything -- the classification above already did that from the status -- but a 403 carries
      // which account was refused and a 409 carries which session clashed, and without this the
      // UI can only say something vague. Never let a malformed body change the verdict.
      if (isJsonContentType(res?.headers?.get?.('content-type'))) {
        try { return { ...verdict, data: await res.json() }; } catch { /* keep the verdict as-is */ }
      }
      return verdict;
    }

    try {
      return { ...verdict, data: await res.json() };
    } catch (err) {
      // Classified as JSON and then failed to parse: truncated or lying about itself. Not data.
      return { kind: 'unexpected', status: verdict.status, detail: `body was not JSON: ${err?.message ?? err}` };
    }
  }

  return {
    me: () => call('/me'),
    listSessions: (since = null) =>
      call(`/sessions${since ? `?since=${encodeURIComponent(since)}` : ''}`),
    getBeats: (id) => call(`/sessions/${encodeURIComponent(id)}/beats`),
    putSession: (id, body) => call(`/sessions/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'content-type': JSON_MIME },
      body: JSON.stringify(body)
    })
  };
}

// ---------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SyncClient extends EventTarget {
  /**
   * @param {object} opts
   * @param {object} opts.transport  createTransport(), or any object with the same four methods
   * @param {object} opts.store      syncStoreAdapter(), or any object with the same shape
   * @param {EventTarget} [opts.events]  storeEvents, so a saved session schedules a run
   */
  constructor({
    transport,
    store,
    events = null,
    config = SYNC,
    now = () => Date.now(),
    sleep = defaultSleep,
    rand = Math.random
  }) {
    super();
    this.transport = transport;
    this.store = store;
    this.events = events;
    this.config = config;
    this.now = now;
    this.sleep = sleep;
    this.rand = rand;

    this.state = SYNC_STATE.IDLE;
    this.lastSuccessAt = null;
    this.lastError = null;
    this.conflicts = [];
    this.enabled = false;
    this.halted = false;
    this.lastRun = null;

    this._running = null;
    this._timer = null;
    this._debounce = null;
    this._applyingRemote = false;
    // A pulled session is saved through the same store call a recorded one is, so without this
    // guard every pull would schedule another sync -- a loop that does no harm and no good.
    this._onSaved = () => { if (!this._applyingRemote) this.schedule(this.config.saveDebounceMs); };
    this._onOnline = () => { if (this.state === SYNC_STATE.OFFLINE) this.syncNow(); };
  }

  /** Everything the UI is allowed to say about sync, and nothing it would have to guess. */
  status() {
    return {
      state: this.state,
      enabled: this.enabled,
      halted: this.halted,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      conflicts: this.conflicts.slice(),
      lastRun: this.lastRun
    };
  }

  _setState(state, error = null) {
    this.state = state;
    this.lastError = error;
    this.dispatchEvent(new CustomEvent('change', { detail: this.status() }));
  }

  /** Begin syncing. Called only once the identity check has said it is safe to. */
  start() {
    if (this.enabled) return;
    this.enabled = true;
    this.events?.addEventListener('session-saved', this._onSaved);
    if (typeof window !== 'undefined') window.addEventListener('online', this._onOnline);
    this._timer = setInterval(() => this.syncNow(), this.config.pollIntervalMs);
    this.syncNow();
  }

  stop() {
    this.enabled = false;
    this.events?.removeEventListener('session-saved', this._onSaved);
    if (typeof window !== 'undefined') window.removeEventListener('online', this._onOnline);
    clearInterval(this._timer);
    clearTimeout(this._debounce);
    this._timer = null;
    this._debounce = null;
  }

  schedule(delayMs = 0) {
    if (!this.enabled || this.halted) return;
    clearTimeout(this._debounce);
    this._debounce = setTimeout(() => this.syncNow(), delayMs);
  }

  /** Clear a halt after the user has signed in again. Does not itself assume that worked. */
  resume() {
    this.halted = false;
    this._setState(SYNC_STATE.IDLE);
    return this.syncNow();
  }

  /** Acknowledge the conflicts so the header stops shouting. The records themselves stay. */
  acknowledgeConflicts() {
    this.conflicts = [];
    if (this.state === SYNC_STATE.CONFLICT) this._setState(SYNC_STATE.IDLE);
  }

  async syncNow({ force = false } = {}) {
    if (this._running) return this._running;
    if (this.halted && !force) return this.status();
    this._running = this._run().finally(() => { this._running = null; });
    return this._running;
  }

  async _run() {
    this._setState(SYNC_STATE.SYNCING);
    const result = { pushed: 0, pulled: 0, conflicts: 0, rejected: 0, at: this.now() };

    try {
      const localRows = await this.store.listSessions();
      const records = await this.store.listSyncRecords();

      // A conflicted session is quarantined, not retried. Two devices disagreeing about what a
      // session id means is a real anomaly and it needs a person, not another PUT. The rest of the
      // queue carries on, because one bad id must not stop a family's whole record from syncing.
      const quarantined = [...records.values()]
        .filter((r) => r.status === 'conflict' || r.status === 'rejected')
        .map((r) => r.session_id);

      const listed = await this._attempt(() => this.transport.listSessions());
      if (listed.kind !== 'ok') return this._finishWith(listed, result);

      const remoteRows = Array.isArray(listed.data?.sessions) ? listed.data.sessions : [];
      const remoteById = new Map(remoteRows.map((r) => [r.session_id, r]));
      const rowsById = new Map(localRows.map((r) => [r.session_id, r]));

      const { push, pull } = planSync([...rowsById.keys()], [...remoteById.keys()], { skip: quarantined });

      // Anything the server already has is marked synced even though nothing was uploaded, so the
      // history screen tells the truth on a device that only ever pulls.
      for (const id of rowsById.keys()) {
        if (remoteById.has(id) && !records.has(id)) {
          await this.store.setSyncRecord(id, { status: 'synced', syncedAt: this.now(), httpStatus: 200 });
        }
      }

      for (const id of push) {
        const outcome = await this._pushOne(id, rowsById.get(id));
        if (outcome.fatal) return this._finishWith(outcome.verdict, result);
        if (outcome.pushed) result.pushed++;
        if (outcome.conflict) result.conflicts++;
        if (outcome.rejected) result.rejected++;
      }

      for (const id of pull) {
        const outcome = await this._pullOne(id, remoteById.get(id));
        if (outcome.fatal) return this._finishWith(outcome.verdict, result);
        if (outcome.pulled) result.pulled++;
      }

      this.lastSuccessAt = this.now();
      this.lastRun = result;
      this._setState(this.conflicts.length ? SYNC_STATE.CONFLICT : SYNC_STATE.IDLE);
      return this.status();
    } catch (err) {
      // A storage failure is not a sync failure, but it is not something to swallow either.
      this.lastRun = result;
      this._setState(SYNC_STATE.OFFLINE, err?.message ?? String(err));
      return this.status();
    }
  }

  async _pushOne(id, row) {
    const beats = await this.store.getBeats(id);
    const body = { row: wireRow(row), beats: wireBeats(beats) };
    const verdict = await this._attempt(() => this.transport.putSession(id, body));

    if (verdict.kind === 'ok') {
      // 201 stored, 200 already there and identical. Both are success and both are idempotent,
      // which is exactly why a retry of an interrupted push is safe.
      await this.store.setSyncRecord(id, { status: 'synced', syncedAt: this.now(), httpStatus: verdict.status });
      return { pushed: true };
    }

    if (verdict.kind === 'conflict') {
      // Nothing is written to the session or its beats. The local copy is what this device
      // recorded and the server's copy is what some other device recorded; neither is known to be
      // wrong, so neither is touched.
      await this.store.setSyncRecord(id, { status: 'conflict', at: this.now(), httpStatus: verdict.status });
      if (!this.conflicts.some((c) => c.session_id === id)) {
        this.conflicts.push({ session_id: id, at: this.now(), detail: verdict.detail });
      }
      return { conflict: true };
    }

    if (isFatal(verdict.kind)) return { fatal: true, verdict };

    // bad-request, not-found, unexpected: deterministic. Quarantine rather than loop.
    await this.store.setSyncRecord(id, {
      status: 'rejected', at: this.now(), httpStatus: verdict.status, detail: verdict.detail
    });
    return { rejected: true };
  }

  async _pullOne(id, summary) {
    const verdict = await this._attempt(() => this.transport.getBeats(id));
    if (verdict.kind === 'not-found') return {};        // gone, or never ours. Not an error.
    if (isFatal(verdict.kind)) return { fatal: true, verdict };
    if (verdict.kind !== 'ok') return {};

    this._applyingRemote = true;
    try {
      // The pulled row goes through the same column filter as an outgoing one. The contract says
      // a listing row carries "every sessions.csv column" but does not say it carries only those,
      // and a server-side extra -- `sub` above all -- must not end up in a local record and then
      // be pushed back from another device as part of the row.
      await this.store.saveSession(wireRow(summary), wireBeats(verdict.data?.beats));
    } finally {
      this._applyingRemote = false;
    }
    await this.store.setSyncRecord(id, { status: 'synced', syncedAt: this.now(), httpStatus: verdict.status });
    return { pulled: true };
  }

  /**
   * One request, retried only for the two kinds of failure that a retry can fix.
   *
   * 409 and every auth outcome return on the first attempt, which is what makes "a 409 does not
   * retry" a property of the code rather than of the caller remembering.
   */
  async _attempt(fn) {
    let verdict = null;
    for (let attempt = 0; attempt <= this.config.maxRetries; attempt++) {
      verdict = await fn();
      if (!isRetryable(verdict.kind)) return verdict;
      if (attempt === this.config.maxRetries) break;
      await this.sleep(withJitter(backoffDelayMs(attempt, this.config), this.rand, this.config.backoffJitterFraction));
    }
    return verdict;
  }

  _finishWith(verdict, result) {
    this.lastRun = result;
    if (verdict.kind === 'needs-login' || verdict.kind === 'unauthenticated') {
      this.halted = true;
      this._setState(SYNC_STATE.NEEDS_LOGIN, verdict.detail ?? 'sign in again');
    } else if (verdict.kind === 'forbidden') {
      this.halted = true;
      this._setState(SYNC_STATE.BLOCKED, verdict.detail ?? 'this account is not allowed');
    } else {
      // Retryable or odd: not halted, so the next scheduled run tries again.
      this._setState(SYNC_STATE.OFFLINE, verdict.detail ?? verdict.kind);
    }
    return this.status();
  }
}

/** Wording the UI can show without having to interpret a state machine. */
export function describeSyncState(status) {
  switch (status.state) {
    case SYNC_STATE.SYNCING: return 'Syncing';
    case SYNC_STATE.OFFLINE: return 'Offline — will retry';
    case SYNC_STATE.NEEDS_LOGIN: return 'Sign in again';
    case SYNC_STATE.BLOCKED: return 'Not allowed';
    case SYNC_STATE.CONFLICT: return `${status.conflicts.length} session${status.conflicts.length === 1 ? '' : 's'} in conflict`;
    default: return status.lastSuccessAt ? 'Synced' : 'Not synced yet';
  }
}
