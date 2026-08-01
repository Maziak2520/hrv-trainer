// Startup configuration. Every required value comes from the environment with NO default, and a
// missing one is a loud failure at startup rather than a surprise at request time.
//
// The one place this file does more than read a variable is the bind address, because the whole
// security design rests on it -- see `resolveBind`.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FAMILY_FILE = join(HERE, '..', 'config', 'family.json');

const REQUIRED = [
  ['CF_ACCESS_TEAM_DOMAIN', 'your Cloudflare Zero Trust team, e.g. "acme" or "acme.cloudflareaccess.com"'],
  ['CF_ACCESS_AUD', 'the Application Audience (AUD) tag of THIS Access application — staging must have its own'],
  ['HRV_DB_PATH', 'absolute path to the SQLite file. A real block device with a real filesystem — never NFS or SMB, where SQLite locking is unsafe'],
  ['HRV_PORT', 'the loopback port this server listens on']
];

/**
 * The bind address is a security control, not a preference.
 *
 * The intended deployment has no firewall protecting this port, and you should assume yours does
 * not either. Two things people expect to help and which do not: a host firewall usually accepts
 * all of RFC1918 by default, and a Docker-published port is DNAT'd through FORWARD so it never
 * traverses INPUT at all. Loopback-only binding plus a co-located tunnel IS the isolation.
 *
 * Binding anywhere else silently publishes health records to every device on the network, so it
 * takes a deliberate, differently-named override and says so on the way out.
 */
function resolveBind(env, warn, { inContainer = detectContainer(env) } = {}) {
  const requested = env.HRV_BIND ?? (inContainer ? '0.0.0.0' : '127.0.0.1');
  const loopback = requested === '127.0.0.1' || requested === '::1' || requested === 'localhost';
  if (loopback && !inContainer) return requested;

  if (inContainer) {
    // Inside a container, 127.0.0.1 is the CONTAINER's loopback, which Docker's published port
    // cannot reach -- publishing DNATs to the container's bridge address, not to its loopback.
    // Binding loopback here does not harden anything; it makes the app unreachable and looks
    // exactly like a broken deployment. Discovered the first time this was actually deployed.
    //
    // So in a container the app binds all interfaces of its own network namespace, and the real
    // control moves to the PUBLISH SPEC on the host, which this process cannot see or enforce.
    // Say so, once, with the exact thing that must be true -- rather than warning on every start
    // in a way that trains everyone to ignore warnings.
    if (loopback) {
      warn(`HRV_BIND=${requested} inside a container would be unreachable from the published port; binding 0.0.0.0 within the container namespace instead`);
    }
    warn('running in a container: isolation now depends on the host publishing this port as ' +
         '"127.0.0.1:<port>:<port>" and NOT bare "<port>:<port>". Nothing in this process can ' +
         'check that. See docs/runbook-deploy.md.');
    return '0.0.0.0';
  }

  if (env.HRV_I_ACCEPT_NON_LOOPBACK_BIND !== 'yes') {
    throw new Error(
      `Refusing to bind ${requested}. Running outside a container, this app has no network-level ` +
      'protection: a host firewall typically accepts all of RFC1918 anyway, and Docker-published ' +
      'ports bypass INPUT entirely. Loopback-only plus a co-located tunnel is the isolation. ' +
      'If you genuinely mean it, set HRV_I_ACCEPT_NON_LOOPBACK_BIND=yes.'
    );
  }
  warn(`binding ${requested}, NOT loopback — the origin is reachable from the LAN and the tailnet`);
  return requested;
}

/** Docker and Podman both leave one of these behind. */
function detectContainer(env = process.env) {
  // Overridable so the behaviour is testable without a container, and so a deployment that
  // detects wrongly can be corrected without a code change.
  if (env.HRV_FORCE_CONTAINER === 'yes') return true;
  if (env.HRV_FORCE_CONTAINER === 'no') return false;
  try {
    return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
  } catch {
    return false;
  }
}

export function loadFamily(path = DEFAULT_FAMILY_FILE) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`cannot read the family allowlist at ${path}: ${err.message}`);
  }
  const members = Array.isArray(parsed?.members) ? parsed.members : null;
  if (!members || members.length === 0) {
    // An empty allowlist would admit nobody, which is the correct failure — but silently
    // admitting nobody looks identical to a broken deployment. Say which it is.
    throw new Error(`the family allowlist at ${path} has no members; nobody would be able to log in`);
  }
  for (const m of members) {
    if (!m.email && !m.sub) throw new Error(`allowlist entry needs an email or a sub: ${JSON.stringify(m)}`);
  }
  return members;
}

export function loadConfig(env = process.env, { warn = (m) => console.warn(`WARN: ${m}`) } = {}) {
  const missing = REQUIRED.filter(([k]) => !env[k] || String(env[k]).trim() === '');
  if (missing.length) {
    const lines = missing.map(([k, why]) => `  ${k} — ${why}`).join('\n');
    throw new Error(`Missing required environment variables:\n${lines}\n\nSet them in the container environment; see docs/runbook-deploy.md.`);
  }

  const port = Number(env.HRV_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`HRV_PORT must be a port number, got ${JSON.stringify(env.HRV_PORT)}`);
  }

  const dbPath = resolve(env.HRV_DB_PATH);
  if (!dbPath.startsWith('/')) throw new Error('HRV_DB_PATH must be absolute');

  return {
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN.trim(),
    aud: env.CF_ACCESS_AUD.trim(),
    dbPath,
    port,
    bind: resolveBind(env, warn),
    family: loadFamily(env.HRV_FAMILY_FILE ?? DEFAULT_FAMILY_FILE),
    // Staging and production must never share an AUD, and the environment name is written into
    // every log line so a confused deployment is visible rather than inferred.
    environment: env.HRV_ENV ?? 'production',

    // Guest mode. Defaults OFF, and must be turned on explicitly.
    //
    // With it on, anyone Cloudflare admits — which, once the policy allows an email code from any
    // address, is anyone on the internet — can use the trainer. They get no record here: no user
    // row, no sessions, no reads, nothing written. That is enforced in the routes rather than in
    // the browser, because a client that merely declines to sync is one bug away from syncing.
    //
    // Off by default because the safe direction for a flag guarding a family's medical record is
    // closed, and because turning it on widens who can reach this origin from five people to
    // everyone.
    allowGuests: env.HRV_ALLOW_GUESTS === 'yes'
  };
}
