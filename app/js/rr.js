// RR interval stream: beat clock reconstruction and artifact classification.
//
// The governing rule: flag, never invent.
// A single missed beat from a finger PPG clip can double RMSSD, so a beat that
// cannot be trusted is labelled and excluded from the time-domain metrics. It is
// interpolated across only for the spectral path, which needs an evenly sampled
// series and cannot tolerate holes -- and that path refuses to report at all once
// too much of the window is interpolated.

import { median, quartileDeviation } from './dsp.js';

export const OK = 'ok';
export const RANGE = 'range';       // outside physiological limits
export const MISSED = 'missed';     // roughly a doubled interval: a beat was not detected
export const EXTRA = 'extra';       // roughly a halved interval: a spurious detection
export const LONG = 'long';         // isolated long interval, e.g. post-ectopic pause
export const SHORT = 'short';       // isolated short interval, e.g. an ectopic

export const DEFAULTS = Object.freeze({
  minMs: 300,          // HR 200
  maxMs: 2000,         // HR 30
  absToleranceMs: 60,  // floor, so a very steady record does not flag ordinary jitter
  qdMultiplier: 5.2,   // Lipponen & Tarvainen use 5.2 x quartile deviation
  scaleWindow: 91,     // beats used for the local robust scale estimate (odd)
  maxRelTolerance: 0.5 // cap so the adaptive threshold cannot go arbitrarily wide
});

/**
 * Classify each RR interval.
 *
 * Deliberately NOT a deviation-from-local-median test. Resonance breathing produces
 * a genuine 200 ms peak-to-trough swing in RR at 0.1 Hz; a median test reads that
 * healthy oscillation as a wall of artifacts. This uses the second difference against
 * the midpoint of the neighbouring beats, which follows a smooth oscillation, with an
 * adaptive threshold from the local quartile deviation of that same statistic. A real
 * ectopic is an outlier relative to the ongoing RSA; a big smooth RSA is not.
 *
 * @param {ArrayLike<number>} rrMs
 * @returns {{flags: string[], artifactFraction: number, counts: Object}}
 */
export function classifyBeats(rrMs, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const n = rrMs.length;
  const flags = new Array(n).fill(OK);

  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(rrMs[i]) || rrMs[i] < o.minMs || rrMs[i] > o.maxMs) flags[i] = RANGE;
  }

  if (n >= 3) {
    // dd[i] is how far beat i sits from the straight line joining its neighbours.
    const dd = new Float64Array(n).fill(NaN);
    for (let i = 1; i < n - 1; i++) {
      if (flags[i - 1] === RANGE || flags[i + 1] === RANGE) continue;
      dd[i] = rrMs[i] - 0.5 * (rrMs[i - 1] + rrMs[i + 1]);
    }

    const finite = [];
    for (let i = 0; i < n; i++) if (Number.isFinite(dd[i])) finite.push(dd[i]);

    for (let i = 1; i < n - 1; i++) {
      if (flags[i] !== OK || !Number.isFinite(dd[i])) continue;
      const scale = localScale(dd, i, o.scaleWindow, finite);
      const med = localMedian(rrMs, flags, i, 11);
      if (!Number.isFinite(med)) continue;

      let tol = Math.max(o.absToleranceMs, o.qdMultiplier * scale);
      tol = Math.min(tol, o.maxRelTolerance * med);
      if (Math.abs(dd[i]) <= tol) continue;

      if (rrMs[i] > 1.75 * med) flags[i] = MISSED;
      else if (rrMs[i] < 0.65 * med) flags[i] = EXTRA;
      else flags[i] = dd[i] > 0 ? LONG : SHORT;
    }
  }

  const counts = {};
  let bad = 0;
  for (const f of flags) {
    counts[f] = (counts[f] ?? 0) + 1;
    if (f !== OK) bad++;
  }
  return { flags, artifactFraction: n ? bad / n : 0, counts };
}

function localScale(dd, i, windowBeats, allFinite) {
  const half = windowBeats >> 1;
  const win = [];
  for (let j = i - half; j <= i + half; j++) {
    if (j < 0 || j >= dd.length) continue;
    if (Number.isFinite(dd[j])) win.push(dd[j]);
  }
  let qd = quartileDeviation(win.length >= 8 ? win : allFinite);
  if (!Number.isFinite(qd) || qd <= 0) qd = 0;
  return qd;
}

function localMedian(rrMs, flags, i, windowBeats) {
  const half = windowBeats >> 1;
  const win = [];
  for (let j = i - half; j <= i + half; j++) {
    if (j < 0 || j >= rrMs.length || j === i) continue;
    if (flags[j] === RANGE) continue;
    win.push(rrMs[j]);
  }
  if (win.length < 2) return NaN;
  return median(win);
}

/**
 * Beat times, in seconds, from the start of the record.
 *
 * The RR intervals are themselves the clock -- packet arrival time is far too jittery
 * to time beats by. Beat i is placed at the cumulative sum of intervals up to and
 * including i, so beat[i].t is the moment the interval rr[i] ended.
 */
export function beatTimes(rrMs) {
  const t = new Float64Array(rrMs.length);
  let acc = 0;
  for (let i = 0; i < rrMs.length; i++) {
    acc += rrMs[i];
    t[i] = acc / 1000;
  }
  return t;
}

/**
 * Live RR accumulator. Owns the raw record for one session and nothing else --
 * every metric is a pure function of what this hands out, so all of it is testable
 * without a browser or a sensor.
 */
export class RRStream {
  constructor({ classifyOptions = {} } = {}) {
    this.rr = [];              // ms, in arrival order
    this.t = [];               // s, cumulative beat time
    this.pacerPhase = [];      // radians at the beat, or NaN when unpaced
    // Which breath the beat fell in, straight from the pacer. Stored rather than derived,
    // because the beat clock (cumulative RR from the first beat) and the pacer clock have
    // different origins and drift apart at every pause and every rate change. Comparing them
    // is what made per-breath amplitude stop firing; recording the pacer's own answer at the
    // moment of the beat removes the comparison entirely.
    this.pacerCycle = [];      // integer cycle index, or NaN when unpaced
    this.receivedAt = [];      // ms, performance.now() when the packet arrived
    this.flags = [];
    this.classifyOptions = classifyOptions;
    this._acc = 0;
    this._dirty = false;
  }

  /** Append intervals from one BLE notification. */
  push(intervalsMs, { pacerPhase = NaN, pacerCycle = NaN, receivedAt = NaN } = {}) {
    for (const rr of intervalsMs) {
      if (!Number.isFinite(rr) || rr <= 0) continue;
      this._acc += rr;
      this.rr.push(rr);
      this.t.push(this._acc / 1000);
      this.pacerPhase.push(pacerPhase);
      this.pacerCycle.push(pacerCycle);
      this.receivedAt.push(receivedAt);
      this.flags.push(OK);
    }
    this._dirty = true;
  }

  get length() { return this.rr.length; }
  get durationSec() { return this.rr.length ? this.t[this.t.length - 1] : 0; }

  /** Reclassify the whole record. Cheap enough at session scale to just redo it. */
  reclassify() {
    const { flags, artifactFraction, counts } = classifyBeats(this.rr, this.classifyOptions);
    this.flags = flags;
    this._dirty = false;
    return { artifactFraction, counts };
  }

  /** The trailing `seconds` of the record as plain arrays. */
  window(seconds) {
    if (this._dirty) this.reclassify();
    const end = this.durationSec;
    const start = end - seconds;
    let i0 = 0;
    while (i0 < this.t.length && this.t[i0] < start) i0++;
    return {
      rr: this.rr.slice(i0),
      t: this.t.slice(i0),
      flags: this.flags.slice(i0),
      pacerPhase: this.pacerPhase.slice(i0),
      pacerCycle: this.pacerCycle.slice(i0),
      startIndex: i0,
      spanSec: end - (this.t[i0] ?? end)
    };
  }

  all() {
    if (this._dirty) this.reclassify();
    return {
      rr: this.rr.slice(),
      t: this.t.slice(),
      flags: this.flags.slice(),
      pacerPhase: this.pacerPhase.slice(),
      pacerCycle: this.pacerCycle.slice(),
      spanSec: this.durationSec
    };
  }
}
