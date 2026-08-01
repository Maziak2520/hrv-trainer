// The session screen. This is the product.
//
// Three things are on screen at once and they answer three different questions:
//   the breathing guide  — what should I do right now
//   the heart-rate wave  — is my body following (this is the biofeedback)
//   the last breath's amplitude — was THAT breath any good (the only feedback fast enough to fix)
// and the resonance score, which lags by its 64 s window and is therefore the slowest of the four.
//
// There is deliberately no breathe-faster / breathe-slower coaching. The app knows the pacer
// target, not what the user actually breathed, and the sign convention for a phase lag cannot be
// pinned down without a respiration belt — get it backwards and the app confidently coaches the
// user away from resonance. See docs/plan.md, "Why the phase feature is cut". What is shown
// instead is the phase-locking value: how consistent the relationship is, which needs no sign.

import { SessionRecorder, PROTOCOLS, irregularityCheck } from '../session.js';
import { SESSION, RF_ASSESSMENT } from '../config.js';
import { PacerAudio } from '../pacer.js';
import { saveSession, listSessions } from '../store.js';
import { el, clear, setText, show, fmtClock, toast } from './dom.js';
import { BreathGuide } from './breath.js';
import { Tachogram } from './tachogram.js';
import { AmplitudeBars } from './amplitude.js';
import { ScoreGauge } from './gauge.js';
import { contextForm } from './context-form.js';
import { renderResults } from './results.js';

const WAVE_WINDOW_SEC = 60;
const LEAD_IN_SEC = 5;
const BREATH_SAMPLE_MS = 100;
const MIN_BEATS_TO_SAVE = 20;

export function createSessionView({ protocolId, source, navigate, reload, guest = null }) {
  const protocol = PROTOCOLS[protocolId];
  const node = el('section', { class: 'stack' });

  if (!protocol) {
    node.appendChild(el('div', { class: 'panel stack' },
      el('h1', { text: 'Unknown exercise' }),
      el('button', { class: 'primary', onClick: () => navigate('#/') }, 'Back')));
    return { node, destroy() {} };
  }

  // Not startable, and not startable by accident either.
  if (protocol.requiresClearance) {
    node.appendChild(el('div', { class: 'panel stack' },
      el('h1', { text: protocol.label }),
      el('div', { class: 'notice warn', text: protocol.clearanceNote }),
      el('p', { class: 'muted', text: protocol.blurb }),
      el('button', { class: 'primary', onClick: () => navigate('#/') }, 'Back')));
    return { node, destroy() {} };
  }

  if (!source.live) {
    node.appendChild(el('div', { class: 'panel stack' },
      el('h1', { text: protocol.label }),
      el('p', {}, 'Nothing is producing beats. Connect the sensor, or run this on simulated data to see how the screen behaves.'),
      el('div', { class: 'row' },
        el('button', { class: 'primary', onClick: () => { source.startSimulation(); reload(); } }, 'Use simulated data'),
        el('button', { onClick: () => navigate('#/') }, 'Back'))));
    return { node, destroy() {} };
  }

  // ---------------------------------------------------------------- state

  const paced = !!protocol.paced;
  const staged = !!protocol.staged;
  const stages = protocol.stages ?? [];
  const recorder = new SessionRecorder({
    protocol,
    // Provenance travels with the session, so a simulated run can never be mistaken for a
    // measurement in sessions.csv.
    device: source.deviceName ?? 'CorSense',
    simulated: source.simulated
  });
  const audio = new PacerAudio();

  let phase = 'lead-in';        // lead-in | running | paused | stalled | rest | context | done
  let pauseReason = null;
  let leadInStart = performance.now();
  let lastPacketAt = 0;
  let raf = 0;
  let wakeLock = null;
  let liveMounted = false;
  let ending = false;
  let stageStartSec = 0;
  let restEndsAt = 0;
  let waveData = { rr: [], t: [], flags: [] };
  let waveAt = 0;
  let breathTrail = [];
  let breathAt = 0;
  let lastCoherence = null;
  let leadInCount = null;
  let restCountdownEl = null;
  let lastChromeTick = -1;

  // ---------------------------------------------------------------- chrome

  const sourceChip = el('span', {
    class: source.simulated ? 'chip sim' : 'chip live',
    text: source.simulated ? 'Simulated data — not from a sensor' : source.describe()
  });
  const elapsedEl = el('span', { class: 'tnum', text: '0:00' });
  const stageChip = staged ? el('span', { class: 'chip' }) : null;
  const progressFill = el('div');

  // Beside the source chip, for the same reason the source chip exists: a screen that shows numbers
  // has to say where they came from and what is happening to them. The header and the banner are
  // both hidden here, so without this the longest stretch of the app is also the only stretch with
  // nothing on screen saying the session is not being kept.
  const guestChip = guest ? el('span', { class: 'chip bad', text: 'Guest · nothing saved' }) : null;

  const top = el('div', { class: 'session-top' },
    el('span', { class: 'name', text: protocol.label }),
    stageChip,
    guestChip,
    sourceChip,
    el('div', { class: 'session-clock' }, elapsedEl,
      el('span', { class: 'of', text: ` of ${fmtClock(staged ? stages.length * (stages[0]?.sec ?? 0) : protocol.durationSec)}` }))
  );
  const progress = el('div', { class: 'progress' }, progressFill);
  const bodyWrap = el('div', { class: 'stack' });
  const notice = el('div', { class: 'notice bad', hidden: true });

  const statusEl = el('div', { class: 'status' });
  const audioBtn = paced ? el('button', { onClick: toggleAudio }, 'Sound cues off') : null;
  const pauseBtn = el('button', { onClick: togglePause }, 'Pause');
  const stopBtn = el('button', { class: 'stop', onClick: () => endSession() }, 'Stop');
  // The mark button. For the orthostatic test this IS the measurement: without it the session is
  // ten minutes of beats with no transition in them and nothing to compare.
  const markSpec = (protocol.marks ?? [])[0] ?? null;
  const markBtn = markSpec
    ? el('button', { class: 'primary', hidden: true, onClick: () => takeMark() }, markSpec.label)
    : null;
  const bar = el('div', { class: 'session-bar' }, statusEl, markBtn, audioBtn, pauseBtn, stopBtn);

  node.className = 'session';
  // The notice sits above the panels on purpose: a stall or a pause has to be visible without
  // scrolling, or the screen goes on looking like a measurement while nothing is being measured.
  node.append(top, progress, notice, ...(safetyNote ? [safetyNote] : []), bodyWrap, bar);

  // ---------------------------------------------------------------- live panels

  const breathCanvas = el('canvas');
  const instructionEl = el('div', { class: 'instruction', text: 'Breathe in' });
  const countEl = el('div', { class: 'count tnum', text: '' });
  const rateEl = el('div', { class: 'rate', text: '' });
  const breathPanel = el('div', { class: 'panel breath-panel' },
    el('div', { class: 'breath-stage' }, breathCanvas,
      el('div', { class: 'breath-overlay' }, instructionEl, countEl, rateEl)),
    el('p', { class: 'coach', text: protocol.coach })
  );
  const breath = new BreathGuide(breathCanvas);

  // Shown for the protocols that were formerly gated on a doctor. Clearance removed the gate, not
  // the mechanics: standing up on full-dose anticoagulation still carries a fall risk. It belongs
  // on screen, not in a blurb on the previous page that was read once.
  const safetyNote = protocol.safety
    ? el('div', { class: 'notice warn', text: protocol.safety })
    : null;

  const measureHr = el('div', { class: 'big tnum', text: '—' });
  const measureBeats = el('div', { class: 'muted small', text: 'waiting for beats' });
  const measurePanel = el('div', { class: 'panel measure-panel' },
    el('div', { class: 'metric-label', text: 'Heart rate' }),
    measureHr,
    el('div', { class: 'muted', text: 'beats/min' }),
    measureBeats,
    el('p', { class: 'coach', text: protocol.coach })
  );

  const gaugeCanvas = el('canvas');
  const scoreValue = el('span', { text: '—' });
  const scoreUnit = el('span', { class: 'unit', text: '/10' });
  const scoreReason = el('div', { class: 'gauge-reason', hidden: true });
  const gauge = new ScoreGauge(gaugeCanvas);
  const plvValue = el('span', { text: '—' });
  const plvFill = el('div');
  const gaugePanel = el('div', { class: 'panel gauge-panel stack' },
    el('div', { class: 'spread' },
      el('div', {},
        el('div', { class: 'metric-label', text: 'Resonance score' }),
        el('div', { class: 'metric-value tnum' }, scoreValue, scoreUnit)),
      el('div', {},
        el('div', { class: 'metric-label', text: 'Locked to the breath' }),
        el('div', { class: 'metric-value tnum' }, plvValue),
        el('div', { class: 'bar', style: 'width:7rem' }, plvFill))),
    scoreReason,
    gaugeCanvas,
    el('p', { class: 'small muted', text: 'Concentration of your heart-rate spectrum at one breathing peak over the last 64 s, and how consistently the rhythm follows the pacer (0 to 1). Neither says whether you are ahead of or behind the breath — that needs a respiration belt.' })
  );

  const ampValue = el('span', { text: '—' });
  const ampCanvas = el('canvas');
  const ampBars = new AmplitudeBars(ampCanvas);
  const ampPanel = el('div', { class: 'panel amp-panel stack' },
    el('div', { class: 'spread' },
      el('div', { class: 'metric-label', text: 'Last breath — heart-rate swing' }),
      el('div', { class: 'metric-value tnum' }, ampValue, el('span', { class: 'unit', text: 'bpm' }))),
    ampCanvas,
    el('p', { class: 'small muted', text: 'The fastest feedback here: bigger and smoother, reached by breathing slower and lower — never harder.' })
  );

  const waveCanvas = el('canvas');
  const hrNow = el('span', { text: '—' });
  const wave = new Tachogram(waveCanvas);
  const wavePanel = el('div', { class: 'panel wave-panel stack' },
    el('div', { class: 'spread' },
      el('div', { class: 'metric-label', text: 'Your heart-rate wave' }),
      el('div', { class: 'metric-label' }, 'now ', hrNow, ' bpm')),
    waveCanvas
  );

  // The wave sits directly under the breathing guide, where the eye already is: the whole point
  // is seeing the heart rate rise and fall with the breath.
  const liveLayout = paced
    ? el('div', { class: 'session-grid' },
      el('div', { class: 'side' }, breathPanel, wavePanel),
      el('div', { class: 'side' }, ampPanel, gaugePanel))
    : el('div', { class: 'stack' },
      el('div', { class: 'session-grid' }, measurePanel, el('div', { class: 'side' }, wavePanel)));

  // ---------------------------------------------------------------- recorder events

  recorder.addEventListener('state', (e) => {
    const { running, reason } = e.detail;
    if (running) {
      pauseReason = null;
      if (phase === 'paused' || phase === 'stalled') phase = 'running';
    } else {
      pauseReason = reason;
      if (phase === 'running') phase = recorder.stalled ? 'stalled' : 'paused';
    }
    updateChrome();
  });

  recorder.addEventListener('cycle', (e) => {
    const a = e.detail.amplitude;
    setText(ampValue, Number.isFinite(a) ? a.toFixed(0) : '—');
  });

  recorder.addEventListener('metrics', (e) => {
    const coh = e.detail.coherence;
    lastCoherence = coh;
    if (coh?.ok && Number.isFinite(coh.score)) {
      gauge.set(coh.score);
      setText(scoreValue, coh.score.toFixed(1));
      show(scoreUnit, true);
      // A high score means the heart-rate spectrum is concentrated at ONE rate -- not
      // necessarily the rate being paced. Breathing fast and regularly scores well too, so
      // where the peak actually landed has to be said, or the number rewards the wrong thing.
      if (coh.onPace && !coh.onPace.ok) {
        setText(scoreReason,
          `Your heart rhythm is peaking at ${coh.peakRateBpm.toFixed(1)} breaths/min, not the ${coh.onPace.pacerRateBpm} you are being paced at. ` +
          'The score measures how steady the rhythm is, not whether it matches the pacer — so this one is not on pace.');
        show(scoreReason, true);
      } else {
        show(scoreReason, false);
      }
    } else {
      // Never a stale number: the arc empties and the reason replaces the value.
      gauge.set(null);
      setText(scoreValue, '—');
      show(scoreUnit, false);
      setText(scoreReason, `No score: ${coh?.reason ?? 'not enough clean data yet'}.`);
      show(scoreReason, true);
    }
    const lock = coh?.lock;
    if (lock?.ok && Number.isFinite(lock.plv)) {
      setText(plvValue, lock.plv.toFixed(2));
      plvFill.style.width = `${Math.round(Math.max(0, Math.min(1, lock.plv)) * 100)}%`;
    } else {
      setText(plvValue, '—');
      plvFill.style.width = '0%';
    }
    const td = e.detail.timeDomain;
    if (!paced && td) {
      setText(measureBeats, `${td.beats} beats · ${(td.artifactFraction * 100).toFixed(1)}% not usable`);
    }
  });

  // ---------------------------------------------------------------- source events

  /**
   * The heart rate to put on screen: the median of the last few intervals, not the last one.
   *
   * A single missed beat merges two intervals into one of roughly double the length, which as
   * an instantaneous rate reads as half the true heart rate. Showing the raw latest beat put
   * "now 29 bpm" in front of a subject whose actual rate was 62 -- a number low enough to be
   * frightening and plausible enough to be believed. A median over seven beats cannot be moved
   * by one bad interval, and at 5.5 breaths/min seven beats is well under one breath, so it
   * still tracks the respiratory swing rather than flattening it.
   *
   * The tachogram below deliberately keeps plotting every raw beat with artifacts marked --
   * that view is for seeing the wave and its blemishes. This one number is for reading.
   */
  function displayHeartRate(packetHr) {
    const rr = recorder.stream.rr;
    if (rr.length < 3) return Number.isFinite(packetHr) ? packetHr : NaN;
    const recent = rr.slice(-7).slice().sort((a, b) => a - b);
    const mid = recent[recent.length >> 1];
    return mid > 0 ? 60000 / mid : NaN;
  }

  function onPacket(e) {
    lastPacketAt = performance.now();
    const hr = displayHeartRate(e.detail.heartRate);
    if (Number.isFinite(hr)) {
      setText(hrNow, String(Math.round(hr)));
      if (!paced) setText(measureHr, String(Math.round(hr)));
    }
    if (phase === 'stalled') {
      // The recorder pauses itself on a stall, and a paused recorder drops packets, so the
      // session has to be restarted here or it would never pick the beats back up.
      recorder.clearStall();
      recorder.start();
    }
    if (phase === 'running') recorder.acceptPacket(e.detail);
  }

  function onSourceStatus() {
    if (!source.simulated) setText(sourceChip, source.describe());
    updateChrome();
  }

  function onSourceStall() {
    if (phase === 'running' && !recorder.stalled) recorder.markStalled();
  }

  source.addEventListener('rr', onPacket);
  source.addEventListener('status', onSourceStatus);
  source.addEventListener('stall', onSourceStall);

  const onVisibility = () => {
    if (document.hidden && phase === 'running') recorder.pause('paused because the screen was hidden');
  };
  document.addEventListener('visibilitychange', onVisibility);

  // ---------------------------------------------------------------- controls

  function togglePause() {
    if (phase === 'running') {
      recorder.pause('paused');
    } else if (phase === 'paused' || phase === 'stalled') {
      recorder.clearStall();
      recorder.start();
      requestWakeLock();
    }
  }

  async function toggleAudio() {
    if (!audioBtn) return;
    if (audio.enabled) {
      audio.disable();
      audioBtn.textContent = 'Sound cues off';
      return;
    }
    const ok = await audio.enable();
    audioBtn.textContent = ok ? 'Sound cues on' : 'Sound cues unavailable';
  }

  async function requestWakeLock() {
    if (wakeLock || !('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch {
      wakeLock = null;   // not available, or the document is not visible. Not worth a message.
    }
  }

  function releaseWakeLock() {
    try { wakeLock?.release(); } catch { /* already gone */ }
    wakeLock = null;
  }

  // ---------------------------------------------------------------- phases

  function mountLive() {
    clear(bodyWrap);
    bodyWrap.appendChild(liveLayout);
    liveMounted = true;
    show(bar, true);
  }

  function mountOverlay(...children) {
    clear(bodyWrap);
    bodyWrap.appendChild(el('div', { class: 'panel overlay-card' }, ...children));
    liveMounted = false;
  }

  function startRunning() {
    phase = 'running';
    stageStartSec = 0;
    // So the stall watchdog has a reference point even if the very first beat never arrives.
    lastPacketAt = performance.now();
    recorder.start();
    audio.reset();
    requestWakeLock();
    mountLive();
    // A hidden tab gets no animation frames, so nothing would be ticked, computed or drawn while
    // the clock ran on. Better to be honestly paused than to claim ten measured minutes.
    if (document.hidden) recorder.pause('paused because this tab is not visible');
    updateChrome();
  }

  function checkStage() {
    const stage = stages[recorder.currentStage];
    if (!stage) { endSession(); return; }
    if (recorder.elapsedSec - stageStartSec < stage.sec) return;
    const isLast = recorder.currentStage >= stages.length - 1;
    recorder.pause('stage complete');
    showStageBreak(stage, isLast);
  }

  function showStageBreak(stage, isLast) {
    phase = 'rest';
    const restSec = isLast ? 0 : (stage.restSec ?? RF_ASSESSMENT.restSec);
    restEndsAt = isLast ? 0 : performance.now() + restSec * 1000;
    const countdown = el('div', { class: 'metric-value tnum', text: fmtClock(restSec) });
    const comfortRow = el('div', { class: 'row' });
    const mark = (verdict) => {
      recorder.reportComfort(stage.rateBpm, verdict);
      setText(comfortNote, `Recorded: ${stage.rateBpm.toFixed(1)} breaths/min felt ${verdict}.`);
      show(comfortNote, true);
    };
    const comfortNote = el('div', { class: 'small muted', hidden: true });
    comfortRow.append(
      el('button', { onClick: () => mark('comfortable') }, 'Comfortable'),
      el('button', { onClick: () => mark('uncomfortable') }, 'Uncomfortable')
    );
    const nextStage = stages[recorder.currentStage + 1];
    mountOverlay(
      el('h2', { text: isLast ? 'Last rate done' : 'Rest' }),
      el('p', {}, `How did ${stage.rateBpm.toFixed(1)} breaths/min feel? Your own comfort is one of the three criteria this assessment ranks on.`),
      comfortRow,
      comfortNote,
      isLast ? null : el('p', { class: 'muted' }, `Breathe normally. Next: ${nextStage ? nextStage.rateBpm.toFixed(1) : '—'} breaths/min.`),
      isLast ? null : countdown,
      el('div', { class: 'row' },
        // On the last rate, advance once more before finishing: advanceStage is what writes the
        // stage into the log, and without it the final rate would be missing from the ranking.
        el('button', { class: 'primary', onClick: () => (isLast ? (recorder.advanceStage(), endSession()) : advance()) }, isLast ? 'Finish' : 'Skip the rest'),
        el('button', { onClick: () => endSession() }, 'Stop here'))
    );
    restCountdownEl = countdown;
    show(bar, false);
    updateChrome();
  }

  function advance() {
    const next = recorder.advanceStage();
    if (!next) { endSession(); return; }
    if (source.simulated) source.setSimProfile({ breathingRateBpm: next.rateBpm });
    stageStartSec = recorder.elapsedSec;
    phase = 'running';
    recorder.start();
    audio.reset();
    breathTrail = [];
    mountLive();
    updateChrome();
  }

  function takeMark() {
    if (!markSpec) return;
    const entry = recorder.mark(markSpec.id);
    if (!entry) return;
    markBtn.hidden = true;
    show(notice, false);
    toast(`Noted at ${fmtClock(entry.atSec)}. Stay still and upright for the rest of the session.`);
  }

  async function endSession() {
    // A required mark that never happened means there is no test in this recording. Say so before
    // saving a row whose result columns would be blank forever, rather than after.
    const missing = recorder.missingMarks();
    if (missing.length && recorder.stream.length >= MIN_BEATS_TO_SAVE && !ending) {
      const spec = missing[0];
      const ok = window.confirm(
        `You have not recorded "${spec.label}". Without it this recording has no transition in it, ` +
        'so there is no orthostatic result to compute — just ten minutes of beats. ' +
        '\n\nPress Cancel to go back and mark it, or OK to stop and save it anyway.');
      if (!ok) {
        if (markBtn) markBtn.hidden = false;
        return;
      }
    }
    return endSessionInner();
  }

  async function endSessionInner() {
    if (ending || phase === 'context' || phase === 'done') return;
    ending = true;
    if (recorder.running) recorder.pause('stopped');
    releaseWakeLock();
    audio.disable();
    show(bar, false);

    if (recorder.stream.length < MIN_BEATS_TO_SAVE) {
      cancelAnimationFrame(raf);
      toast('Stopped. Too few beats to be worth saving, so nothing was written to the record.');
      navigate('#/');
      return;
    }

    const fields = protocol.contextFields ?? [];
    if (fields.length) {
      phase = 'context';
      const form = contextForm(fields);
      mountOverlay(
        el('h2', { text: 'Before this is saved' }),
        el('p', { class: 'muted' }, 'All optional, and nothing is filled in for you. Leave a field blank rather than guess — a guessed number becomes part of the record.'),
        form.node,
        el('div', { class: 'row' },
          el('button', { class: 'primary big', onClick: () => finalize(form.values()) }, 'Save the session'),
          el('button', { onClick: () => finalize({}) }, 'Save without these'))
      );
    } else {
      finalize({});
    }
  }

  async function finalize(context) {
    let summary;
    try {
      summary = recorder.finish(context);
    } catch (err) {
      toast(`The session could not be summarised: ${err.message}`);
      navigate('#/');
      return;
    }
    phase = 'done';
    cancelAnimationFrame(raf);

    let saveError = null;
    let irregularity = null;
    try {
      const previous = await listSessions();
      const history = previous
        .filter((r) => r.session_id !== summary.row.session_id)
        .map((r) => Number(r.artifact_fraction))
        .filter(Number.isFinite);
      await saveSession(summary.row, summary.beats);
      irregularity = irregularityCheck(Number(summary.row.artifact_fraction), history);
    } catch (err) {
      saveError = err;
    }

    document.body.classList.remove('in-session');
    clear(node);
    node.className = 'stack';
    node.appendChild(renderResults({
      summary,
      protocol,
      irregularity,
      saveError,
      guest,
      simulated: source.simulated,
      onDone: () => navigate('#/'),
      onHistory: () => navigate('#/history')
    }));
  }

  // ---------------------------------------------------------------- render

  function updateChrome() {
    const running = phase === 'running';
    pauseBtn.textContent = running ? 'Pause' : 'Resume';
    pauseBtn.disabled = phase === 'lead-in' || phase === 'rest';

    if (phase === 'stalled') {
      setText(notice, 'No beats — check the finger clip, and keep the hand still and supported. The session is paused and will carry on by itself as soon as beats arrive again. Nothing is being measured until then.');
      notice.className = 'notice bad';
      show(notice, true);
    } else if (phase === 'paused') {
      setText(notice, `Paused${pauseReason ? ` — ${pauseReason}` : ''}. Nothing is being measured while paused.`);
      notice.className = 'notice warn';
      show(notice, true);
    } else {
      show(notice, false);
    }

    const planned = staged ? stages.reduce((a, s) => a + s.sec, 0) : protocol.durationSec;
    const left = Math.max(0, planned - recorder.elapsedSec);
    setText(statusEl, phase === 'rest' ? 'Resting between rates' : `${fmtClock(left)} left · ${source.simulated ? 'simulated beats' : source.describe()}`);

    if (stageChip) {
      const stage = stages[recorder.currentStage];
      setText(stageChip, stage ? `Stage ${recorder.currentStage + 1} of ${stages.length} · ${stage.rateBpm.toFixed(1)} breaths/min` : 'Done');
    }
  }

  function renderLeadIn(now) {
    const left = Math.max(0, LEAD_IN_SEC - (now - leadInStart) / 1000);
    if (leadInCount) setText(leadInCount, String(Math.ceil(left)));
    if (left <= 0) startRunning();
  }

  function renderLive(now) {
    if (!liveMounted) return;
    const pacerState = recorder.pacer ? recorder.pacer.state(now) : null;

    if (pacerState) {
      breath.render({
        target: pacerState.target,
        cyclePosition: pacerState.cyclePosition,
        running: phase === 'running'
      });
      setText(instructionEl, pacerState.stage === 'inhale' ? 'Breathe in'
        : pacerState.stage === 'exhale' ? 'Breathe out'
          : pacerState.stage === 'hold-in' ? 'Hold' : 'Rest');
      setText(countEl, String(Math.max(1, Math.ceil(pacerState.secondsLeftInStage))));
      setText(rateEl, `${pacerState.rateBpm.toFixed(1)} breaths/min · in ${pacerState.inhaleSec.toFixed(1)} s, out ${pacerState.exhaleSec.toFixed(1)} s`);

      if (phase === 'running' && now - breathAt > BREATH_SAMPLE_MS) {
        breathAt = now;
        breathTrail.push({ e: recorder.elapsedSec, target: pacerState.target });
        const cutoff = recorder.elapsedSec - WAVE_WINDOW_SEC * 1.3;
        while (breathTrail.length && breathTrail[0].e < cutoff) breathTrail.shift();
      }

      gauge.render();
      ampBars.render(recorder.cycleHistory);
    }

    if (now - waveAt > 200) {
      waveAt = now;
      waveData = recorder.stream.window(WAVE_WINDOW_SEC);
    }
    wave.render({
      beats: waveData,
      tEnd: recorder.stream.durationSec,
      elapsedNow: recorder.elapsedSec,
      windowSec: WAVE_WINDOW_SEC,
      breath: paced ? breathTrail : null,
      paused: phase !== 'running'
    });

    setText(elapsedEl, fmtClock(recorder.elapsedSec));
    const planned = staged ? stages.reduce((a, s) => a + s.sec, 0) : protocol.durationSec;
    progressFill.style.width = `${Math.min(100, (recorder.elapsedSec / Math.max(1, planned)) * 100).toFixed(1)}%`;
  }

  function frame() {
    raf = requestAnimationFrame(frame);
    const now = performance.now();

    if (phase === 'lead-in') { renderLeadIn(now); return; }

    if (phase === 'running') {
      recorder.tick();
      if (audio.enabled && recorder.pacer) audio.schedule(recorder.pacer, now);
      if (lastPacketAt && now - lastPacketAt > SESSION.rrTimeoutSec * 1000 && !recorder.stalled) {
        recorder.markStalled();
      }
      if (staged) {
        checkStage();
      } else if (recorder.elapsedSec >= recorder.plannedSec) {
        endSession();
        return;
      }
    }

    if (phase === 'rest' && restEndsAt) {
      const left = Math.max(0, (restEndsAt - now) / 1000);
      if (restCountdownEl) setText(restCountdownEl, fmtClock(left));
      if (left <= 0) { advance(); return; }
    }

    if (phase === 'running' || phase === 'paused' || phase === 'stalled') {
      renderLive(now);
      // The prompt to stand, once, at the time the protocol asks for it.
      if (markSpec && markBtn && !recorder.marks.some((m) => m.id === markSpec.id)) {
        const due = recorder.elapsedSec >= markSpec.atSec;
        if (due && markBtn.hidden) {
          markBtn.hidden = false;
          setText(notice, markSpec.prompt);
          show(notice, true);
          notice.className = 'notice warn';
        }
      }

      if (Math.floor(now / 500) !== lastChromeTick) {
        lastChromeTick = Math.floor(now / 500);
        updateChrome();
      }
    }
  }

  // ---------------------------------------------------------------- go

  document.body.classList.add('in-session');
  if (source.simulated && paced) {
    source.setSimProfile({ breathingRateBpm: protocol.rateBpm ?? stages[0]?.rateBpm ?? 5.5, resonanceRateBpm: 5.5 });
  } else if (source.simulated) {
    // Unpaced: a simulated body breathing at a spontaneous rate, so the respiratory-rate
    // estimate has something in the high-frequency band to find.
    source.setSimProfile({ breathingRateBpm: 13.5, resonanceRateBpm: 5.5 });
  }

  leadInCount = el('div', { class: 'metric-value tnum', text: String(LEAD_IN_SEC) });
  mountOverlay(
    el('h2', { text: 'Settle' }),
    el('p', {}, paced
      ? 'Sit upright but easy, rest the sensor hand on something so it does not move, and let the first breath be an ordinary one.'
      : 'Sit still, rest the sensor hand, and breathe exactly as you normally would. Do not slow it down: that would change what is being measured.'),
    leadInCount,
    el('div', { class: 'row' },
      el('button', { class: 'primary', onClick: () => startRunning() }, 'Begin now'),
      el('button', { onClick: () => navigate('#/') }, 'Back'))
  );
  updateChrome();
  raf = requestAnimationFrame(frame);

  return {
    node,
    destroy() {
      cancelAnimationFrame(raf);
      source.removeEventListener('rr', onPacket);
      source.removeEventListener('status', onSourceStatus);
      source.removeEventListener('stall', onSourceStall);
      document.removeEventListener('visibilitychange', onVisibility);
      if (recorder.running) recorder.pause('left the session screen');
      audio.disable();
      releaseWakeLock();
      document.body.classList.remove('in-session');
    }
  };
}
