// Who is signed in, and what sync is actually doing.
//
// Both are shown permanently in the header rather than on a settings screen, for the same reason
// the simulated-data chip is shown on every screen that displays a number: a record that is
// quietly not syncing, or is syncing under the wrong name, looks exactly like one that is fine.
// The state shown here is the client's real state and never an optimistic one -- "Synced" appears
// only after a run that actually succeeded.

import { SYNC_STATE, describeSyncState } from '../sync.js';
import { el, clear, setText } from './dom.js';

/** Which chip colour a sync state deserves. Only two states are genuinely bad. */
function toneFor(state) {
  switch (state) {
    case SYNC_STATE.NEEDS_LOGIN:
    case SYNC_STATE.BLOCKED:
    case SYNC_STATE.CONFLICT:
      return 'bad';
    case SYNC_STATE.OFFLINE:
      return 'warn';
    case SYNC_STATE.SYNCING:
      return 'off';
    default:
      return 'ok';
  }
}

/** "just now" / "14 min ago" / a date once it stops being a useful relative time. */
export function fmtAgo(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp)) return 'never';
  const sec = Math.max(0, Math.round((now - timestamp) / 1000));
  if (sec < 45) return 'just now';
  if (sec < 5400) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
  return new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ');
}

/** The person, in the shortest honest form. Display name, then email, then the raw subject. */
export function describeIdentity(identity) {
  if (!identity) return 'Not signed in';
  return identity.display_name || identity.email || identity.sub || 'Signed in';
}

/**
 * The header widget.
 *
 * @param {object} opts
 * @param {object|null} opts.sync     a SyncClient, or null when sync is not running at all
 * @param {object|null} opts.identity what GET /api/me returned, or null
 * @param {object} opts.verdict       the identity check from the store
 * @param {object} opts.persistence   what navigator.storage.persist() actually granted
 * @param {object|null} [opts.guest]  the guest context when the server said role: guest
 */
export function createAccountBar({ sync, identity, verdict, persistence, guest = null, onSignOut = null, now = () => Date.now() }) {
  const who = el('span', { class: 'chip', text: describeIdentity(identity) });
  const state = el('span', { class: 'chip off', text: 'Sync off' });
  const node = el('div', { id: 'app-account' }, who, state);

  // Only shown when there is actually a session to end. Without this the app had no sign-out at
  // all, which made switching account genuinely impossible from inside the UI -- the first person
  // to try was auto-signed-in as the wrong identity and had nowhere to go.
  if (identity && onSignOut) {
    const out = el('button', { class: 'linkish', title: 'End the Cloudflare session for every app on this team' }, 'Sign out');
    out.addEventListener('click', () => onSignOut());
    node.appendChild(out);
  }

  function refresh() {
    if (guest) {
      // The chip is the part that is on screen when the banner is not, so it says the consequence
      // rather than the role: "Guest" alone reads like a permission level, and the thing that must
      // land is that nothing is being kept. Counted, because a number is harder to skim past.
      const n = guest.store?.sessionCount?.() ?? 0;
      setText(who, guest.email || 'Guest');
      who.className = 'chip warn';
      setText(state, n ? `Guest · nothing saved · ${n} in this tab` : 'Guest · nothing saved');
      state.className = 'chip bad';
      state.title = guest.message ?? '';
      return;
    }

    setText(who, describeIdentity(identity));
    who.className = identity ? 'chip live' : 'chip off';

    if (!sync || !sync.enabled) {
      // Not an error, and it must not be dressed as one: nobody has signed in, so there is
      // nowhere to sync to and the record is simply local.
      setText(state, verdict.status === 'local-only' ? 'This device only' : 'Sync off');
      state.className = 'chip off';
      state.title = verdict.message;
      return;
    }

    const status = sync.status();
    const parts = [describeSyncState(status)];
    if (status.lastSuccessAt && status.state !== SYNC_STATE.SYNCING) {
      parts.push(fmtAgo(status.lastSuccessAt, now()));
    }
    setText(state, parts.join(' · '));
    state.className = `chip ${toneFor(status.state)}`;
    state.title = [
      status.lastError ? `Last problem: ${status.lastError}` : null,
      persistence.granted
        ? 'This browser has agreed to keep the local copy.'
        : 'This browser has NOT promised to keep the local copy — the export and the server copy are the durable ones.'
    ].filter(Boolean).join('\n');
  }

  const onChange = () => refresh();
  sync?.addEventListener('change', onChange);
  refresh();

  return {
    node,
    refresh,
    destroy() { sync?.removeEventListener('change', onChange); }
  };
}

/**
 * The blocking screen when this device's data belongs to somebody else.
 *
 * Deliberately a dead end with one way out. Syncing would file one person's sessions under another
 * person's subject, and the API has no DELETE, so there would be no way to take it back. Nothing
 * is wiped without the button being pressed: the data is still someone's record.
 */
/**
 * Authenticated by Cloudflare, refused by this application's own allowlist.
 *
 * A dead end, not a degraded mode. The first real login hit this and the app showed a working
 * screen saying "Not signed in", which was wrong twice over: the person WAS signed in, and the app
 * let them wander around a UI that could never save anything. Someone not on the list has no
 * business inside the application at all -- so nothing renders but this.
 *
 * There is no "clear data" action here on purpose. Unlike the identity-mismatch case there is no
 * local record to rescue or destroy: this browser never had an accepted identity, so the only
 * useful thing to do is sign in as someone who is on the list, or ask to be added.
 */
export function renderNotAllowlisted({ signedInAs, message, onSignInAsSomeoneElse }) {
  const again = el('button', { class: 'primary' }, 'Sign in as someone else');
  again.addEventListener('click', () => onSignInAsSomeoneElse());

  return el('section', { class: 'stack' },
    el('div', { class: 'panel stack' },
      el('h1', { text: 'This account does not have access' }),
      el('div', { class: 'notice bad', text: message ?? 'Not on this application\'s list.' }),
      el('p', {},
        'You are signed in as ',
        el('strong', { text: signedInAs || 'an unrecognised account' }),
        '. That account passed the Cloudflare login, but it is not on this application\'s own ' +
        'list of people, so it has no record here and cannot create one.'),
      el('p', { class: 'muted' },
        'Both checks have to agree: Cloudflare decides who may reach the app, and the app keeps ' +
        'its own list of whose record exists. That is deliberate — it means a login policy ' +
        'loosened by mistake is not enough on its own to get in.'),
      el('h2', { text: 'What to do' }),
      el('p', {},
        'If you have more than one account, sign in with the one you use for this. Otherwise ask ' +
        'to be added to ',
        el('code', { text: 'server/config/family.json' }),
        ' — being allowed through the Cloudflare login is not the same as being on that list.'),
      el('p', { class: 'muted' },
        'Signing out below ends the Cloudflare session for every app on this team. If Google then ' +
        'signs you straight back in as the same person without asking, it is because that browser ' +
        'has only one Google account active — Google skips the chooser when there is nothing to ' +
        'choose. Either add the other account to this browser, or use a separate browser profile ' +
        'for it, which is the tidier answer when several people share a machine.'),
      el('div', { class: 'row' }, again)));
}

export function renderIdentityMismatch({ verdict, storedIdentity, identity, dbName, onClear }) {
  const clearBtn = el('button', { class: 'stop' }, 'Clear this device\'s data');
  clearBtn.addEventListener('click', async () => {
    const ok = window.confirm(
      'This deletes every session and every raw interval stored in this browser for ' +
      `${describeIdentity(storedIdentity)}. It cannot be undone from here, and anything that was ` +
      'never exported or synced is gone. Continue?');
    if (!ok) return;
    clearBtn.disabled = true;
    await onClear();
  });

  return el('section', { class: 'stack' },
    el('div', { class: 'panel stack' },
      el('h1', { text: 'This device holds someone else\'s record' }),
      el('div', { class: 'notice bad', text: verdict.message }),
      el('p', {},
        `The data in this browser was recorded by ${describeIdentity(storedIdentity)}. `,
        `You are signed in as ${describeIdentity(identity)}.`),
      el('p', { class: 'muted' },
        'Nothing has been uploaded and nothing has been deleted. Sync is stopped until this is ' +
        'resolved, because uploading these sessions would attach one person\'s heart-rate record ' +
        'to another person\'s name, and the server has no way to remove a session once it is there.'),
      el('h2', { text: 'What to do' }),
      el('p', {},
        'If this browser profile belongs to the other person, sign out and let them sign in — ' +
        'their data is safe where it is. If this is your machine and the other person was only ' +
        'borrowing it, ask them to export or sync their sessions first, then clear the device.'),
      el('div', { class: 'row' }, clearBtn),
      el('p', { class: 'small muted', text: `Local database: ${dbName}` })
    ));
}

/**
 * The offer to adopt sessions recorded before anyone signed in.
 *
 * Explicit, and never automatic. On a shared laptop the person who recorded offline and the person
 * who signs in first are routinely not the same person, and adopting silently would be the very
 * mis-attribution the per-identity databases exist to prevent.
 */
export function renderClaimOffer({ count, identity, onClaim, onDecline }) {
  const node = el('div', { class: 'notice warn claim-offer' });
  const busy = (on) => { for (const b of node.querySelectorAll('button')) b.disabled = on; };

  const claim = el('button', { class: 'primary' }, `Yes, they are mine`);
  claim.addEventListener('click', async () => { busy(true); await onClaim(); });

  const decline = el('button', {}, 'No, leave them alone');
  decline.addEventListener('click', async () => { busy(true); await onDecline(); });

  node.append(
    el('p', {},
      `${count} session${count === 1 ? '' : 's'} ${count === 1 ? 'was' : 'were'} recorded on this ` +
      `device before anyone signed in. Add ${count === 1 ? 'it' : 'them'} to ` +
      `${describeIdentity(identity)}'s record?`),
    el('p', { class: 'small muted' },
      'Only say yes if you recorded them. Once they carry a name they can be uploaded, and the ' +
      'server has no way to remove a session afterwards. Saying no leaves them exactly where ' +
      'they are — nothing is deleted either way.'),
    el('div', { class: 'row' }, claim, decline)
  );
  return node;
}

/**
 * The guest banner. Permanent, not a toast, and not dismissible.
 *
 * This is the most important thing in guest mode. A toast scrolls away and a message on the home
 * screen is not on screen during the ten minutes that matter, so the same fact is said in three
 * places at once: here, in the header chip, and on the session screen itself. The failure being
 * designed against is specific -- somebody breathes for twenty minutes, presses Stop, and only then
 * discovers there is nothing to look back at.
 *
 * The headline is deliberately separate from `.guest-detail`: during a session the app hides its
 * chrome, and app.css keeps this banner visible but collapses the detail, so the one sentence that
 * matters survives a screen with no room for the rest.
 *
 * The download button is here rather than only on the results screen because a guest may record
 * several sessions in one tab, and the moment they think to keep them is not necessarily the moment
 * one finishes.
 */
export function renderGuestBanner({ message, sessionCount = 0, unexportedCount = 0, onDownload = null }) {
  const detail = el('div', { class: 'stack guest-detail' });

  if (sessionCount > 0) {
    const download = el('button', { class: 'primary' },
      `Download ${sessionCount === 1 ? 'the session' : `all ${sessionCount} sessions`} as CSV`);
    if (onDownload) download.addEventListener('click', () => onDownload());
    detail.append(
      el('p', {},
        `${sessionCount} session${sessionCount === 1 ? '' : 's'} recorded in this tab. `,
        unexportedCount > 0
          ? el('strong', { text: `${unexportedCount} of them ${unexportedCount === 1 ? 'has' : 'have'} not been downloaded yet.` })
          : 'All of them have been downloaded.'),
      el('div', { class: 'row' }, download)
    );
  }

  detail.appendChild(el('p', { class: 'small muted' },
    'There is no copy on the server and none in this browser\'s storage — no account here means no ' +
    'record here, by design. A download is the only thing that outlives this tab. The analysis, the ' +
    'exercises and the raw intervals are all exactly the same as a family member\'s; only where they ' +
    'end up is different.'));

  return el('div', { class: 'notice bad guest-banner' },
    el('p', { class: 'guest-headline' },
      el('strong', { text: 'Nothing here is being saved. ' }),
      message ?? 'This tab is the only place these sessions exist, and closing it loses them.'),
    detail);
}

/** A one-line banner for a sync state the user has to act on. Returns null when there is nothing to say. */
export function renderSyncAlert({ sync, onSignIn }) {
  const status = sync.status();
  if (status.state === SYNC_STATE.NEEDS_LOGIN) {
    const again = el('button', { class: 'primary' }, 'Sign in again');
    again.addEventListener('click', onSignIn);
    return el('div', { class: 'notice bad' },
      el('p', {}, 'Your sign-in has expired, so nothing is being synced. Sessions are still being ' +
        'recorded and saved on this device — none of them will be lost.'),
      el('div', { class: 'row' }, again));
  }
  if (status.state === SYNC_STATE.BLOCKED) {
    return el('div', { class: 'notice bad' },
      el('p', {}, 'This account is not on the allowlist for this app, so nothing is being synced. ' +
        'Sessions are still recorded and saved on this device.'));
  }
  if (status.state === SYNC_STATE.CONFLICT) {
    const dismiss = el('button', {}, 'Understood');
    dismiss.addEventListener('click', () => sync.acknowledgeConflicts());
    const ids = status.conflicts.map((c) => c.session_id).join(', ');
    return el('div', { class: 'notice bad' },
      el('p', {}, `The server already holds a different session under ${status.conflicts.length === 1 ? 'this id' : 'these ids'}: ${ids}.`),
      el('p', { class: 'small muted' },
        'Nothing has been overwritten on either side. This means two devices disagree about what ' +
        'a session id refers to, which is worth looking at rather than retrying — it is usually a ' +
        'device whose clock was wrong. The local copy is untouched and can still be exported.'),
      el('div', { class: 'row' }, dismiss));
  }
  return null;
}

/** Replace the contents of a mount point with whatever the current alert is, if any. */
export function mountAlert(container, alert) {
  clear(container);
  if (alert) container.appendChild(alert);
}
