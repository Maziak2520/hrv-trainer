// App shell: one beat source, a hash router, and four views.
//
// The beat source outlives the views deliberately — connecting the sensor on the home screen and
// then walking into a session must not drop the connection, and Web Bluetooth cannot be
// reconnected without another user gesture.
//
// Boot order matters and is not negotiable. The identity is resolved and the right database opened
// BEFORE the first render, because every view reads sessions on mount and a view that renders
// first would read the wrong person's record — briefly, but visibly, and on a shared laptop that
// is the whole failure this was built to stop. Everything after that point is allowed to fail:
// no identity, no server, no network all end in a working local-only app.

import { BeatSource } from './ui/beat-source.js';
import { renderHome } from './ui/home.js';
import { createSessionView } from './ui/session-view.js';
import { renderHistory } from './ui/history.js';
import { renderAbout } from './ui/about.js';
import { el, clear, toast } from './ui/dom.js';
import {
  useIdentity, syncStoreAdapter, storeEvents, storagePersistence,
  claimLocalStore, declineLocalStore, clearDeviceData, currentDbName,
  useEphemeralStore, isEphemeral, EPHEMERAL_VERDICT,
  sessionsToCsv, beatsToCsv, downloadCsv
} from './store.js';
import { accessModeFor, createEphemeralStore, ROLE_GUEST } from './guest.js';
import { createTransport, SyncClient } from './sync.js';
import {
  createAccountBar, renderIdentityMismatch, renderNotAllowlisted, renderClaimOffer,
  renderSyncAlert, renderGuestBanner, mountAlert
} from './ui/account.js';

// Proof of life, taken before anything else can fail. If the module graph did not link, this never
// runs and the fallback in index.html stays visible instead of a blank page.
document.getElementById('boot-fallback')?.remove();

const source = new BeatSource();
const outlet = document.getElementById('view');
const nav = document.getElementById('app-nav');
const header = document.getElementById('app-header');
const banner = document.getElementById('app-banner');

let current = null;
let rendering = false;

let sync = null;
let identity = null;
let verdict = null;
let accountBar = null;
let claimOffer = null;
let blocked = null;      // the mismatch verdict, when this device is refusing to proceed
let refused = null;      // set when the server said 403: authenticated, but not on the allowlist
let guest = null;        // set when the server said role: guest. Nothing is stored, nothing syncs

function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function reload() {
  render();
}

function parseRoute() {
  const raw = (location.hash || '#/').replace(/^#/, '');
  const parts = raw.split('/').filter(Boolean);
  if (!parts.length) return { name: 'home' };
  if (parts[0] === 'session' && parts[1]) return { name: 'session', protocolId: decodeURIComponent(parts[1]) };
  if (parts[0] === 'history') return { name: 'history' };
  if (parts[0] === 'about') return { name: 'about' };
  return { name: 'home' };
}

function markNav(name) {
  for (const a of nav.querySelectorAll('a')) {
    if (a.dataset.route === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

async function render() {
  if (rendering) return;
  rendering = true;
  const route = parseRoute();
  try {
    current?.destroy?.();
    current = null;
    clear(outlet);
    markNav(route.name);

    let view;
    if (refused) {
      // Authenticated but not on this application's list. No route renders: an account with no
      // record here should not be walking around the app discovering that nothing saves.
      view = { node: renderNotAllowlisted({ ...refused, onSignInAsSomeoneElse: signOutAndBack }) };
    } else if (blocked) {
      // A dead end on purpose: no route may reach the data while it belongs to someone else.
      view = { node: renderIdentityMismatch({ ...blocked, onClear: clearThisDevice }) };
    } else if (route.name === 'session') view = createSessionView({ protocolId: route.protocolId, source, navigate, reload, guest });
    else if (route.name === 'history') view = await renderHistory({ source, navigate, guest });
    else if (route.name === 'about') view = renderAbout({ source, navigate });
    else view = await renderHome({ source, navigate, guest });

    current = view;
    clear(outlet);
    outlet.appendChild(view.node);
    // Canvases size themselves from their CSS box, which does not exist until they are in the
    // document, so any first draw has to happen after the mount.
    view.mounted?.();
    window.scrollTo(0, 0);
  } catch (err) {
    clear(outlet);
    outlet.appendChild(el('div', { class: 'panel stack' },
      el('h1', { text: 'Something broke' }),
      el('p', { class: 'muted', text: String(err && err.stack ? err.stack : err) }),
      el('button', { class: 'primary', onClick: () => navigate('#/') }, 'Back to home')));
    console.error(err);
  } finally {
    rendering = false;
  }
}

// ---------------------------------------------------------------------------
// Identity and sync
// ---------------------------------------------------------------------------

/** Reloading is how a signed-out browser gets back to the Access login page. */
function signInAgain() {
  location.reload();
}

/**
 * Cloudflare's own logout.
 *
 * The TEAM endpoint, not this app's `/cdn-cgi/access/logout`. The per-app one leaves the team
 * session intact, so the next request is silently re-authenticated as the same person and nothing
 * appears to have happened -- which is exactly what "I can't log out" looks like from the outside.
 *
 * Even this cannot force Google to offer its account chooser: if the browser has one Google account
 * active, Google signs you back in without asking. That is a browser-level fact, not something the
 * app can override, so the screens that offer this say so plainly.
 */
function signOutAndBack() {
  // The TEAM endpoint, supplied by the server, which is the only side that knows the team name.
  // Falling back to the per-app path is deliberate: it is better than nothing, but it leaves the
  // team session intact, so the next request is silently re-authenticated as the same person and
  // it looks as though logging out did nothing.
  location.href = identity?.team_logout_url ?? '/cdn-cgi/access/logout';
}

function refreshBanner() {
  // The class is what keeps this one banner on screen during a session: the session view hides the
  // header and the banner to get the chrome out of the way, and for a guest that would mean twenty
  // minutes of breathing with no indication that none of it is being kept. See app.css.
  banner.classList.toggle('guest', !!guest);

  if (blocked || refused) { clear(banner); return; }

  if (guest) {
    // Never dismissible and never replaced by anything else. A guest has no sync state to report
    // and no claim to accept, so there is nothing this could be competing with.
    mountAlert(banner, renderGuestBanner({
      message: guest.message,
      sessionCount: guest.store.sessionCount(),
      unexportedCount: guest.store.unexportedIds().length,
      onDownload: () => guest.downloadSessions()
    }));
    return;
  }

  if (claimOffer) {
    mountAlert(banner, renderClaimOffer({
      count: claimOffer.count,
      identity,
      onClaim: async () => {
        const { copied } = await claimLocalStore();
        claimOffer = null;
        refreshBanner();
        toast(`${copied} session${copied === 1 ? '' : 's'} added to your record.`);
        sync?.schedule(0);
        render();
      },
      onDecline: async () => {
        await declineLocalStore();
        claimOffer = null;
        refreshBanner();
      }
    }));
    return;
  }
  const alert = sync ? renderSyncAlert({ sync, onSignIn: signInAgain }) : null;
  mountAlert(banner, alert);
  // Tag it so the in-session CSS can keep an actionable alert on screen. A session is exactly when
  // "you have been signed out" must not be invisible: the user is mid-measurement, and finding out
  // afterwards means finding out too late.
  banner.classList.toggle('alert', Boolean(alert));
}

async function clearThisDevice() {
  const name = blocked?.dbName ?? currentDbName();
  sync?.stop();
  await clearDeviceData(name);
  location.reload();
}

/**
 * Ask the server who this is.
 *
 * Every failure mode ends the same way — no identity — and that is deliberate. Offline, a
 * half-deployed server and an expired sign-in must all leave a usable app that records into the
 * local store, because the alternative is a breathing trainer that refuses to work on a train.
 */
async function resolveIdentity(transport) {
  const me = await transport.me();
  if (me.kind === 'ok' && me.data?.sub) return { identity: me.data, verdict: me };
  return { identity: null, verdict: me };
}

// ---------------------------------------------------------------------------
// Guest mode
// ---------------------------------------------------------------------------

/**
 * Download every session recorded in this tab, and remember that it happened.
 *
 * A guest's only way to keep anything, so it is offered in the banner, on the results screen and in
 * history rather than tucked away where a member's export lives. Marking the rows exported is what
 * stops the beforeunload warning nagging afterwards -- it means "the user has been given the file",
 * which is the most the browser can tell us.
 */
async function downloadGuestSessions() {
  const rows = await guest.store.listSessions();
  if (!rows.length) {
    toast('Nothing has been recorded in this tab yet, so there is nothing to download.');
    return;
  }
  downloadCsv('sessions.csv', sessionsToCsv(rows));
  guest.store.markExported(rows.map((r) => r.session_id));
  accountBar?.refresh();
  refreshBanner();
  toast(`Downloaded ${rows.length} session${rows.length === 1 ? '' : 's'}. Keep the file: this tab has the only other copy.`);
}

/** The raw intervals for one session. The audit trail, and every metric is recomputable from it. */
async function downloadGuestBeats(sessionId) {
  const beats = await guest.store.getBeats(sessionId);
  if (!beats?.rr?.length) {
    toast('No raw intervals were kept for that session.');
    return;
  }
  downloadCsv(`${sessionId}.csv`, beatsToCsv(beats));
}

/** Interrupt the close only when something would actually be lost. */
function onGuestBeforeUnload(e) {
  if (!guest?.store.needsExportWarning()) return;
  // The wording is the browser's, not ours -- every browser replaced custom text years ago. All
  // that can be done is to ask for the dialog, which is why the banner has to carry the message.
  e.preventDefault();
  e.returnValue = '';
  return '';
}

/**
 * Boot as a guest: an in-memory store, no database, no sync client.
 *
 * The order matters. The ephemeral store is installed BEFORE the first render, exactly as the
 * identity is on the member path, because every view reads sessions on mount -- and here a view
 * that rendered first would call into store.js while it was still pointing at IndexedDB, creating
 * the very database this mode exists to avoid.
 */
function bootGuest(mode) {
  guest = {
    role: ROLE_GUEST,
    email: mode.email,
    message: mode.message,
    store: createEphemeralStore(),
    downloadSessions: downloadGuestSessions,
    downloadBeats: downloadGuestBeats
  };
  useEphemeralStore(guest.store);

  // Deliberately absent, and each absence is the point:
  //   - no useIdentity(): it opens a database, and opening one creates it.
  //   - no SyncClient at all: not a stopped one, not one with an empty queue. The server answers
  //     403 guest_ephemeral to every route but /api/me, so a client could only ever fail -- and a
  //     queue that exists is a queue a later change can start.
  sync = null;

  accountBar = createAccountBar({
    sync: null,
    identity: null,
    verdict: EPHEMERAL_VERDICT,
    persistence: storagePersistence(),
    guest
  });
  header.appendChild(accountBar.node);

  // The guest store announces its own changes; storeEvents stays silent in this mode, which is what
  // makes it impossible for a guest's session to reach a sync client that somebody later adds.
  guest.store.events.addEventListener('changed', () => { accountBar?.refresh(); refreshBanner(); });
  window.addEventListener('beforeunload', onGuestBeforeUnload);

  refreshBanner();
  return true;
}

async function boot() {
  const transport = createTransport();
  let meVerdict = null;

  try {
    const resolved = await resolveIdentity(transport);
    identity = resolved.identity;
    meVerdict = resolved.verdict;
  } catch (err) {
    console.warn('could not resolve identity', err);
  }

  const mode = accessModeFor(meVerdict);

  // A 403 is the server saying "I know who you are and you are not on the list". That is not a
  // degraded mode to muddle through: stop before touching local storage at all, so no database is
  // created for an account that can never own one. Unchanged by guest mode — when guests are
  // switched off at the server, this is still exactly what a non-member gets.
  if (mode.role === 'refused') {
    refused = mode.refusal;
    render();
    return true;
  }

  if (mode.role === ROLE_GUEST) return bootGuest(mode);

  let opened;
  try {
    opened = await useIdentity(identity);
  } catch (err) {
    // The database itself would not open. Nothing below can help, and pretending otherwise would
    // put a working-looking app in front of a user whose sessions are going nowhere.
    clear(outlet);
    outlet.appendChild(el('div', { class: 'panel stack' },
      el('h1', { text: 'The local database would not open' }),
      el('p', { class: 'muted', text: String(err?.message ?? err) }),
      el('p', {}, 'Close any other tabs running this app and reload. Nothing has been lost.')));
    return false;
  }

  verdict = opened.verdict;
  claimOffer = opened.claimOffer;

  if (verdict.status === 'mismatch') {
    blocked = { verdict, storedIdentity: opened.storedIdentity, identity, dbName: opened.dbName };
  }

  sync = new SyncClient({ transport, store: syncStoreAdapter(), events: storeEvents });
  sync.addEventListener('change', () => { accountBar?.refresh(); refreshBanner(); });

  accountBar = createAccountBar({ sync, identity, verdict, persistence: storagePersistence(), onSignOut: signOutAndBack });
  header.appendChild(accountBar.node);

  if (!blocked && verdict.canSync) {
    sync.start();
  } else if (!blocked && ['needs-login', 'unauthenticated'].includes(meVerdict?.kind)) {
    // The server answered, and the answer was "sign in". Worth saying once, rather than showing an
    // app that quietly never syncs. A missing or unreachable server says nothing at all: that is
    // the ordinary state on localhost and offline, and it is not a problem to report.
    toast('Not signed in, so nothing is being synced. Sessions are being saved on this device.');
  }

  refreshBanner();
  return true;
}

// Debug handle. The app is served from localhost and only ever run by its author, and when a
// session shows no numbers the question is always "are beats arriving and is the recorder
// running" -- which is unanswerable from the DOM alone. Counting packets here turned one such
// guess into a fact in a couple of minutes.
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
  window.__hrv = {
    source,
    get view() { return current; },
    get sync() { return sync; },
    get identity() { return identity; },
    get guest() { return guest; },
    // Null in guest mode, and `ephemeral` true — the two ways of asking "is anything being written
    // to disk", answerable without going digging in devtools.
    get db() { return currentDbName(); },
    get ephemeral() { return isEphemeral(); },
    packets: 0,
    lastPacketAt: null,
    render
  };
  source.addEventListener('rr', (e) => {
    window.__hrv.packets += e.detail.intervalsMs?.length ?? 0;
    window.__hrv.lastPacketAt = performance.now();
  });
}

window.addEventListener('hashchange', render);
window.addEventListener('error', (e) => toast(`Error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => toast(`Error: ${e.reason?.message ?? e.reason}`));

// `false` means boot has already put a terminal message on screen; rendering would wipe it.
boot().then((ok) => { if (ok !== false) render(); }, (err) => { console.error(err); render(); });
