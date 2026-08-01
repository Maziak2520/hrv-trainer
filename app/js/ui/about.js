// About. Short, and plain about what this is not.

import { el } from './dom.js';

export function renderAbout({ navigate }) {
  const node = el('section', { class: 'stack prose' },
    el('div', { class: 'spread' },
      el('h1', { text: 'About' }),
      el('button', { onClick: () => navigate('#/') }, 'Home')),

    el('div', { class: 'notice warn' },
      'Educational and self-tracking support only. Not medical advice, not a diagnosis, and not a rhythm monitor. It cannot detect or rule out an arrhythmia.'),

    el('p', {}, 'What this app does: it paces slow breathing and shows, beat by beat, how large and how smooth the resulting heart-rate wave is. That acute change is real, happens within minutes, and is the deliverable. Whether daily practice raises resting HRV weeks later is a much weaker claim, and this setup probably cannot prove it either way.'),

    el('h2', { text: 'There is no readiness score, on purpose' }),
    el('p', {}, 'No traffic light, no green morning, no single number saying how the day will go. A daily green light gets read as "I am fine" regardless of the disclaimer next to it, and for anyone with a real condition that inference can be unsafe. What you get instead is numbers, trends, and an honest statement of how small a change the record can actually detect.'),
    el('p', {}, 'For the same reason the app does not tell you to breathe faster or slower from the phase of your heart rhythm. It knows the pace it asked for, not what you actually breathed, and the sign of that correction cannot be pinned down without a respiration belt. Get it backwards and it would confidently coach you away from resonance. What is shown instead is how consistently your heart rhythm is locked to the pacer, which needs no sign convention.'),

    el('h2', { text: 'Talk to a doctor first' }),
    el('p', {}, 'This is not a medical device and it has not been evaluated by anyone. If you have a cardiac, vascular or respiratory condition, are pregnant, or take medication that affects heart rate or blood pressure, ask a doctor before using it — and take their answer over anything written here.'),
    el('p', {}, 'Slow diaphragmatic breathing moves the diaphragm and raises intra-abdominal pressure a little. That is almost certainly trivial next to coughing or lifting, but "almost certainly" is not a good enough standard if you have oesophageal varices, portal hypertension, a recent abdominal surgery, or are anticoagulated. Ask, then start.'),
    el('p', {}, el('strong', { text: 'Slow, not big.' }), ' A long, quiet breath, shallower than feels natural. Over-breathing is the one real failure mode of this practice: too deep blows off carbon dioxide and produces light-headedness or tingling. Stop if that happens.'),
    el('p', {}, 'Breath holds, CO2-tolerance work, hyperventilation cycles, forced exhalation against resistance, and cold or heat exposure are excluded outright, not gated. The orthostatic and post-exercise tests are the two most worth clearing with a doctor before you try them.'),
    el('p', {}, el('strong', { text: 'Stop and see a doctor, not the app: ' }), 'abdominal pain, vomiting blood or black stools, unusual shortness of breath, or new palpitations. A number in this app is never a reason to delay that.'),

    el('h2', { text: 'Chrome or Edge only' }),
    el('p', {}, 'The sensor is read over Web Bluetooth, which Safari and Firefox do not implement and will not on iOS. The app also has to be served from localhost or https, because Web Bluetooth needs a secure context. Simulated mode works in any browser and is clearly labelled everywhere it appears.'),

    el('h2', { text: 'Where the data lives' }),
    el('p', {}, 'Sessions are written to IndexedDB in this browser first, always, before anything else happens to them. The export writes a plain CSV of sessions plus one file of raw intervals per session into a folder you pick — wherever you point it. What is avoided is a health-specific third party: no vendor account, no HRV company holding your beat-by-beat record.'),
    el('p', {}, 'When you are signed in, finished sessions also sync to your own account on whichever server you deployed, and to nowhere else. Each person\'s record is in a separate database in this browser, keyed to who they signed in as, so two people sharing a laptop never see or upload each other\'s sessions. Sync only ever adds: it never deletes on either side, because a device whose browser storage was wiped must not be able to wipe everyone else\'s copy too.'),
    el('p', {}, 'A browser store is not permanent storage. Safari evicts script-writable storage after seven days without interaction, and the app asks to be exempted but cannot insist. The export and the server copy are the durable ones; the browser copy is the working one.'),
    el('p', {}, 'Every reported number is recomputable from the saved intervals. That is the point of keeping them.'),

    el('h2', { text: 'The honest ranking' }),
    el('p', {}, 'Sleep regularity, then alcohol, then zone 2 aerobic volume, and only then resonance breathing. This app is the fourth lever: the fastest to show up, the easiest to control, and the smallest lasting effect on resting HRV of the four. Building a nice interface for it does not change the order.'),

    el('h2', { text: 'The design document' }),
    el('p', {}, 'The reasoning behind every choice above, including the parts that were cut and why, is in ',
      el('a', { href: '../docs/plan.md', text: 'docs/plan.md' }),
      ' in this repository. That link resolves only when the server root is the repository rather than the app folder; otherwise open the file directly.')
  );

  return { node };
}
