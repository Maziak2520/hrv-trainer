// Storage. SQLite via node:sqlite — a Node built-in, so the server's only dependency stays `jose`.
//
// The single most important property of this file: THERE IS NO WAY TO READ SESSION DATA WITHOUT A
// SUBJECT. Every statement touching `sessions` or `beats` lives inside `forSubject()` and carries
// `sub = ?`. A route cannot forget the scope, because there is no unscoped call to make.
//
// That is deliberate rather than stylistic. Session ids are timestamped and therefore enumerable,
// so `GET /api/sessions/:id/beats` is a textbook IDOR: the natural implementation is
// `WHERE session_id = ?`, "because ids are unique anyway", and it hands one family member another
// member's raw beat-to-beat record. Remembering a predicate on four routes today and nine later
// is not a control. `tests/db.test.js` asserts the property against the source text, so it cannot
// rot silently.

import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = FULL;

CREATE TABLE IF NOT EXISTS users (
  sub          TEXT PRIMARY KEY,
  email        TEXT,
  display_name TEXT,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL
);

-- The summary row is stored whole as JSON, with the handful of fields worth indexing lifted out
-- alongside it. The analysis pipeline gains columns as it learns things (rr_ticks, simulated,
-- resp_rate_bpm all arrived after v1), and a wide table would need a migration each time for no
-- benefit, so the row is stored whole and the few fields worth indexing are lifted out.
CREATE TABLE IF NOT EXISTS sessions (
  sub              TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  start_time       TEXT NOT NULL,
  protocol         TEXT NOT NULL,
  analysis_version TEXT,
  device           TEXT,
  simulated        INTEGER NOT NULL DEFAULT 0,
  row_json         TEXT NOT NULL,
  content_hash     TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (sub, session_id)
);

CREATE INDEX IF NOT EXISTS sessions_by_time ON sessions (sub, start_time);

CREATE TABLE IF NOT EXISTS beats (
  sub        TEXT NOT NULL,
  session_id TEXT NOT NULL,
  beats_json TEXT NOT NULL,
  PRIMARY KEY (sub, session_id),
  FOREIGN KEY (sub, session_id) REFERENCES sessions (sub, session_id) ON DELETE CASCADE
);
`;

/** Stable stringify, so the content hash of the same data is the same string every time. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * Drop fields that carry no information, so "absent" and "blank" hash the same.
 *
 * Throughout this record, an empty value means *not measured* and never zero — a morning reading
 * has no `paced_rate_bpm`, a paced session has no `resp_rate_bpm`. Two clients can therefore
 * describe the identical session differently and both be right: one sends `notes: ""`, the other
 * omits `notes` entirely.
 *
 * Without this, those two hash differently, the second upload is a 409, and the client is told its
 * own session conflicts with itself — a conflict it must never retry and cannot resolve. Any change
 * to the column list would set it off across every device that had not updated yet. Comparing raw
 * bodies would make JSON key order part of the wire contract too, which is why `canonicalJson`
 * sorts. Numbers need no special handling: JSON.parse has already normalised `26.20` to `26.2`
 * before it reaches here.
 */
export function normaliseForHash(value) {
  if (Array.isArray(value)) return value;
  if (value === null || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (v === undefined || v === null || v === '') continue;
    out[key] = normaliseForHash(v);
  }
  return out;
}

export function contentHash(row, beats) {
  return createHash('sha256')
    .update(canonicalJson({ row: normaliseForHash(row), beats: normaliseForHash(beats) }))
    .digest('hex');
}

export function openDatabase(path, { nowIso = () => new Date().toISOString() } = {}) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);

  const stmt = {
    upsertUser: db.prepare(`
      INSERT INTO users (sub, email, display_name, first_seen, last_seen)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sub) DO UPDATE SET
        email = excluded.email,
        display_name = COALESCE(excluded.display_name, users.display_name),
        last_seen = excluded.last_seen`),
    getUser: db.prepare('SELECT sub, email, display_name, first_seen, last_seen FROM users WHERE sub = ?'),

    listAll: db.prepare(`SELECT row_json FROM sessions WHERE sub = ? ORDER BY start_time`),
    listSince: db.prepare(`SELECT row_json FROM sessions WHERE sub = ? AND start_time >= ? ORDER BY start_time`),
    getOne: db.prepare('SELECT row_json, content_hash FROM sessions WHERE sub = ? AND session_id = ?'),
    getBeats: db.prepare('SELECT beats_json FROM beats WHERE sub = ? AND session_id = ?'),
    insertSession: db.prepare(`
      INSERT INTO sessions (sub, session_id, start_time, protocol, analysis_version, device,
                            simulated, row_json, content_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertBeats: db.prepare('INSERT INTO beats (sub, session_id, beats_json) VALUES (?, ?, ?)'),
    countFor: db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE sub = ?')
  };

  function upsertUser({ sub, email, displayName }) {
    const now = nowIso();
    stmt.upsertUser.run(sub, email ?? null, displayName ?? null, now, now);
    return stmt.getUser.get(sub);
  }

  /**
   * The only door to session data. Everything below closes over `sub`; callers never pass one.
   */
  function forSubject(sub) {
    if (typeof sub !== 'string' || sub.length === 0) {
      // Belt for the verifier's brace. An empty sub is what a Cloudflare service token produces,
      // and it must never reach a query, where it would silently become a shared bucket.
      throw new Error('forSubject requires a non-empty subject');
    }

    return {
      sub,

      listSessions({ since = null } = {}) {
        const rows = since ? stmt.listSince.all(sub, since) : stmt.listAll.all(sub);
        return rows.map((r) => JSON.parse(r.row_json));
      },

      count() {
        return stmt.countFor.get(sub).n;
      },

      getBeats(sessionId) {
        const r = stmt.getBeats.get(sub, sessionId);
        return r ? JSON.parse(r.beats_json) : null;
      },

      /**
       * Append-only upsert.
       *
       * Returns 'created', 'identical' or 'conflict'. Never overwrites. A retried upload is
       * idempotent; a genuinely different body under an id that already exists is refused, because
       * two devices disagreeing about a session id is an anomaly worth surfacing rather than a
       * race to be resolved by whoever wrote last. Last-writer-wins here would let a device whose
       * local store had just been evicted push that emptiness over real history.
       */
      putSession(row, beats) {
        const sessionId = row?.session_id;
        if (!sessionId) throw new Error('row.session_id is required');

        // `sub` is never taken from the caller's payload. Strip it, so a crafted body cannot
        // write into someone else's record even if a route forgets to sanitise.
        const clean = { ...row };
        delete clean.sub;
        clean.session_id = sessionId;

        const hash = contentHash(clean, beats ?? null);
        const existing = stmt.getOne.get(sub, sessionId);
        if (existing) {
          return { status: existing.content_hash === hash ? 'identical' : 'conflict', sessionId };
        }

        const tx = db.prepare('BEGIN IMMEDIATE');
        tx.run();
        try {
          stmt.insertSession.run(
            sub, sessionId,
            String(clean.start_time ?? ''), String(clean.protocol ?? 'unknown'),
            clean.analysis_version ?? null, clean.device ?? null,
            clean.simulated ? 1 : 0,
            JSON.stringify(clean), hash, nowIso()
          );
          if (beats) stmt.insertBeats.run(sub, sessionId, JSON.stringify(beats));
          db.prepare('COMMIT').run();
        } catch (err) {
          db.prepare('ROLLBACK').run();
          throw err;
        }
        return { status: 'created', sessionId };
      }
    };
  }

  /**
   * Consistent snapshot of a live database, for the backup push. One call, no server, no
   * credentials — which is most of why SQLite was chosen for this box.
   */
  async function snapshot(destPath) {
    const { backup } = await import('node:sqlite');
    await backup(db, destPath);
    return destPath;
  }

  return {
    upsertUser,
    forSubject,
    snapshot,
    close: () => db.close(),
    // Escape hatch for migrations and tests only. Named so that using it in a route looks wrong.
    unsafeRawHandleForMigrationsOnly: db
  };
}
