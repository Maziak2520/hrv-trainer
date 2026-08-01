// Cloudflare Access token verification.
//
// This file is the entire authentication boundary. There is no second layer behind it: the app
// binds 127.0.0.1 and is served by a dedicated tunnel, but if this function returns the wrong
// answer, one family member's medical record is handed to another, or to the internet.
//
// An earlier design counted a firewall rule as a second layer. It turned out to be unbuildable,
// for three reasons worth knowing before you assume the same: a host firewall usually accepts all
// of RFC1918 already; a Docker-published port is DNAT'd through FORWARD and never traverses INPUT;
// and a Tailscale subnet router SNATs by default, so traffic from any tailnet device arrives with
// the router's address and is indistinguishable from the tunnel connector's own.
//
// Believing in a layer that does not exist is how the one that does gets built carelessly.
//
// Verification is delegated to `jose` on purpose. The one thing worth hand-rolling here is
// nothing.

import { createRemoteJWKSet, jwtVerify } from 'jose';

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

/** Distinguishable from a programming error, so a route can answer 401 without swallowing bugs. */
export class AccessDenied extends Error {
  constructor(reason, detail = null, identity = null) {
    super(reason);
    this.name = 'AccessDenied';
    this.reason = reason;
    this.detail = detail;
    // Set when the token was VALID and the app's own allowlist refused it. Carrying the identity
    // lets the response say "you are signed in as X, which is not on the list" instead of the
    // useless and actively misleading "not signed in" -- which is what a real user saw first.
    this.identity = identity;
  }
}

export const DEFAULTS = Object.freeze({
  // Pinned, not read from the token header. The Access JWKS is PUBLIC, so a verifier that trusts
  // the header's `alg` can be defeated by signing HS256 with the published RSA public key as the
  // HMAC secret -- the attacker needs no private key at all. This single line is the difference.
  algorithms: ['RS256'],

  // Access tokens are short-lived and clocks drift. 60 s, and no more: this box has no swap and
  // NTP is worth confirming separately, because a backwards-drifting clock accepts dead tokens.
  clockToleranceSec: 60,

  // How long a fetched key set is trusted, and the floor between refetches when an unknown `kid`
  // arrives. Without the cooldown, anyone who can reach the origin can force unbounded JWKS
  // fetches by sending random `kid` values and get the box rate-limited by Cloudflare -- an
  // availability attack that costs the attacker nothing.
  jwksCacheMaxAgeMs: 60 * 60 * 1000,
  jwksCooldownMs: 30 * 1000,
  jwksTimeoutMs: 5000
});

export function issuerFor(teamDomain) {
  const team = String(teamDomain || '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  if (!team) throw new Error('teamDomain is required');
  return team.includes('.') ? `https://${team}` : `https://${team}.cloudflareaccess.com`;
}

export function jwksUrlFor(teamDomain) {
  return `${issuerFor(teamDomain)}/cdn-cgi/access/certs`;
}

/**
 * Build a verifier.
 *
 * @param {object}   opts
 * @param {string}   opts.teamDomain  e.g. "acme" or "acme.cloudflareaccess.com"
 * @param {string}   opts.aud         this application's AUD tag. Per-environment: staging MUST
 *                                    have its own, or a staging token is a production credential.
 * @param {Function} [opts.keySet]    override for tests; defaults to the remote JWKS
 */
export function createAccessVerifier(opts) {
  const cfg = { ...DEFAULTS, ...opts };
  const issuer = issuerFor(cfg.teamDomain);
  if (!cfg.aud || typeof cfg.aud !== 'string') {
    throw new Error('aud is required and must be this application\'s AUD tag');
  }

  const keySet = cfg.keySet ?? createRemoteJWKSet(new URL(jwksUrlFor(cfg.teamDomain)), {
    cacheMaxAge: cfg.jwksCacheMaxAgeMs,
    cooldownDuration: cfg.jwksCooldownMs,
    timeoutDuration: cfg.jwksTimeoutMs
  });

  /**
   * Verify one token and return the identity.
   * Throws AccessDenied for anything that is not a valid token for THIS application.
   */
  async function verifyToken(token) {
    if (!token || typeof token !== 'string') {
      throw new AccessDenied('no Access token');
    }

    let payload;
    try {
      ({ payload } = await jwtVerify(token, keySet, {
        issuer,
        audience: cfg.aud,
        algorithms: cfg.algorithms,
        clockTolerance: cfg.clockToleranceSec
      }));
    } catch (err) {
      // Fail closed, always. A JWKS that cannot be fetched, a key that cannot be found, an
      // expired token and a forged signature all land here and all mean "no". There is
      // deliberately no branch in which a verification problem results in a request proceeding.
      throw new AccessDenied('token rejected', err.code ?? err.message);
    }

    // Service tokens authenticate a machine, not a person: Cloudflare sets `sub` to the EMPTY
    // STRING and puts the client id in `common_name`. Without this check every service-token
    // request collapses into one shared account keyed on '', and any code treating a falsy sub
    // as "no scoping needed" would return the whole table. This application must never be given
    // a Service Auth or Bypass policy; this is the belt for that brace.
    if (typeof payload.common_name === 'string' && payload.common_name.length > 0) {
      throw new AccessDenied('service tokens are not accepted by this application');
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      throw new AccessDenied('token has no subject');
    }

    return {
      sub: payload.sub,
      // Display only. Never an authorization input -- it is mutable and reassignable, which is
      // why `sub` is the key everywhere in the schema.
      email: typeof payload.email === 'string' ? payload.email : null,
      identityNonce: payload.identity_nonce ?? null,
      issuedAt: payload.iat ?? null,
      expiresAt: payload.exp ?? null
    };
  }

  /** Pull the token out of a Node request. Only ever from the one trustworthy header. */
  function tokenFromRequest(req) {
    const h = req?.headers?.[ACCESS_JWT_HEADER];
    if (Array.isArray(h)) throw new AccessDenied('duplicate Access token header');
    return typeof h === 'string' ? h : null;
  }

  async function verifyRequest(req) {
    return verifyToken(tokenFromRequest(req));
  }

  return { verifyToken, verifyRequest, tokenFromRequest, issuer, aud: cfg.aud };
}

/**
 * Second gate: an explicit list of who is allowed, held by the application.
 *
 * Cloudflare Access decides who may reach the origin; this decides who gets an account. They must
 * both agree. It is a cheap guard against the failure this estate has already had once -- a policy
 * loosened or attached to the wrong application -- and it means a valid token for a person nobody
 * added still gets nothing.
 */
export const ROLE_MEMBER = 'member';
export const ROLE_GUEST = 'guest';

export function createAllowlist(entries, { allowGuests = false } = {}) {
  const subs = new Set();
  const emails = new Set();
  for (const e of entries ?? []) {
    if (!e) continue;
    if (e.sub) subs.add(e.sub);
    if (e.email) emails.add(String(e.email).toLowerCase());
  }
  const empty = subs.size === 0 && emails.size === 0;

  const isMember = (identity) =>
    subs.has(identity.sub) ||
    Boolean(identity.email && emails.has(identity.email.toLowerCase()));

  return {
    empty,
    allowGuests,

    /**
     * Who is this, as far as the record is concerned?
     *
     * A member owns a record on the server. A guest owns nothing: they may use the trainer, and
     * their session data never reaches this machine. The distinction is enforced in the routes,
     * not in the browser, because a UI that merely declines to sync is one bug away from syncing.
     */
    roleFor(identity) {
      if (isMember(identity)) return ROLE_MEMBER;
      if (allowGuests) return ROLE_GUEST;
      throw new AccessDenied('not on this application\'s allowlist', null, identity);
    },
    /** Bootstrapping: with nothing configured, admit nobody. Fail closed, loudly. */
    check(identity) {
      if (empty) {
        throw new AccessDenied('no family members are configured yet — add them to the allowlist', null, identity);
      }
      if (subs.has(identity.sub)) return identity;
      if (identity.email && emails.has(identity.email.toLowerCase())) return identity;
      throw new AccessDenied('not on this application\'s allowlist', null, identity);
    }
  };
}
