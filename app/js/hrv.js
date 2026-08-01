// Time-domain HRV metrics.
//
// Every one of these is breathing-rate and posture dependent. RMSSD measured while
// breathing at 6/min is not the same quantity as RMSSD measured at rest and the two
// must never be averaged together -- which is why sessions carry a protocol type and
// the trend charts split on it.

import { OK } from './rr.js';
import { median } from './dsp.js';

/**
 * @param {ArrayLike<number>} rrMs
 * @param {string[]} flags per-beat labels from classifyBeats
 */
export function timeDomain(rrMs, flags) {
  const n = rrMs.length;
  const good = [];
  for (let i = 0; i < n; i++) if (flags[i] === OK) good.push(rrMs[i]);

  if (good.length < 2) {
    return {
      beats: n, usableBeats: good.length, artifactFraction: n ? 1 - good.length / n : 0,
      meanRR: NaN, meanHR: NaN, sdnn: NaN, rmssd: NaN, lnRmssd: NaN, pnn50: NaN,
      hrMax: NaN, hrMin: NaN, hrMaxMinusHrMin: NaN, sd1: NaN, successivePairs: 0
    };
  }

  const meanRR = good.reduce((a, b) => a + b, 0) / good.length;
  let sumSq = 0;
  for (const rr of good) sumSq += (rr - meanRR) ** 2;
  // Sample standard deviation, matching the HRV literature convention.
  const sdnn = Math.sqrt(sumSq / (good.length - 1));

  // Successive differences only across pairs of adjacent beats that are BOTH clean.
  // Skipping a flagged beat and differencing across the hole would manufacture a
  // large difference out of nothing -- the classic way to inflate RMSSD.
  let sumDiffSq = 0;
  let pairs = 0;
  let above50 = 0;
  for (let i = 1; i < n; i++) {
    if (flags[i] !== OK || flags[i - 1] !== OK) continue;
    const d = rrMs[i] - rrMs[i - 1];
    sumDiffSq += d * d;
    if (Math.abs(d) > 50) above50++;
    pairs++;
  }
  const rmssd = pairs > 0 ? Math.sqrt(sumDiffSq / pairs) : NaN;

  const hrs = good.map((rr) => 60000 / rr);
  const hrMax = Math.max(...hrs);
  const hrMin = Math.min(...hrs);

  return {
    beats: n,
    usableBeats: good.length,
    artifactFraction: n ? 1 - good.length / n : 0,
    meanRR,
    meanHR: 60000 / meanRR,
    medianRR: median(good),
    sdnn,
    rmssd,
    lnRmssd: Number.isFinite(rmssd) && rmssd > 0 ? Math.log(rmssd) : NaN,
    pnn50: pairs > 0 ? (100 * above50) / pairs : NaN,
    sd1: Number.isFinite(rmssd) ? rmssd / Math.SQRT2 : NaN,
    hrMax,
    hrMin,
    hrMaxMinusHrMin: hrMax - hrMin,
    successivePairs: pairs
  };
}

/**
 * Per-breath-cycle RSA amplitude: mean of (HR max - HR min) taken within each cycle.
 *
 * This is the criterion the resonance-frequency protocol ranks on, and unlike a whole-record
 * HR max minus HR min it is not decided by a single outlier beat. It also responds within one
 * breath, which makes it the right signal for live coaching -- the spectral coherence score
 * lags by its 64 s window and cannot tell you that this particular breath was shallow.
 *
 * @param {ArrayLike<number>} t beat times, seconds
 * @param {ArrayLike<number>} rrMs
 * @param {string[]} flags
 * @param {Array<{start:number,end:number}>} cycles breath cycle spans in seconds
 */
export function rsaAmplitudePerCycle(t, rrMs, flags, cycles) {
  const perCycle = [];
  for (const cycle of cycles) {
    let hi = -Infinity, lo = Infinity, count = 0;
    for (let i = 0; i < t.length; i++) {
      if (t[i] < cycle.start || t[i] >= cycle.end) continue;
      if (flags[i] !== OK) continue;
      const hr = 60000 / rrMs[i];
      if (hr > hi) hi = hr;
      if (hr < lo) lo = hr;
      count++;
    }
    // Fewer than four clean beats cannot describe a peak and a trough.
    if (count >= 4) perCycle.push({ start: cycle.start, end: cycle.end, amplitude: hi - lo, beats: count });
  }
  const amps = perCycle.map((c) => c.amplitude);
  return {
    perCycle,
    meanAmplitude: amps.length ? amps.reduce((a, b) => a + b, 0) / amps.length : NaN,
    medianAmplitude: amps.length ? median(amps) : NaN,
    cyclesUsed: amps.length
  };
}

/**
 * Per-breath RSA amplitude, grouped by the pacer's own cycle index recorded at each beat.
 *
 * This is the live path, and it replaces slicing beats by time span. The time-span version
 * compared a pacer-elapsed span against the beat clock -- two clocks with different origins
 * that drift apart at every pause and every rate change -- so for later stages of a session
 * the span often contained no beats at all and the per-breath number silently stopped
 * appearing. Grouping by a label written at the moment of the beat cannot drift.
 *
 * @param {ArrayLike<number>} rrMs
 * @param {string[]} flags
 * @param {ArrayLike<number>} pacerCycle integer cycle index per beat, NaN when unpaced
 * @param {number|null} onlyCycle restrict to one cycle, or null for all of them
 */
export function rsaAmplitudeByCycle(rrMs, flags, pacerCycle, onlyCycle = null) {
  const byCycle = new Map();
  for (let i = 0; i < rrMs.length; i++) {
    const k = pacerCycle?.[i];
    if (!Number.isFinite(k)) continue;
    if (onlyCycle !== null && k !== onlyCycle) continue;
    if (flags[i] !== OK) continue;
    const hr = 60000 / rrMs[i];
    const cur = byCycle.get(k);
    if (!cur) byCycle.set(k, { index: k, hi: hr, lo: hr, beats: 1 });
    else {
      if (hr > cur.hi) cur.hi = hr;
      if (hr < cur.lo) cur.lo = hr;
      cur.beats++;
    }
  }

  const perCycle = [];
  for (const c of [...byCycle.values()].sort((a, b) => a.index - b.index)) {
    // Fewer than four clean beats cannot describe a peak and a trough.
    if (c.beats >= 4) perCycle.push({ index: c.index, amplitude: c.hi - c.lo, beats: c.beats });
  }
  const amps = perCycle.map((c) => c.amplitude);
  return {
    perCycle,
    meanAmplitude: amps.length ? amps.reduce((a, b) => a + b, 0) / amps.length : NaN,
    medianAmplitude: amps.length ? median(amps) : NaN,
    cyclesUsed: amps.length
  };
}

/**
 * Baseline statistics for a run of morning readings.
 *
 * On the log scale, because RMSSD is strongly right-skewed: a 10 ms rise from 20 ms is not
 * the same event as a 10 ms rise from 80 ms, and averaging raw RMSSD lets one good morning
 * dominate a week. lnRMSSD is roughly normal, so a standard deviation actually means
 * something and the coefficient of variation is comparable between people.
 *
 * @param {number[]} rmssdValues in chronological order
 */
export function baselineStats(rmssdValues, { window = 7 } = {}) {
  const vals = rmssdValues.filter((v) => Number.isFinite(v) && v > 0);
  if (vals.length === 0) {
    return { n: 0, mean: NaN, lnMean: NaN, lnSd: NaN, cvPercent: NaN, rolling: [], smallestDetectableChangePercent: NaN };
  }
  const lns = vals.map(Math.log);
  const lnMean = lns.reduce((a, b) => a + b, 0) / lns.length;
  const lnSd = lns.length > 1
    ? Math.sqrt(lns.reduce((a, b) => a + (b - lnMean) ** 2, 0) / (lns.length - 1))
    : NaN;

  const rolling = [];
  for (let i = 0; i < vals.length; i++) {
    const from = Math.max(0, i - window + 1);
    const slice = lns.slice(from, i + 1);
    rolling.push(Math.exp(slice.reduce((a, b) => a + b, 0) / slice.length));
  }

  // How large a shift in the rolling mean is distinguishable from day-to-day noise.
  // Standard error of a mean of `window` readings, at roughly 95% confidence, expressed
  // as a percentage because that is how the change is usually discussed.
  const sdc = Number.isFinite(lnSd) ? (Math.exp(1.96 * Math.SQRT2 * lnSd / Math.sqrt(window)) - 1) * 100 : NaN;

  return {
    n: vals.length,
    mean: Math.exp(lnMean),
    lnMean,
    lnSd,
    cvPercent: Number.isFinite(lnSd) ? (Math.exp(lnSd) - 1) * 100 : NaN,
    rolling,
    smallestDetectableChangePercent: sdc
  };
}
