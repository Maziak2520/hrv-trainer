// Protocol definitions and the session recorder.

import { RRStream } from './rr.js';
import { Pacer } from './pacer.js';
import { timeDomain, rsaAmplitudeByCycle } from './hrv.js';
import { rrPsd, bandPowers, estimateRespiratoryRate } from './spectral.js';
import { computeCoherence } from './coherence.js';
import { median } from './dsp.js';
import { COHERENCE, ANALYSIS_VERSION, RF_ASSESSMENT, SESSION } from './config.js';

/**
 * The exercises.
 *
 * Ordered as the user meets them. The daily practice comes first and needs no assessment: a
 * fixed 5.5 breaths/min is close enough to most people's resonance to train against, and making
 * a 30-minute assessment a prerequisite for the first session is how these projects die in week
 * one. `requiresClearance` protocols are not offered as ready to run — they carry a question for
 * a doctor, not a disclaimer.
 */
export const PROTOCOLS = Object.freeze({
  'paced-daily': {
    id: 'paced-daily',
    label: 'Daily paced breathing',
    blurb: 'The practice. Ten minutes at your training rate, with live feedback on how big and smooth your heart-rate wave is.',
    paced: true,
    rateBpm: 5.5,
    inhaleFraction: 0.4,
    durationSec: 600,
    coach: 'Slow, not big. Breathe low into the belly, gently — a long quiet breath, shallower than feels natural.',
    contextFields: [],
    requiresClearance: false
  },
  'quick-reset': {
    id: 'quick-reset',
    label: 'Quick reset',
    blurb: 'Three minutes, same rate. For between meetings. Habit-builder rather than training stimulus.',
    paced: true,
    rateBpm: 5.5,
    inhaleFraction: 0.4,
    durationSec: 180,
    coach: 'Slow, not big.',
    contextFields: [],
    requiresClearance: false
  },
  'morning-reading': {
    id: 'morning-reading',
    label: 'Morning reading',
    blurb: 'Five minutes, seated, breathing normally — do not pace it. This is the measurement, not the practice.',
    paced: false,
    durationSec: 300,
    coach: 'Sit still, breathe exactly as you normally would, and let your hand rest supported. Do not slow your breathing — that would change what is being measured.',
    contextFields: ['posture', 'wake_to_read_min', 'sleep_hours', 'alcohol_units_prev_evening', 'training_load', 'illness', 'medication', 'notes'],
    requiresClearance: false
  },
  'wind-down': {
    id: 'wind-down',
    label: 'Wind-down',
    blurb: 'Long exhale, in bed. Aimed at relaxation rather than maximum heart-rate swing — a different goal from the daily practice.',
    paced: true,
    rateBpm: 5.0,
    inhaleFraction: 0.33,
    durationSec: 600,
    coach: 'Let the out-breath be twice as long as the in-breath, and keep both gentle.',
    contextFields: [],
    requiresClearance: false
  },
  'deep-breathing-probe': {
    id: 'deep-breathing-probe',
    label: 'Monthly probe',
    blurb: 'Two minutes at exactly 6 breaths/min. Rate and depth fixed, so this number is comparable month to month in a way resting values are not.',
    paced: true,
    rateBpm: 6.0,
    inhaleFraction: 0.5,
    durationSec: 120,
    coach: 'Even in, even out, five seconds each. Same effort every month.',
    contextFields: ['medication', 'notes'],
    requiresClearance: false
  },
  'rf-assessment': {
    id: 'rf-assessment',
    label: 'Resonance rate assessment',
    blurb: `Finds your personal resonance rate across ${RF_ASSESSMENT.rates.length} rates. Around 30 minutes. Worth doing once you have a fortnight of daily sessions behind you.`,
    paced: true,
    staged: true,
    stages: RF_ASSESSMENT.rates.map((rateBpm) => ({ rateBpm, sec: RF_ASSESSMENT.stageSec, restSec: RF_ASSESSMENT.restSec })),
    inhaleFraction: RF_ASSESSMENT.inhaleFraction,
    durationSec: RF_ASSESSMENT.rates.length * (RF_ASSESSMENT.stageSec + RF_ASSESSMENT.restSec),
    coach: 'Keep depth and effort the same at every rate — only the rate changes. Tell the app if any rate feels uncomfortable.',
    contextFields: ['notes'],
    requiresClearance: false
  },
  // Both of these are worth clearing with a doctor before you run them, and both keep their
  // practical cautions afterwards. Clearance is about permission; the mechanics are not.
  // Standing up carries a fall risk for anyone on anticoagulants or prone to dizziness, and a
  // beta-blocker makes the orthostatic result uninterpretable whatever anyone has agreed.
  'orthostatic': {
    id: 'orthostatic',
    label: 'Orthostatic test',
    blurb: 'Five minutes lying, then five standing. Measures how sharply your heart rate rises when you stand and how quickly it settles — a direct read on autonomic responsiveness.',
    paced: false,
    durationSec: 600,
    // The transition is the measurement. Without knowing when it happened there are just ten
    // minutes of beats and no test, so this protocol cannot be finished without the mark.
    marks: [{
      id: 'stand',
      label: 'I am standing now',
      atSec: 300,
      prompt: 'Stand up slowly. Have something to hold. If you feel light-headed, sit down — the test is not worth a fall.',
      required: true
    }],
    coach: 'Lie still and breathe normally for five minutes. The app will tell you when to stand. Stand slowly, then stay still and upright for five more minutes.',
    safety: 'Stand slowly, with something to hold on to, and stop if you feel light-headed or your vision greys. A fall matters more than a missed measurement — especially if you take anticoagulants. Do the first one with somebody nearby.',
    contextFields: ['medication', 'notes'],
    requiresClearance: false,
    medicationNote: 'A non-selective beta-blocker makes this test uninterpretable — it blunts the very reflex being measured. If you start or stop one, record it in `medication` and do not compare across that point.'
  },
  'post-exercise': {
    id: 'post-exercise',
    label: 'Post-exercise recovery',
    blurb: 'Ten minutes sitting quietly straight after exercise, to watch how fast the parasympathetic side comes back. Recovery speed is a stronger signal than any resting number.',
    paced: false,
    durationSec: 600,
    coach: 'Sit down as soon as you finish exercising and start this. Breathe normally, stay still, and let your hand rest supported.',
    safety: 'Zone 2 effort — conversational pace. This measures recovery, so it does not need a hard session and should not have one.',
    contextFields: ['training_load', 'medication', 'notes'],
    requiresClearance: false,
    medicationNote: 'Start recording within a minute or so of stopping. The early recovery is the part that carries the signal, and it is over quickly.'
  }
});

export function localIsoStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Crockford's base32 alphabet: no I, L, O or U, so nothing in a suffix can be misread as a digit
 * or turn into an accidental word. Lowercase to sit quietly beside the protocol slug.
 */
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const ID_SUFFIX_CHARS = 4;

/**
 * A short random tail for a session id.
 *
 * `crypto.getRandomValues` rather than Math.random because the whole point is that two devices
 * that cannot see each other never agree, and Math.random on a freshly booted device is not
 * something to bet a clinical record on.
 */
export function randomIdSuffix(chars = ID_SUFFIX_CHARS, getRandomValues = null) {
  const fill = getRandomValues ?? ((buf) => globalThis.crypto.getRandomValues(buf));
  const bytes = new Uint8Array(chars);
  fill(bytes);
  let out = '';
  for (let i = 0; i < chars; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

/**
 * `YYYYMMDD-HHMMSS-<protocol>-<random>`.
 *
 * The timestamp stays the prefix, so ids still sort chronologically as plain strings and are still
 * readable at a glance. The random tail is there because the timestamp alone is not unique across
 * devices: a factory-reset tablet whose clock has not yet synced can mint an id that already
 * exists in real history, and the server -- correctly, append-only -- answers 409 rather than
 * overwriting. Without the tail that session is silently refused forever. Four base32 characters
 * is a million values, which is far past what a household generates in a second.
 */
export function makeSessionId(date, protocol, suffix = null) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${stamp}-${protocol}-${suffix ?? randomIdSuffix()}`;
}

/**
 * Records one session: owns the beat stream, the pacer, and the rolling metrics.
 *
 * Emits 'tick' (every animation frame the host drives), 'metrics' (each coherence update),
 * 'cycle' (each completed breath, with that breath's RSA amplitude), 'stage' during staged
 * protocols, and 'ended'.
 */
export class SessionRecorder extends EventTarget {
  constructor({ protocol, rateBpm = null, now = () => performance.now(), startedAtDate = null,
    device = 'CorSense', simulated = false } = {}) {
    super();
    // What produced these beats, recorded rather than assumed. `device` used to be hard-coded
    // to 'CorSense', which made a session driven by sim.js indistinguishable in sessions.csv
    // from one measured off a body -- and the standing rule for this record is that devices are
    // never mixed in one trend. Synthetic beats in the trend would be worse than no trend.
    this.device = simulated ? 'simulator' : device;
    this.simulated = !!simulated;
    this.protocol = typeof protocol === 'string' ? PROTOCOLS[protocol] : protocol;
    if (!this.protocol) throw new Error(`unknown protocol: ${protocol}`);
    this.now = now;
    this.stream = new RRStream();
    this.pacer = this.protocol.paced
      ? new Pacer({
        rateBpm: rateBpm ?? this.protocol.rateBpm ?? this.protocol.stages?.[0]?.rateBpm,
        inhaleFraction: this.protocol.inhaleFraction
      })
      : null;
    this.startedAtDate = startedAtDate ?? new Date();
    this.startedAtClock = null;
    this.elapsedBeforePause = 0;
    this.running = false;
    this.ended = false;
    this.stalled = false;
    this.coherenceHistory = [];   // {tSec, score, ratio, plv}
    this.cycleHistory = [];       // {index, amplitude}
    this.stageLog = [];           // staged protocols
    this.currentStage = 0;
    this.comfortReports = {};     // rateBpm -> 'comfortable' | 'uncomfortable'
    // Moments the user reported, in session-elapsed seconds. For the orthostatic test the mark IS
    // the measurement: without knowing when he stood, ten minutes of beats contain no test at all.
    this.marks = [];
    this.context = {};
    this._lastCoherenceAt = -Infinity;
    this._lastCycleIndex = -1;
    this.sessionId = makeSessionId(this.startedAtDate, this.protocol.id);
  }

  get elapsedSec() {
    if (!this.running) return this.elapsedBeforePause;
    return this.elapsedBeforePause + (this.now() - this.startedAtClock) / 1000;
  }

  get plannedSec() {
    return this.protocol.durationSec ?? 0;
  }

  get progress() {
    return this.plannedSec ? Math.min(1, this.elapsedSec / this.plannedSec) : 0;
  }

  start() {
    if (this.ended) throw new Error('session already ended');
    this.startedAtClock = this.now();
    this.running = true;
    this.stalled = false;
    this.pacer?.start(this.now());
    this.dispatchEvent(new CustomEvent('state', { detail: { running: true } }));
  }

  pause(reason = null) {
    if (!this.running) return;
    this.elapsedBeforePause = this.elapsedSec;
    this.running = false;
    this.pacer?.pause(this.now());
    this.dispatchEvent(new CustomEvent('state', { detail: { running: false, reason } }));
  }

  /** A stall is a pause with a cause: no beats means the clip or the finger moved. */
  markStalled() {
    this.stalled = true;
    this.pause('no beats from the sensor — check the finger clip');
  }

  clearStall() {
    this.stalled = false;
  }

  /** Feed one BLE packet (or one simulated packet). */
  acceptPacket({ intervalsMs }) {
    if (!intervalsMs?.length) return;
    // A stall is involuntary -- the clip shifted, the finger went cold -- and it is cleared by
    // the very beats that a not-running recorder would drop. So beats returning ends the stall
    // and resumes on the spot. A DELIBERATE pause is different and still drops packets: nothing
    // should be measured while the user has stepped away.
    if (this.stalled) {
      this.clearStall();
      if (!this.running) this.start();
    }
    if (!this.running) return;
    const clock = this.now();
    this.stream.push(intervalsMs, {
      pacerPhase: this.pacer?.running ? this.pacer.phase(clock) : NaN,
      pacerCycle: this.pacer?.running ? this.pacer.cycleIndex(clock) : NaN,
      receivedAt: clock
    });
  }

  /**
   * Drive periodic computation. Call from the host's animation frame; it does the expensive
   * spectral work only every COHERENCE.updateSec and the cheap per-breath work on each
   * completed cycle.
   */
  tick() {
    if (!this.running) return null;
    const tSec = this.elapsedSec;
    const clock = this.now();
    const pacerState = this.pacer?.running ? this.pacer.state(clock) : null;

    if (pacerState && pacerState.cycleIndex > this._lastCycleIndex) {
      const completed = this._lastCycleIndex;
      this._lastCycleIndex = pacerState.cycleIndex;
      if (completed >= 0) this._emitCycle(completed);
    }

    if (tSec - this._lastCoherenceAt >= COHERENCE.updateSec && this.stream.durationSec >= COHERENCE.windowSec * 0.5) {
      this._lastCoherenceAt = tSec;
      this._emitMetrics(tSec);
    }

    this.dispatchEvent(new CustomEvent('tick', { detail: { tSec, pacerState } }));
    return { tSec, pacerState };
  }

  _emitCycle(cycleIndex) {
    const all = this.stream.all();
    const { perCycle } = rsaAmplitudeByCycle(all.rr, all.flags, all.pacerCycle, cycleIndex);
    if (!perCycle.length) return;
    const entry = { index: cycleIndex, amplitude: perCycle[0].amplitude, beats: perCycle[0].beats };
    this.cycleHistory.push(entry);
    this.dispatchEvent(new CustomEvent('cycle', { detail: entry }));
  }

  _emitMetrics(tSec) {
    const win = this.stream.window(COHERENCE.windowSec);
    const coh = computeCoherence(win, { pacerRateBpm: this.pacer?.running ? this.pacer.rateBpm : null });
    const td = timeDomain(win.rr, win.flags);
    if (coh.ok) {
      this.coherenceHistory.push({ tSec, score: coh.score, ratio: coh.ratio, plv: coh.lock?.plv ?? NaN });
    }
    this.dispatchEvent(new CustomEvent('metrics', { detail: { tSec, coherence: coh, timeDomain: td, window: win } }));
    return coh;
  }

  // --- staged protocols -----------------------------------------------------

  advanceStage() {
    const stages = this.protocol.stages ?? [];
    if (this.currentStage >= stages.length) return null;
    const finished = stages[this.currentStage];
    this.stageLog.push({
      index: this.currentStage,
      rateBpm: finished.rateBpm,
      startSec: this._stageStartSec ?? 0,
      endSec: this.elapsedSec
    });
    this.currentStage++;
    const next = stages[this.currentStage] ?? null;
    this._stageStartSec = this.elapsedSec;
    if (next) this.pacer.setRate(next.rateBpm, this.now());
    this.dispatchEvent(new CustomEvent('stage', { detail: { index: this.currentStage, stage: next, log: this.stageLog } }));
    return next;
  }

  reportComfort(rateBpm, verdict) {
    this.comfortReports[String(rateBpm)] = verdict;
  }

  /**
   * Record that something happened now — standing up, in practice.
   *
   * Stored against the BEAT CLOCK as well as session-elapsed time, because the analysis slices
   * beats and the two clocks have different origins. That mismatch is exactly what silently broke
   * per-breath amplitude once already.
   */
  mark(id) {
    if (this.marks.some((m) => m.id === id)) return null;
    const entry = {
      id,
      atSec: this.elapsedSec,
      atBeatSec: this.stream.durationSec,
      beatIndex: this.stream.length
    };
    this.marks.push(entry);
    this.dispatchEvent(new CustomEvent('mark', { detail: entry }));
    return entry;
  }

  /** Marks this protocol declares but has not received. A required one blocks finishing. */
  missingMarks() {
    return (this.protocol.marks ?? [])
      .filter((m) => m.required && !this.marks.some((got) => got.id === m.id));
  }

  // --- finish ---------------------------------------------------------------

  finish(context = {}) {
    this.pause('finished');
    this.ended = true;
    this.context = { ...this.context, ...context };
    const summary = summarizeSession(this);
    this.dispatchEvent(new CustomEvent('ended', { detail: summary }));
    return summary;
  }
}

/**
 * Turn a finished recorder into one CSV row plus the raw beats.
 *
 * Every field here is recomputable from the beats file, which is the point: the summary is a
 * convenience, the intervals are the record.
 */
export function summarizeSession(rec) {
  const all = rec.stream.all();
  const td = timeDomain(all.rr, all.flags);
  const spec = rrPsd(all.t, all.rr, all.flags);
  const bands = spec.freq ? bandPowers(spec.freq, spec.psd) : {};

  // Respiratory rate is only meaningful for an unpaced reading; on a paced session the answer
  // is the pacer rate by construction and reporting it would be circular.
  const resp = !rec.protocol.paced && spec.freq
    ? estimateRespiratoryRate(spec.freq, spec.psd)
    : { ok: false, reason: 'paced session' };

  const scores = rec.coherenceHistory.map((h) => h.score).filter(Number.isFinite);
  const plvs = rec.coherenceHistory.map((h) => h.plv).filter(Number.isFinite);
  const amps = rec.cycleHistory.map((c) => c.amplitude).filter(Number.isFinite);

  const quality = describeQuality(td.artifactFraction, spec.maxGapSec);

  // Split the record at each mark and describe each side. For the orthostatic test that is the
  // whole point: the number worth having is the difference across the transition, not either half.
  const phases = summarisePhases(all, rec.marks);

  return {
    row: {
      session_id: rec.sessionId,
      date: localIsoStamp(rec.startedAtDate).slice(0, 10),
      start_time: localIsoStamp(rec.startedAtDate),
      protocol: rec.protocol.id,
      analysis_version: ANALYSIS_VERSION,
      device: rec.device,
      simulated: rec.simulated ? 'yes' : '',
      duration_sec: round(rec.elapsedSec, 1),
      paced_rate_bpm: rec.pacer ? round(rec.pacer.rateBpm, 2) : '',
      inhale_fraction: rec.pacer ? round(rec.pacer.inhaleFraction, 2) : '',

      beats: td.beats,
      usable_beats: td.usableBeats,
      artifact_fraction: round(td.artifactFraction, 4),
      max_gap_sec: round(spec.maxGapSec, 2),
      quality: quality.label,
      irregularity_note: quality.note ?? '',

      mean_hr: round(td.meanHR, 1),
      mean_rr: round(td.meanRR, 1),
      sdnn: round(td.sdnn, 1),
      rmssd: round(td.rmssd, 1),
      ln_rmssd: round(td.lnRmssd, 3),
      pnn50: round(td.pnn50, 1),
      hr_max_minus_hr_min: round(td.hrMaxMinusHrMin, 1),

      rsa_amplitude_mean: amps.length ? round(amps.reduce((a, b) => a + b, 0) / amps.length, 1) : '',
      rsa_cycles: amps.length,

      coherence_mean: scores.length ? round(scores.reduce((a, b) => a + b, 0) / scores.length, 2) : '',
      coherence_median: scores.length ? round(median(scores), 2) : '',
      coherence_best: scores.length ? round(Math.max(...scores), 2) : '',
      plv_mean: plvs.length ? round(plvs.reduce((a, b) => a + b, 0) / plvs.length, 3) : '',

      vlf_power: round(bands.vlf, 1),
      lf_power: round(bands.lf, 1),
      hf_power: round(bands.hf, 1),
      lf_hf_ratio: round(bands.lfHfRatio, 2),

      // Orthostatic result. Blank on every other protocol rather than zero, because absent and
      // zero mean different things everywhere else in this record too.
      stand_at_sec: rec.marks.find((m) => m.id === 'stand') ? round(rec.marks.find((m) => m.id === 'stand').atBeatSec, 1) : '',
      hr_before: phases.before ? round(phases.before.meanHR, 1) : '',
      hr_after: phases.after ? round(phases.after.meanHR, 1) : '',
      hr_rise: phases.rise !== null ? round(phases.rise, 1) : '',
      rmssd_before: phases.before ? round(phases.before.rmssd, 1) : '',
      rmssd_after: phases.after ? round(phases.after.rmssd, 1) : '',

      resp_rate_bpm: resp.ok ? round(resp.rateBpm, 2) : '',
      resp_rate_confidence: resp.ok ? round(resp.confidence, 2) : '',

      posture: rec.context.posture ?? '',
      wake_to_read_min: rec.context.wake_to_read_min ?? '',
      sleep_hours: rec.context.sleep_hours ?? '',
      alcohol_units_prev_evening: rec.context.alcohol_units_prev_evening ?? '',
      training_load: rec.context.training_load ?? '',
      illness: rec.context.illness ?? '',
      medication: rec.context.medication ?? '',
      annotation: rec.context.annotation ?? '',
      notes: rec.context.notes ?? ''
    },
    beats: {
      rr: all.rr,
      t: all.t,
      flags: all.flags,
      pacerPhase: all.pacerPhase,
      pacerCycle: all.pacerCycle
    },
    detail: {
      timeDomain: td,
      marks: rec.marks,
      phases,
      bands,
      respiratory: resp,
      quality,
      stageLog: rec.stageLog,
      comfortReports: rec.comfortReports,
      coherenceHistory: rec.coherenceHistory,
      cycleHistory: rec.cycleHistory
    }
  };
}

/**
 * Time-domain metrics either side of the first mark.
 *
 * Both halves are computed over the beats actually recorded in each, and the first 30 seconds after
 * the mark are DISCARDED: the immediate response to standing is a transient that says more about
 * the moment of standing than about autonomic tone, and including it makes the "after" figure
 * depend on how briskly someone got up.
 */
export function summarisePhases(all, marks, { settleSec = 30 } = {}) {
  const mark = marks?.[0];
  if (!mark) return { before: null, after: null, rise: null, rmssdDrop: null };

  const slice = (from, to) => {
    const rr = [], flags = [];
    for (let i = 0; i < all.t.length; i++) {
      if (all.t[i] < from || (to !== null && all.t[i] >= to)) continue;
      rr.push(all.rr[i]); flags.push(all.flags[i]);
    }
    // Fewer than 30 beats is under half a minute; a mean HR from that is noise dressed as a number.
    return rr.length >= 30 ? timeDomain(rr, flags) : null;
  };

  const before = slice(0, mark.atBeatSec);
  const after = slice(mark.atBeatSec + settleSec, null);
  return {
    before, after,
    settleSec,
    rise: before && after ? after.meanHR - before.meanHR : null,
    rmssdDrop: before && after ? before.rmssd - after.rmssd : null
  };
}

function describeQuality(artifactFraction, maxGapSec) {
  if (!Number.isFinite(artifactFraction)) return { label: 'unknown', note: null };
  if (artifactFraction > COHERENCE.maxArtifactFraction || maxGapSec > COHERENCE.maxGapSec) {
    return {
      label: 'poor',
      note: `${(artifactFraction * 100).toFixed(1)}% of beats irregular or missing` +
        (maxGapSec > COHERENCE.maxGapSec ? `, longest gap ${maxGapSec.toFixed(1)} s` : '')
    };
  }
  if (artifactFraction > COHERENCE.warnArtifactFraction) {
    return { label: 'fair', note: `${(artifactFraction * 100).toFixed(1)}% of beats irregular` };
  }
  return { label: 'good', note: null };
}

/**
 * Is this session's irregularity unusual for this person?
 *
 * This is deliberately a first-class trend and not per-session hygiene. Atrial fibrillation
 * presents to this app as exactly what the artifact detector suppresses, and the earlier
 * design's response -- mark the session low quality and show nothing -- would have deleted the
 * one signal in the whole system that could carry real clinical information. So a sustained
 * rise gets escalated to the user in plain words, and there is no readiness score anywhere that
 * could show green beside it.
 *
 * @param {number} current artifact fraction of the session just finished
 * @param {number[]} history artifact fractions of previous sessions, chronological
 */
export function irregularityCheck(current, history, { minHistory = 10, multiple = 3, floor = 0.05 } = {}) {
  const past = history.filter((v) => Number.isFinite(v));
  if (past.length < minHistory) {
    return { escalate: false, reason: 'not enough history yet to know your normal' };
  }
  const norm = median(past);
  const threshold = Math.max(floor, norm * multiple);
  if (current <= threshold) return { escalate: false, norm, threshold };
  return {
    escalate: true,
    norm,
    threshold,
    message:
      'The beat-to-beat record from this session is much more irregular than your own normal. ' +
      'This app cannot tell the difference between sensor noise and a rhythm abnormality such as ' +
      'atrial fibrillation. If it keeps happening, it needs a clinical ECG — not an app.'
  };
}

function round(v, dp) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

export { SESSION };
