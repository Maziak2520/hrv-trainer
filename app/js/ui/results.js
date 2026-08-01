// What a finished session is allowed to say.
//
// Two rules run through this file. A paced value and a resting value are different quantities and
// are labelled as such. And the morning reading always shows its respiratory rate next to its
// RMSSD, because a rise in one alongside a fall in the other is a measurement artifact and this
// screen is where that has to be said (plan section 6).

import { el, fmt, fmtDuration, num } from './dom.js';
import { rrPsd, powerAtFrequency } from '../spectral.js';
import { rsaAmplitudePerCycle } from '../hrv.js';
import { RF_ASSESSMENT } from '../config.js';

function cell(label, value, unit = null, hint = null) {
  return el('div', { class: 'cell' },
    el('div', { class: 'metric-label', text: label }),
    el('div', { class: 'metric-value tnum' }, String(value), unit ? el('span', { class: 'unit', text: unit }) : null),
    hint ? el('div', { class: 'small muted', text: hint }) : null
  );
}

/**
 * @param {{summary: object, protocol: object, irregularity: object|null, saveError: Error|null,
 *          simulated: boolean, guest: object|null, onDone: Function, onHistory: Function}} opts
 */
export function renderResults({ summary, protocol, irregularity, saveError, simulated, guest = null, onDone, onHistory }) {
  const row = summary.row;
  const detail = summary.detail;
  const node = el('section', { class: 'stack' });

  node.appendChild(el('div', { class: 'spread' },
    el('div', {},
      el('h1', { text: protocol.label }),
      el('p', { class: 'muted', text: `${row.start_time.replace('T', ' ')} · ${fmtDuration(row.duration_sec)} · ${row.beats} beats` })
    ),
    el('div', { class: 'row' },
      el('button', { class: 'primary', onClick: onDone }, 'Done'),
      el('button', { onClick: onHistory }, 'History')
    )
  ));

  // First, above the numbers, before anything else competes for attention. This is the one moment a
  // guest is certain to be looking at the screen, and the one moment the record can still be kept:
  // "Done" from here leads back to a home screen, and the tab closing takes the session with it.
  // The buttons are the whole point of putting it here rather than saying it in prose.
  if (guest) {
    const csv = el('button', { class: 'primary big' }, 'Download this session (CSV)');
    csv.addEventListener('click', () => guest.downloadSessions());
    const raw = el('button', {}, 'Download the raw intervals');
    raw.addEventListener('click', () => guest.downloadBeats(row.session_id));

    node.appendChild(el('div', { class: 'notice bad stack' },
      el('p', {},
        el('strong', { text: 'This session has not been saved. ' }),
        'You are using the trainer as a guest, so there is no record of it on the server and none in ' +
        'this browser. It exists in this tab and nowhere else — reloading or closing the tab ends it.'),
      el('div', { class: 'row' }, csv, raw),
      el('p', { class: 'small muted' },
        'The CSV is one row per session, the same columns a family member\'s record uses. The raw ' +
        'intervals are the audit trail: every number above can be recomputed from them, so keep both ' +
        'if this session matters.')));
  }

  if (simulated) {
    node.appendChild(el('div', { class: 'notice sim', text: guest
      ? 'These numbers come from simulated beats. Nothing you see here came from a body.'
      : 'These numbers come from simulated beats. They were still written to the record — delete this session from the history if you do not want it there.' }));
  }
  if (saveError) {
    node.appendChild(el('div', { class: 'notice bad', text: `The session could not be saved: ${saveError.message}` }));
  }
  if (irregularity?.escalate) {
    node.appendChild(el('div', { class: 'notice bad' },
      el('strong', { text: 'Unusually irregular beats. ' }),
      irregularity.message
    ));
  }

  // --- the numbers ----------------------------------------------------------
  const grid = el('div', { class: 'result-grid panel' });

  if (protocol.paced) {
    grid.appendChild(cell('Resonance score, median', fmt(row.coherence_median, 1), '/10'));
    grid.appendChild(cell('Best 64 s window', fmt(row.coherence_best, 1), '/10'));
    grid.appendChild(cell('Breath amplitude, mean', fmt(row.rsa_amplitude_mean, 0), 'bpm', `${row.rsa_cycles} breaths measured`));
    grid.appendChild(cell('Locked to the breath', fmt(row.plv_mean, 2), null, 'phase-locking value, 0 to 1'));
    grid.appendChild(cell('Mean heart rate', fmt(row.mean_hr, 0), 'bpm'));
    grid.appendChild(cell('RMSSD while paced', fmt(row.rmssd, 0), 'ms', 'not comparable with a resting value'));
  } else {
    grid.appendChild(cell('RMSSD', fmt(row.rmssd, 0), 'ms'));
    grid.appendChild(cell('lnRMSSD', fmt(row.ln_rmssd, 2), null, 'the value the trend is built on'));
    grid.appendChild(cell('Mean heart rate', fmt(row.mean_hr, 0), 'bpm'));
    grid.appendChild(cell('SDNN', fmt(row.sdnn, 0), 'ms'));
    const resp = detail.respiratory ?? {};
    if (resp.ok) {
      grid.appendChild(cell('Respiratory rate', fmt(resp.rateBpm, 1), '/min', `confidence ${fmt(resp.confidence, 2)}`));
    } else {
      grid.appendChild(el('div', { class: 'cell' },
        el('div', { class: 'metric-label', text: 'Respiratory rate' }),
        el('div', { class: 'metric-value tnum', text: '—' }),
        el('div', { class: 'small muted', text: resp.reason ?? 'not estimated' })
      ));
    }
  }
  grid.appendChild(cell('Beats not usable', fmt(num(row.artifact_fraction) * 100, 1), '%', `longest gap ${fmt(row.max_gap_sec, 1)} s`));
  node.appendChild(grid);

  // --- the confound, stated where the number is ------------------------------
  if (!protocol.paced) {
    const resp = detail.respiratory ?? {};
    node.appendChild(el('div', { class: 'notice' },
      'Read these two together. Slower breathing raises RMSSD directly and mechanically, and practising slow breathing every day makes you breathe more slowly at rest within weeks. ' +
      'A rising RMSSD alongside a falling respiratory rate is a measurement artifact, not progress.'
    ));
    if (resp.belowRestingRange && resp.note) {
      node.appendChild(el('div', { class: 'notice warn' }, resp.note));
    }
    if (detail.quality?.note) {
      node.appendChild(el('div', { class: 'notice warn', text: `Quality: ${detail.quality.label} — ${detail.quality.note}.` }));
    }
  } else if (detail.quality?.note) {
    node.appendChild(el('div', { class: 'notice warn', text: `Quality: ${detail.quality.label} — ${detail.quality.note}.` }));
  }

  if (protocol.staged) {
    const stages = stageTable(summary);
    if (stages) node.appendChild(stages);
  }

  return node;
}

/**
 * Per-rate ranking for the resonance assessment.
 *
 * Ranked on per-cycle RSA amplitude and on spectral power at the rate the user was actually asked
 * to breathe — never on phase, and never on power at whatever peak happened to be largest. The
 * first 45 s of each stage is discarded so only settled breathing is scored.
 */
function stageTable(summary) {
  let rows;
  try {
    rows = analyseStages(summary);
  } catch {
    return el('div', { class: 'notice warn', text: 'The per-rate analysis could not be computed from this record. The raw beats are saved, so it can be redone offline.' });
  }
  if (!rows.length) return null;

  const scored = rows.filter((r) => Number.isFinite(r.amplitude));
  const best = scored.length ? scored.reduce((a, b) => (b.amplitude > a.amplitude ? b : a)) : null;

  const table = el('table', { class: 'data' },
    el('thead', {}, el('tr', {},
      el('th', { text: 'Rate (breaths/min)' }),
      el('th', { text: 'Breath amplitude (bpm)' }),
      el('th', { text: 'Power at that rate (ms²)' }),
      el('th', { text: 'Comfort' })
    )),
    el('tbody', {}, rows.map((r) => el('tr', {},
      el('td', { text: r.rateBpm.toFixed(1) }),
      el('td', { class: 'tnum', text: fmt(r.amplitude, 1) }),
      el('td', { class: 'tnum', text: fmt(r.power, 0) }),
      el('td', { text: r.comfort || '—' })
    )))
  );

  return el('div', { class: 'panel stack' },
    el('h2', { text: 'Per-rate results' }),
    best
      ? el('p', {}, `Largest heart-rate swing at ${best.rateBpm.toFixed(1)} breaths/min. Treat it as provisional: confirm it against the two neighbouring rates and against how each one felt before changing your training rate.`)
      : el('p', { class: 'muted', text: 'Not enough clean beats in the settled part of each stage to rank the rates.' }),
    el('div', { class: 'table-scroll' }, table)
  );
}

function analyseStages(summary) {
  const { stageLog = [], comfortReports = {} } = summary.detail;
  const beats = summary.beats;
  const out = [];
  for (const stage of stageLog) {
    const from = stage.startSec + RF_ASSESSMENT.discardLeadInSec;
    const to = stage.endSec;
    const t = [], rr = [], flags = [];
    for (let i = 0; i < beats.t.length; i++) {
      if (beats.t[i] < from || beats.t[i] >= to) continue;
      t.push(beats.t[i]); rr.push(beats.rr[i]); flags.push(beats.flags[i]);
    }
    const entry = { rateBpm: stage.rateBpm, amplitude: NaN, power: NaN, comfort: comfortReports[String(stage.rateBpm)] ?? '' };
    if (t.length >= 24) {
      const spec = rrPsd(t, rr, flags);
      if (spec.freq) entry.power = powerAtFrequency(spec.freq, spec.psd, stage.rateBpm / 60, 0.015);
      const cycleSec = 60 / stage.rateBpm;
      const cycles = [];
      for (let k = Math.ceil(from / cycleSec); (k + 1) * cycleSec <= to; k++) cycles.push({ start: k * cycleSec, end: (k + 1) * cycleSec });
      entry.amplitude = rsaAmplitudePerCycle(t, rr, flags, cycles).medianAmplitude;
    }
    out.push(entry);
  }
  return out;
}
