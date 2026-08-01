// Home: get beats, then pick an exercise.

import { PROTOCOLS } from '../session.js';
import { listSessions } from '../store.js';
import { BeatSource } from './beat-source.js';
import { el, clear, setText, fmt, fmtDuration, fmtDateTime, toast } from './dom.js';

export async function renderHome({ source, navigate, guest = null }) {
  const node = el('section', { class: 'stack' });

  // ---------------------------------------------------------------- sensor

  const hrValue = el('span', { class: 'value tnum', text: '—' });
  const stateText = el('div', { class: 'muted', text: source.describe() });
  const battery = el('div', { class: 'small muted', hidden: true });

  const connectBtn = el('button', { class: 'primary', onClick: onConnect }, 'Connect the sensor');
  const disconnectBtn = el('button', { onClick: onDisconnect, hidden: true }, 'Disconnect');

  const simInput = el('input', { type: 'checkbox', checked: source.simulated, onChange: onSimToggle });
  const simSwitch = el('label', { class: 'switch' }, simInput,
    el('span', {},
      el('span', { class: 'label', text: 'Simulate (no sensor)' }),
      el('div', { class: 'small muted', text: 'Synthetic beats from a mathematical model, so the whole app can be used with no hardware. Nothing you see in this mode came from your body, and any session you save will say so.' })
    ));

  const sensorPanel = el('div', { class: 'panel sensor-card' },
    el('div', { class: 'spread' },
      el('div', {},
        el('div', { class: 'metric-label', text: 'Heart rate' }),
        el('div', { class: 'sensor-hr' }, hrValue, el('span', { class: 'unit', text: 'beats/min' })),
        stateText,
        battery),
      el('div', { class: 'row' }, connectBtn, disconnectBtn)),
    BeatSource.bluetoothSupported
      ? null
      : el('div', { class: 'notice warn', text: 'This browser has no Web Bluetooth, so it cannot talk to the sensor. Chrome or Edge on the desktop can; Safari and Firefox never will. Simulated mode below works anywhere.' }),
    simSwitch
  );

  function refreshSensorChrome() {
    setText(stateText, source.describe());
    const connected = source.mode === 'sensor' && source.state !== 'disconnected';
    connectBtn.hidden = connected;
    disconnectBtn.hidden = !connected;
    connectBtn.disabled = !BeatSource.bluetoothSupported;
    simInput.checked = source.simulated;
    if (!source.live) setText(hrValue, '—');
  }

  async function onConnect() {
    try {
      connectBtn.disabled = true;
      await source.connectSensor();
    } catch (err) {
      toast(err.message);
    } finally {
      connectBtn.disabled = false;
      refreshSensorChrome();
    }
  }

  async function onDisconnect() {
    await source.disconnectSensor();
    refreshSensorChrome();
  }

  function onSimToggle() {
    if (simInput.checked) source.startSimulation();
    else source.stopSimulation();
    refreshSensorChrome();
  }

  const onBeat = (e) => {
    if (Number.isFinite(e.detail.heartRate)) setText(hrValue, String(Math.round(e.detail.heartRate)));
  };
  const onStatus = () => refreshSensorChrome();
  const onBattery = (e) => {
    setText(battery, `Sensor battery ${e.detail.level}%`);
    battery.hidden = false;
  };
  source.addEventListener('rr', onBeat);
  source.addEventListener('status', onStatus);
  source.addEventListener('battery', onBattery);
  refreshSensorChrome();

  // ---------------------------------------------------------------- protocols

  const cards = el('div', { class: 'protocol-grid' });
  for (const p of Object.values(PROTOCOLS)) {
    const blocked = !!p.requiresClearance;
    cards.appendChild(el('div', { class: `panel protocol-card${blocked ? ' blocked' : ''}` },
      el('h3', { text: p.label }),
      el('div', { class: 'meta' }, [
        fmtDuration(p.durationSec),
        p.paced ? `${(p.rateBpm ?? p.stages?.[0]?.rateBpm ?? 0).toFixed(1)} breaths/min` : 'breathe normally',
        p.staged ? `${p.stages.length} rates` : null
      ].filter(Boolean).join(' · ')),
      el('p', { class: 'blurb', text: p.blurb }),
      blocked
        ? el('div', { class: 'notice warn small', text: p.clearanceNote })
        : null,
      blocked
        ? el('button', { disabled: true, 'aria-disabled': 'true' }, 'Needs a doctor first')
        : el('button', { class: 'primary', onClick: () => navigate(`#/session/${p.id}`) }, 'Start')
    ));
  }

  // ---------------------------------------------------------------- recent

  const recentWrap = el('div', { class: 'panel stack' }, el('div', { class: 'muted', text: 'Loading recent sessions…' }));

  node.append(
    el('h1', { text: 'HRV training' }),
    el('p', { class: 'muted' }, 'A breathing trainer with instrumentation, and a logbook with honest error bars. Not medical advice, and there is no readiness score here by design — see About.'),
    sensorPanel,
    el('div', { class: 'section-title' }, el('h2', { text: 'Exercises' })),
    cards,
    el('div', { class: 'section-title' },
      // Every exercise is available to a guest; only where the result goes differs. So the heading
      // is the only thing that changes here, and it changes to stop the list reading as a record.
      el('h2', { text: guest ? 'Recorded in this tab' : 'Recent sessions' }),
      el('a', { href: '#/history', text: guest ? 'All of this tab' : 'All history' })),
    recentWrap
  );

  try {
    const rows = (await listSessions()).slice(-5).reverse();
    clear(recentWrap);
    if (!rows.length) {
      recentWrap.appendChild(el('p', { class: 'muted', text: guest
        ? 'Nothing recorded in this tab yet. The daily paced session is the place to start — and download it before you leave, because nothing here is kept.'
        : 'Nothing recorded yet. The daily paced session is the place to start.' }));
    } else {
      recentWrap.appendChild(el('div', { class: 'table-scroll' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {},
          el('th', { text: 'When' }), el('th', { text: 'Exercise' }), el('th', { text: 'RMSSD (ms)' }),
          el('th', { text: 'Score' }), el('th', { text: 'Amplitude (bpm)' }), el('th', { text: 'Quality' }))),
        el('tbody', {}, rows.map((r) => el('tr', {},
          el('td', { text: fmtDateTime(r.start_time) }),
          el('td', { text: PROTOCOLS[r.protocol]?.label ?? r.protocol }),
          el('td', { class: 'tnum', text: fmt(r.rmssd, 0) }),
          el('td', { class: 'tnum', text: fmt(r.coherence_median, 1) }),
          el('td', { class: 'tnum', text: fmt(r.rsa_amplitude_mean, 0) }),
          el('td', { text: r.quality ?? '' })
        )))
      )));
    }
  } catch (err) {
    clear(recentWrap);
    recentWrap.appendChild(el('div', { class: 'notice bad', text: `Could not read the local database: ${err.message}` }));
  }

  return {
    node,
    destroy() {
      source.removeEventListener('rr', onBeat);
      source.removeEventListener('status', onStatus);
      source.removeEventListener('battery', onBattery);
    }
  };
}
