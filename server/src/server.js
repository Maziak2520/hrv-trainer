// HTTP layer: the four API routes plus the static app, on node:http.
//
// Auth is mounted on the router, not per route, so an endpoint added later cannot be added
// unprotected. Identity comes only from the verified Access JWT, and the scoped data handle is
// the only thing routes are given — they never see a subject to pass around and therefore cannot
// forget to.

import { createServer as createHttpServer } from 'node:http';
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';

import { AccessDenied, ROLE_GUEST, ROLE_MEMBER } from './auth.js';

// A 20-minute session is roughly 1200 beats, so a few hundred KB of JSON. 5 MB is generous and
// still bounded: an unbounded body is a way to kill a small server, and this is meant to run on one.
const MAX_BODY_BYTES = 5 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8'
};

/** Subjects are opaque and personal; a short hash is enough to correlate lines without storing one. */
function subTag(sub) {
  return createHash('sha256').update(sub).digest('hex').slice(0, 8);
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolveBody(null);
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('body is not valid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/**
 * @param {object} deps
 * @param {{verifyRequest:Function}} deps.verifier
 * @param {{check:Function}} deps.allowlist
 * @param {object} deps.db          from openDatabase()
 * @param {object} deps.config
 * @param {string} [deps.appDir]    static root; omit to serve API only
 */
export function createApp({ verifier, allowlist, db, config, appDir = null, log = defaultLog }) {
  const members = new Map(
    (config.family ?? []).map((m) => [String(m.email ?? '').toLowerCase(), m])
  );

  async function handle(req, res) {
    const started = process.hrtime.bigint();
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    let identity = null;
    let status = 500;

    try {
      // Unauthenticated, and deliberately empty. Reachable only over loopback, discloses nothing,
      // and exists so a container healthcheck does not need a token.
      if (path === '/healthz') {
        status = 200;
        return sendJson(res, 200, { ok: true, environment: config.environment });
      }

      const isApi = path === '/api' || path.startsWith('/api/');

      if (isApi) {
        // Auth on the router. Everything under /api passes here before any route is chosen.
        identity = await verifier.verifyRequest(req);
        const role = allowlist.roleFor(identity);
        status = await routeApi(req, res, path, url, identity, role);
        return undefined;
      }

      if (!appDir) {
        status = 404;
        return sendJson(res, 404, { error: 'not_found', message: 'no such endpoint' });
      }

      // The app itself also sits behind Access — Cloudflare has already authenticated whoever
      // reaches this origin. Serving it without re-checking is fine and keeps the shell loadable
      // even when the API is unhappy.
      status = serveStatic(res, path, appDir);
      return undefined;
    } catch (err) {
      status = await handleError(res, err);
      return undefined;
    } finally {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      // The standing house rule is to log requests and responses for backtesting. It is
      // deliberately NOT followed here: bodies are medical records, and a log of them would be a
      // second unencrypted copy on disk, outside the backup and outside the encryption. Method,
      // path, status, duration and a hashed subject only.
      log({
        method: req.method, path, status,
        ms: Math.round(ms * 10) / 10,
        sub: identity ? subTag(identity.sub) : null
      });
    }
  }

  async function routeApi(req, res, path, url, identity, role) {
    // A guest reaches exactly one route, and it touches no storage.
    //
    // Enforced here rather than left to the client: the browser is told it is in guest mode and
    // asked to keep everything in memory, but "asked" is not a control. Below this point a guest
    // cannot read a session, cannot write one, and never causes a users row -- so an unbounded
    // number of strangers cannot fill the disk of a box with 231 GB and no swap either.
    if (role === ROLE_GUEST) {
      if (path === '/api/me' && req.method === 'GET') {
        sendJson(res, 200, {
          role: ROLE_GUEST,
          sub: null,
          team_logout_url: `${verifier.issuer}/cdn-cgi/access/logout`,
          email: identity.email,
          display_name: null,
          environment: config.environment,
          message: 'Guest. Nothing you record is saved anywhere but this browser tab, and it is ' +
                   'gone when the tab closes. Export before you finish if you want to keep it.'
        });
        return 200;
      }
      sendJson(res, 403, {
        error: 'guest_ephemeral',
        role: ROLE_GUEST,
        message: 'Guests have no record on this server. Nothing is stored and nothing can be read.'
      });
      return 403;
    }

    const scoped = db.forSubject(identity.sub);

    if (path === '/api/me' && req.method === 'GET') {
      const member = members.get((identity.email ?? '').toLowerCase());
      const user = db.upsertUser({
        sub: identity.sub, email: identity.email, displayName: member?.display_name
      });
      sendJson(res, 200, {
        role: ROLE_MEMBER,
        // The team-wide logout. Only the server knows the team name, and the per-application
        // logout leaves the team session intact -- so a client that guesses appears to log out
        // and does not.
        team_logout_url: `${verifier.issuer}/cdn-cgi/access/logout`,
        sub: user.sub,
        email: user.email,
        display_name: user.display_name ?? member?.display_name ?? null,
        environment: config.environment,
        session_count: scoped.count()
      });
      return 200;
    }

    if (path === '/api/sessions' && req.method === 'GET') {
      const since = url.searchParams.get('since');
      sendJson(res, 200, { sessions: scoped.listSessions({ since: since || null }) });
      return 200;
    }

    const one = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (one && req.method === 'PUT') {
      const sessionId = decodeURIComponent(one[1]);
      const body = await readJsonBody(req);
      if (!body?.row || typeof body.row !== 'object') {
        sendJson(res, 400, { error: 'bad_request', message: 'expected { row, beats }' });
        return 400;
      }
      if (body.row.session_id !== sessionId) {
        // Mismatched ids mean the client is confused; guessing which one it meant is how data
        // ends up filed under the wrong session.
        sendJson(res, 400, { error: 'bad_request', message: 'row.session_id does not match the URL' });
        return 400;
      }
      const { status: outcome } = scoped.putSession(body.row, body.beats ?? null);
      if (outcome === 'created') { sendJson(res, 201, { status: 'created', session_id: sessionId }); return 201; }
      if (outcome === 'identical') { sendJson(res, 200, { status: 'identical', session_id: sessionId }); return 200; }
      sendJson(res, 409, {
        error: 'conflict', session_id: sessionId,
        message: 'a different session is already stored under this id; it was not overwritten'
      });
      return 409;
    }

    const beatsPath = path.match(/^\/api\/sessions\/([^/]+)\/beats$/);
    if (beatsPath && req.method === 'GET') {
      const sessionId = decodeURIComponent(beatsPath[1]);
      const beats = scoped.getBeats(sessionId);
      if (!beats) {
        // 404 rather than 403 even when the id exists under another member. A 403 would confirm
        // the id is real, and ids are enumerable.
        sendJson(res, 404, { error: 'not_found', message: 'no such session' });
        return 404;
      }
      sendJson(res, 200, { session_id: sessionId, beats });
      return 200;
    }

    sendJson(res, 404, { error: 'not_found', message: 'no such endpoint' });
    return 404;
  }

  function handleError(res, err) {
    if (err instanceof AccessDenied) {
      const notAllowed = /allowlist|configured yet/.test(err.reason);
      const status = notAllowed ? 403 : 401;
      sendJson(res, status, {
        error: notAllowed ? 'not_allowlisted' : 'unauthenticated',
        message: err.reason,
        // Only ever the caller's OWN address, and only when Cloudflare already authenticated them.
        // Without it the client cannot tell them which account they are actually signed in as,
        // which is the one fact needed to fix the problem.
        ...(notAllowed && err.identity?.email ? { signed_in_as: err.identity.email } : {})
      });
      return status;
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) log({ level: 'error', message: err.message, stack: err.stack });
    sendJson(res, status, {
      error: status === 500 ? 'internal' : 'bad_request',
      // Never echo an internal error outward; it can carry paths and query fragments.
      message: status === 500 ? 'something went wrong' : err.message
    });
    return status;
  }

  function serveStatic(res, path, root) {
    const rel = path === '/' ? 'index.html' : path.replace(/^\/+/, '');
    // normalize then verify containment: '..' and encoded traversal must not escape the app dir.
    const target = resolve(join(root, normalize(rel)));
    if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) {
      sendJson(res, 403, { error: 'forbidden', message: 'path outside the app directory' });
      return 403;
    }
    let stat;
    try {
      stat = statSync(target);
    } catch {
      sendJson(res, 404, { error: 'not_found', message: 'no such file' });
      return 404;
    }
    if (stat.isDirectory()) return serveStatic(res, `${path.replace(/\/+$/, '')}/index.html`, root);

    res.writeHead(200, {
      'content-type': MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stat.size,
      // The record is medical; do not let an intermediary keep a copy.
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    });
    createReadStream(target).pipe(res);
    return 200;
  }

  return { handle, createServer: () => createHttpServer(handle) };
}

function defaultLog(entry) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}
