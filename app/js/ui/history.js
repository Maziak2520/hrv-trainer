// History.
//
// Two rules the charts here exist to obey. Paced and unpaced values never share an axis: RMSSD
// measured while breathing at 5.5/min is a different quantity from RMSSD at rest, and putting
// them on one line would manufacture a trend out of a change of protocol. And every morning
// reading is plotted next to its own respiratory rate, because slower resting breathing raises
// RMSSD mechanically and the training itself causes slower resting breathing (plan section 6).
//
// The irregularity rate is a first-class series rather than per-session hygiene. It is the one
// trend in this app that could carry clinical meaning (plan section 7).

import { PROTOCOLS } from '../session.js';
import { listSessions, deleteSession, sessionsToCsv, downloadCsv, exportToDataFolder, fileSystemAccessSupported, listSyncRecords } from '../store.js';
import { baselineStats } from '../hrv.js';
import { el, clear, fmt, fmtDateTime, num, toast } from './dom.js';
import { drawChart, formatDateTick } from './chart.js';
import { palette } from './palette.js';

/**
 * @param {{navigate: Function, guest?: object|null}} opts  `guest` set means this tab's sessions
 *   only: no IndexedDB behind them, no server copy, and therefore no sync column to show.
 */
export async function renderHistory({ navigate, guest = null }) {
  const node = el('section', { class: 'stack' });
  const body = el('div', { class: 'stack' });
  const redraws = [];

  const onResize = () => { for (const fn of redraws) fn(); };
  window.addEventListener('resize', onResize);
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  scheme.addEventListener('change', onResize);

  function chartCard({ title, sub, spec, legend }) {
    const canvas = el('canvas');
    const draw = () => drawChart(canvas, spec);
    redraws.push(draw);
    return el('div', { class: 'panel chart-card' },
      el('h2', { text: title }),
      sub ? el('p', { class: 'muted small', text: sub }) : null,
      canvas,
      legend ? el('div', { class: 'legend' }, legend.map((k) => el('span', { class: 'key' },
        el('span', { class: 'swatch', style: `background:${k.color}` }), k.label))) : null
    );
  }

  async function build() {
    clear(body);
    redraws.length = 0;
    const c = palette();

    let rows = [];
    let syncRecords = new Map();
    try {
      rows = await listSessions();
      // Not asked for at all in guest mode. There is nothing to sync and therefore nothing to
      // report, and the store would refuse anyway -- but not asking is the honest version.
      if (!guest) syncRecords = await listSyncRecords();
    } catch (err) {
      body.appendChild(el('div', { class: 'notice bad', text: `Could not read the sessions: ${err.message}` }));
      return;
    }

    if (!rows.length) {
      body.appendChild(el('div', { class: 'panel' }, el('p', { class: 'muted', text: guest
        ? 'Nothing recorded in this tab yet. As a guest, this list only ever shows what you record before the tab closes.'
        : 'No sessions recorded yet.' })));
      return;
    }

    const at = (r) => new Date(r.start_time).getTime();

    // ------------------------------------------------ morning readings
    const morning = rows.filter((r) => r.protocol === 'morning-reading');
    if (morning.length) {
      const usable = morning
        .map((r) => ({ x: at(r), rmssd: num(r.rmssd), resp: num(r.resp_rate_bpm) }))
        .filter((d) => Number.isFinite(d.x) && Number.isFinite(d.rmssd) && d.rmssd > 0);
      const stats = baselineStats(usable.map((d) => d.rmssd));
      const lnPoints = usable.map((d) => [d.x, Math.log(d.rmssd)]);
      const rollPoints = usable.map((d, i) => [d.x, Math.log(stats.rolling[i])]).filter((p) => Number.isFinite(p[1]));
      const respPoints = usable.filter((d) => Number.isFinite(d.resp)).map((d) => [d.x, d.resp]);

      body.appendChild(chartCard({
        title: 'Morning readings',
        sub: `${morning.length} reading${morning.length === 1 ? '' : 's'}, unpaced and seated. lnRMSSD with its 7-reading rolling mean, and the respiratory rate estimated from the same beats.`,
        spec: {
          series: [
            { points: lnPoints, color: c.accent, kind: 'points' },
            { points: rollPoints, color: c.accent, kind: 'line', width: 2.5 },
            { points: respPoints, color: c.warm, kind: 'both', axis: 'right', width: 1.5, dashed: true }
          ],
          leftLabel: 'lnRMSSD',
          rightLabel: 'breaths/min',
          formatX: formatDateTick,
          empty: 'no usable morning readings yet'
        },
        legend: [
          { color: c.accent, label: 'lnRMSSD (points) and 7-reading rolling mean (line)' },
          { color: c.warm, label: 'respiratory rate, right axis' }
        ]
      }));

      const sdc = stats.smallestDetectableChangePercent;
      body.appendChild(el('div', { class: 'panel stack' },
        Number.isFinite(sdc)
          ? el('p', {}, `From your own day-to-day variation, the smallest change this record could actually detect is about ${sdc.toFixed(0)}%. A smaller move than that is noise.`)
          : el('p', { class: 'muted' }, 'Two or more readings are needed before the record can say how large a change it is able to detect.'),
        el('p', { class: 'small muted' }, `Day-to-day variation so far: ${fmt(stats.cvPercent, 0)}% (n = ${stats.n}). Compare weekly medians of lnRMSSD, never single days.`),
        el('p', { class: 'small muted' }, 'A rising lnRMSSD alongside a falling respiratory rate is a measurement artifact rather than progress: slower breathing raises RMSSD directly, with no change in autonomic health.')
      ));
    }

    // ------------------------------------------------ paced practice
    const pacedIds = [...new Set(rows.filter((r) => PROTOCOLS[r.protocol]?.paced).map((r) => r.protocol))];
    for (const id of pacedIds) {
      const group = rows.filter((r) => r.protocol === id);
      const scorePoints = group.map((r) => [at(r), num(r.coherence_median)]).filter((p) => Number.isFinite(p[1]));
      const ampPoints = group.map((r) => [at(r), num(r.rsa_amplitude_mean)]).filter((p) => Number.isFinite(p[1]));
      body.appendChild(chartCard({
        title: PROTOCOLS[id]?.label ?? id,
        sub: `${group.length} session${group.length === 1 ? '' : 's'}, paced. These are in-session values and are not comparable with the resting readings above.`,
        spec: {
          series: [
            { points: scorePoints, color: c.accent, kind: 'both' },
            { points: ampPoints, color: c.warm, kind: 'both', axis: 'right', dashed: true }
          ],
          leftLabel: 'score /10',
          leftDomain: [0, 10],
          rightLabel: 'bpm swing',
          formatX: formatDateTick
        },
        legend: [
          { color: c.accent, label: 'resonance score, median of the session' },
          { color: c.warm, label: 'per-breath amplitude, mean, right axis' }
        ]
      }));
    }

    // ------------------------------------------------ irregularity
    const irrPoints = rows.map((r) => [at(r), num(r.artifact_fraction) * 100]).filter((p) => Number.isFinite(p[1]));
    body.appendChild(chartCard({
      title: 'Irregular or missing beats',
      sub: 'Every session, whatever the protocol — this one is about the beats themselves, not about breathing.',
      spec: {
        series: [{ points: irrPoints, color: c.bad, kind: 'bars' }],
        leftLabel: '% of beats',
        formatX: formatDateTick
      },
      legend: [{ color: c.bad, label: 'beats the classifier could not use' }]
    }));
    body.appendChild(el('div', { class: 'notice' },
      'A sustained rise here matters. This app cannot tell the difference between sensor noise and a rhythm abnormality such as atrial fibrillation — if this trend climbs and stays up, it needs a clinical ECG rather than an app. A cold or moving finger produces the same picture, so check the obvious cause first.'
    ));

    // ------------------------------------------------ the record itself
    //
    // A copy that exists only in this browser is not the same thing as one the server also holds,
    // and the difference is worth a column: this is a browser store that Safari evicts after seven
    // days without interaction, so "local only" is the row that would actually be lost.
    const syncCell = (sessionId) => {
      const rec = syncRecords.get(sessionId);
      if (!rec) return el('span', { class: 'chip off', text: 'This device' });
      if (rec.status === 'synced') return el('span', { class: 'chip ok', text: 'Synced' });
      if (rec.status === 'conflict') return el('span', { class: 'chip bad', text: 'Conflict' });
      return el('span', { class: 'chip warn', text: 'Refused', title: rec.detail ?? '' });
    };

    const table = el('table', { class: 'data' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'When' }), el('th', { text: 'Exercise' }), el('th', { text: 'Beats' }),
        el('th', { text: 'Not usable' }), el('th', { text: 'RMSSD' }), el('th', { text: 'Resp' }),
        el('th', { text: 'Score' }), el('th', { text: 'Amp' }),
        // No Copy column for a guest: it can only ever say "This device", and a column that answers
        // the same way for every row invites the reader to think it might one day say something else.
        guest ? null : el('th', { text: 'Copy' }),
        el('th', { text: '' }))),
      el('tbody', {}, rows.slice().reverse().slice(0, 40).map((r) => el('tr', {},
        el('td', { text: fmtDateTime(r.start_time) }),
        el('td', { text: PROTOCOLS[r.protocol]?.label ?? r.protocol }),
        el('td', { class: 'tnum', text: r.beats ?? '' }),
        el('td', { class: 'tnum', text: `${fmt(num(r.artifact_fraction) * 100, 1)}%` }),
        el('td', { class: 'tnum', text: fmt(r.rmssd, 0) }),
        el('td', { class: 'tnum', text: fmt(r.resp_rate_bpm, 1) }),
        el('td', { class: 'tnum', text: fmt(r.coherence_median, 1) }),
        el('td', { class: 'tnum', text: fmt(r.rsa_amplitude_mean, 0) }),
        guest ? null : el('td', {}, syncCell(r.session_id)),
        el('td', {},
          // A guest cannot sync and cannot use the folder export, so the raw intervals are offered
          // per row here rather than only for the session that has just finished.
          guest ? el('button', {
            class: 'link',
            onClick: () => guest.downloadBeats(r.session_id)
          }, 'Raw CSV') : null,
          el('button', {
            class: 'link',
            onClick: async () => {
              // Said plainly rather than discovered: sync is append-only and has no DELETE, on
              // purpose — a device whose storage was evicted must not be able to propagate that
              // emptiness. So a session the server already holds comes back on the next pull.
              const synced = syncRecords.get(r.session_id)?.status === 'synced';
              const warning = synced
                ? ' It has already been synced, so it will come back the next time this device syncs — deleting here only frees local space.'
                : '';
              if (!window.confirm(`Delete the session from ${fmtDateTime(r.start_time)}? The beats go too.${warning}`)) return;
              await deleteSession(r.session_id);
              await build();
              for (const fn of redraws) fn();
            }
          }, 'Delete'))
      )))
    );
    body.appendChild(el('div', { class: 'panel stack' },
      el('h2', { text: 'Every session' }),
      el('div', { class: 'table-scroll' }, table)
    ));
  }

  // ---------------------------------------------------------------- export

  // A guest gets one button and it is the primary one on the screen. The folder export is
  // members-only (it rewrites the family record's own data/ folder and keeps a directory handle),
  // and for a guest the download is not a fallback — it is the only copy that can exist.
  const guestExportRow = guest ? el('div', { class: 'row' },
    el('button', {
      class: 'primary big',
      onClick: () => guest.downloadSessions()
    }, 'Download sessions.csv'),
    el('span', { class: 'small muted', text: 'One row per session. Use Raw CSV in the table for one session\'s intervals.' })
  ) : null;

  const exportRow = guest ? null : el('div', { class: 'row' },
    fileSystemAccessSupported()
      ? el('button', {
        class: 'primary',
        onClick: async (e) => {
          const btn = e.currentTarget;
          btn.disabled = true;
          try {
            const res = await exportToDataFolder();
            toast(`Wrote sessions.csv and ${res.beatFiles} beat file${res.beatFiles === 1 ? '' : 's'} for ${res.sessions} session${res.sessions === 1 ? '' : 's'}.`);
          } catch (err) {
            toast(`Export failed: ${err.message}`);
          } finally {
            btn.disabled = false;
          }
        }
      }, 'Export to the data folder')
      : el('span', { class: 'small muted', text: 'This browser cannot write to a folder directly, so use the download instead.' }),
    el('button', {
      onClick: async () => {
        try {
          const rows = await listSessions();
          downloadCsv('sessions.csv', sessionsToCsv(rows));
        } catch (err) {
          toast(`Could not build the CSV: ${err.message}`);
        }
      }
    }, 'Download sessions.csv')
  );

  // Filtered, because native append() turns a null into the literal text "null" -- unlike el(),
  // which skips it. Only one of the two export rows exists at a time.
  node.append(...[
    el('div', { class: 'spread' },
      el('h1', { text: guest ? 'This tab\'s sessions' : 'History' }),
      el('button', { onClick: () => navigate('#/') }, 'Home')),
    guest
      // Same warning as the banner, in the place where a list of sessions could most easily be
      // mistaken for a record that is being kept. A history screen looks like history.
      ? el('div', { class: 'notice bad' },
        el('p', {},
          el('strong', { text: 'This is not a history. ' }),
          'It is what you have recorded since this tab was opened. There is no copy on the server and ' +
          'none in this browser\'s storage, so reloading this page empties this list and closing the ' +
          'tab ends it. Download anything you want to keep before you leave.'))
      : el('p', { class: 'muted small' }, 'IndexedDB in this browser holds the working copy, and the Copy column says whether the server has it too. A browser store is not durable — Safari evicts one after seven days without interaction — so the export below, which writes data/sessions.csv and one file of raw intervals per session into a folder you choose, is still where anything long-term should live.'),
    guestExportRow,
    exportRow,
    body
  ].filter(Boolean));

  await build();

  return {
    node,
    mounted() { for (const fn of redraws) fn(); },
    destroy() {
      window.removeEventListener('resize', onResize);
      scheme.removeEventListener('change', onResize);
    }
  };
}
