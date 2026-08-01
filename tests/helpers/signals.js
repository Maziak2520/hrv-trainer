// Analytic signal construction for the validation suite.
//
// Nothing in this file imports app/js/sim.js, and nothing in tests/ may. The simulator
// shares an author with the analyser, so agreement between them is not evidence
// (docs/plan.md section 5). Everything here is either a closed-form expression whose
// spectrum is known from theory, or a deterministic PRNG whose only job is to stop a
// test being accidentally satisfied by a degenerate constant input.
//
// The PRNG is a plain 32-bit LCG written out here rather than reused from sim.js, so
// this file has no dependency on app code at all.

/** Numerical Recipes' minimal LCG. Uniform on [0,1). Deterministic from `seed`. */
export function lcg(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Zero-mean, unit-variance-ish noise from two uniforms. Deterministic. */
export function noiseSeries(n, seed = 1) {
  const rand = lcg(seed);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = rand() + rand() + rand() - 1.5;
  return out;
}

/**
 * A cosine sampled uniformly, landing exactly on DFT bin `bin` of an N-point transform.
 *
 * Exactly-on-bin matters: it is the only case where the integrated power has a closed
 * form with no leakage term, so it can be asserted to machine precision.
 */
export function onBinCosine(n, bin, amplitude = 1, phase = 0) {
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = amplitude * Math.cos((2 * Math.PI * bin * i) / n + phase);
  return x;
}

/**
 * An RR interval series generated from an explicit analytic model:
 *
 *     RR(t) = meanRR + amplitudeMs * sin(2*pi*freqHz*t + phase)
 *
 * Each interval's length is evaluated at the instant that interval BEGINS, and the beat
 * clock then advances by exactly that much. So the result is a genuine beat clock with
 * non-uniform sampling, not a uniformly sampled sine wave -- which is the whole point:
 * an analysis that resampled by beat index instead of elapsed time would still see a
 * clean oscillation here, just at the wrong frequency.
 *
 * The ground truth is the model, from theory. There is no simulator involved.
 *
 * @returns {{rr: number[], t: number[], flags: string[], truth: object}}
 *          rr in ms, t in seconds (beat i at the end of interval i, matching rr.beatTimes)
 */
export function analyticRR({
  meanRR = 1000,
  amplitudeMs = 0,
  freqHz = 0.1,
  durationSec = 300,
  phase = 0,
  noiseMs = 0,
  seed = 7
} = {}) {
  const rand = noiseMs > 0 ? lcg(seed) : null;
  const rr = [];
  const t = [];
  let now = 0;
  while (now < durationSec) {
    let interval = meanRR + amplitudeMs * Math.sin(2 * Math.PI * freqHz * now + phase);
    if (rand) interval += noiseMs * (rand() + rand() - 1);
    now += interval / 1000;
    rr.push(interval);
    t.push(now);
  }
  return {
    rr,
    t,
    flags: new Array(rr.length).fill('ok'),
    truth: { meanRR, amplitudeMs, freqHz, phase, meanHR: 60000 / meanRR }
  };
}

/** Relative difference, safe when either side is zero. */
export function relDiff(a, b) {
  const scale = Math.max(Math.abs(a), Math.abs(b));
  if (scale === 0) return 0;
  return Math.abs(a - b) / scale;
}

/** Trapezoidal integral of y over x. Used to check bandPower against a second method. */
export function trapz(x, y) {
  let s = 0;
  for (let i = 1; i < x.length; i++) s += 0.5 * (y[i] + y[i - 1]) * (x[i] - x[i - 1]);
  return s;
}
