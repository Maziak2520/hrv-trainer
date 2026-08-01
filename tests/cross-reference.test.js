// Cross-check against the independent Python reference in tests/reference/reference.py.
//
// This is the only test in the suite whose ground truth is another *implementation* rather
// than a closed form, and it is worth having because the two implementations share nothing:
// different language, different algorithm (naive O(n^2) definition sum against in-place
// radix-2 Cooley-Tukey), different control flow for the band integral, and the metrics
// transcribed separately from their textbook definitions. Two such implementations agreeing
// to twelve digits is evidence. One implementation agreeing with app/js/sim.js is not.
//
// The tolerances below are the contract, stated in the task and not to be widened:
//   RMSSD / SDNN     0.01 %
//   band powers      0.5 %
//   coherence ratio  1 %
// In practice the agreement is far tighter than that -- around 1e-12 relative for everything
// on the same input -- so if a run ever lands merely inside tolerance, something changed and
// it should be looked at rather than shrugged at.
//
// If the two disagree, exactly one of them is wrong (or a definition is ambiguous and must be
// pinned down). The Python is NEVER to be edited into agreement; the header of
// reference.py says so at length.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { fftInPlace, detrendLinear, periodogram, bandPower, findPeak } from '../app/js/dsp.js';
import { timeDomain } from '../app/js/hrv.js';
import { resampleRR, rrPsd, bandPowers } from '../app/js/spectral.js';
import { coherenceFromPsd, ratioToScore } from '../app/js/coherence.js';
import { classifyBeats, beatTimes, OK, MISSED } from '../app/js/rr.js';
import { COHERENCE } from '../app/js/config.js';
import { analyticRR, relDiff } from './helpers/signals.js';
import { REAL_RECORDS, loadRrCsv, hasFixture, fixturePath } from './helpers/fixtures.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REFERENCE = join(HERE, 'reference', 'reference.py');

const TOL = {
  timeDomain: 1e-4, // 0.01 %
  bandPower: 5e-3, // 0.5 %
  coherence: 1e-2, // 1 %
  dft: 1e-9 // absolute, on values of order N
};

// The JS uses the symmetric Hann convention (denominator N-1). The reference implements both
// and refuses to guess, so the convention is named here explicitly -- see reference.py's
// header on why a silent default would be the wrong thing.
const WINDOW = 'hann_symmetric';

// --------------------------------------------------------------------------------------
// Find a python3, or arrange to skip cleanly.
// --------------------------------------------------------------------------------------
function findPython() {
  for (const exe of ['python3', 'python']) {
    const probe = spawnSync(exe, ['-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8',
      timeout: 20000
    });
    if (probe.status === 0 && probe.stdout.trim() === '3') return exe;
  }
  return null;
}

const PYTHON = findPython();
const SKIP_REASON =
  'python3 is not available on this machine, so the independent reference could not be run. ' +
  'The analytic golden-vector tests still hold, but the cross-implementation check -- the only ' +
  'evidence that is not derived from this codebase -- did NOT run. Install python3 (no packages ' +
  'needed, the reference is standard library only) and re-run.';

function runReference(cases) {
  const res = spawnSync(PYTHON, [REFERENCE], {
    input: JSON.stringify({ cases }),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 300000
  });
  if (res.error) throw new Error(`could not run ${REFERENCE}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`${REFERENCE} exited ${res.status}\nstderr:\n${res.stderr}`);
  }
  const parsed = JSON.parse(res.stdout);
  for (const [id, r] of Object.entries(parsed.results)) {
    if (r && r.error) throw new Error(`reference case ${id} failed: ${r.error}`);
  }
  return parsed;
}

// --------------------------------------------------------------------------------------
// Build every case up front and shell out once. Keeps the suite fast and means one
// subprocess failure cannot be mistaken for a numerical disagreement.
// --------------------------------------------------------------------------------------
const arr = (x) => Array.from(x);

const fixtures = {};
const cases = [];

// -- 1. FFT against the naive DFT -------------------------------------------------------
const dftInputs = {};
{
  // A deterministic complex vector with no symmetry, so every bin is a real test.
  const n = 64;
  const re = [];
  const im = [];
  for (let i = 0; i < n; i++) {
    re.push(Math.sin(0.7 * i) + 0.3 * Math.cos(2.1 * i) + (i % 5) * 0.11);
    im.push(Math.cos(1.3 * i) - 0.4 * Math.sin(0.31 * i));
  }
  dftInputs.mixed = { re, im };
  cases.push({ id: 'dft-mixed', kind: 'dft', re, im });

  // A real-valued RR-like vector at a length the app actually uses.
  const n2 = 256;
  const real = [];
  for (let i = 0; i < n2; i++) real.push(1000 + 60 * Math.sin(2 * Math.PI * 0.1 * (i / 4)) + 5 * Math.sin(i));
  dftInputs.real = { re: real, im: new Array(n2).fill(0) };
  cases.push({ id: 'dft-real', kind: 'dft', re: real });
}

// -- 2. Time-domain metrics -------------------------------------------------------------
{
  const hand = [800, 850, 820, 900, 870];
  fixtures.tdHand = { rr: hand, flags: hand.map(() => OK) };
  cases.push({ id: 'td-hand', kind: 'time_domain', rr: hand, flags: fixtures.tdHand.flags });

  // A long analytic series with real, classifier-produced flags, so the flag-aware pair
  // selection is exercised on both sides rather than only the all-clean path.
  const s = analyticRR({ meanRR: 950, amplitudeMs: 70, freqHz: 0.1, durationSec: 300, noiseMs: 15, seed: 5 });
  const rr = s.rr.slice();
  rr[60] = s.rr[60] * 2;
  rr[140] = s.rr[140] * 0.45;
  rr[141] = 2400;
  const { flags } = classifyBeats(rr);
  assert.ok(flags.some((f) => f !== OK), 'the flagged case must actually contain flags');
  fixtures.tdFlagged = { rr, flags };
  cases.push({ id: 'td-flagged', kind: 'time_domain', rr, flags });
}

// -- 3. Spectrum of an already-resampled series -----------------------------------------
// Isolates the periodogram, band integral and coherence from the interpolation stage.
{
  for (const [id, hr] of [['psd-hr62', 62], ['psd-hr50', 50], ['psd-hr90', 90]]) {
    const meanRR = 60000 / hr;
    const s = analyticRR({
      meanRR,
      amplitudeMs: 0.07 * meanRR,
      freqHz: 0.1,
      durationSec: 300,
      noiseMs: 12,
      seed: 19
    });
    const rs = resampleRR(s.t, s.rr, s.flags);
    assert.equal(rs.ok, true);
    fixtures[id] = rs;
    cases.push({
      id,
      kind: 'coherence',
      x: arr(rs.x),
      fs: rs.fs,
      window: WINDOW,
      nfft: COHERENCE.nfft,
      detrend: true,
      spanSec: rs.spanSec
    });
  }

  // And once with a rectangular window, where there is no convention to agree on at all.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 80, freqHz: 0.0917, durationSec: 300, noiseMs: 10, seed: 23 });
  const rs = resampleRR(s.t, s.rr, s.flags);
  fixtures['psd-rect'] = rs;
  cases.push({
    id: 'psd-rect',
    kind: 'coherence',
    x: arr(rs.x),
    fs: rs.fs,
    window: 'rect',
    nfft: COHERENCE.nfft,
    detrend: true,
    spanSec: rs.spanSec
  });
}

// -- 4. The whole pipeline, including each side's own PCHIP -----------------------------
{
  // Mean RR 850 ms, so a single deletion leaves a ~1.7 s hole -- comfortably inside the gap
  // gate whatever it is set to. This case is about the two implementations agreeing on the
  // interpolation, not about the gate, so it must not sit on the gate's boundary.
  const s = analyticRR({ meanRR: 850, amplitudeMs: 60, freqHz: 0.1, durationSec: 300, noiseMs: 10, seed: 29 });
  const rr = s.rr.slice();
  const flags = s.flags.slice();
  // Two isolated deletions, so both implementations must interpolate across a hole.
  flags[100] = MISSED;
  flags[200] = MISSED;
  fixtures.pipeline = { t: s.t, rr, flags };
  cases.push({
    id: 'pipeline-gapped',
    kind: 'pipeline',
    t: s.t,
    rr,
    flags,
    fs: COHERENCE.resampleHz,
    window: WINDOW,
    nfft: COHERENCE.nfft,
    detrend: true
  });
}

// -- 5. The real records ----------------------------------------------------------------
const realAvailable = REAL_RECORDS.filter((r) => hasFixture(r.file));
for (const rec of realAvailable) {
  const rr = loadRrCsv(rec.file);
  fixtures[rec.file] = rr;
  cases.push({
    id: `real-${rec.file}`,
    kind: 'rr_csv',
    path: fixturePath(rec.file),
    window: WINDOW,
    nfft: COHERENCE.nfft,
    fs: COHERENCE.resampleHz,
    detrend: true
  });
}

// --------------------------------------------------------------------------------------
// Run it.
// --------------------------------------------------------------------------------------
let REF = null;
let REF_ERROR = null;
if (PYTHON) {
  try {
    REF = runReference(cases);
  } catch (err) {
    REF_ERROR = err;
  }
}

/** Guard every test body: skip cleanly with a loud message, or fail loudly on a real error. */
function need(t) {
  if (!PYTHON) {
    t.skip(SKIP_REASON);
    return null;
  }
  if (REF_ERROR) throw REF_ERROR; // a broken reference is a failure, not a skip
  return REF.results;
}

const relClose = (actual, expected, tol, msg) => {
  const d = relDiff(actual, expected);
  assert.ok(
    d <= tol,
    `${msg}: JS ${actual} vs Python ${expected} (relative ${d.toExponential(3)} > ${tol})`
  );
};

// ======================================================================================
// Tests
// ======================================================================================

test('the reference ran and says what it is', (t) => {
  const r = need(t);
  if (!r) return;
  assert.match(REF.meta.implementation, /independent python reference/);
  assert.match(REF.meta.dft, /naive/, 'the reference must be using the naive DFT, not an FFT');
  assert.equal(Object.keys(r).length, cases.length, 'every case must have come back');
});

test('the reference is reading the same analysis parameters the app is', (t) => {
  // reference.py parses config.js rather than duplicating its constants, which removes the
  // stale-copy failure mode but introduces a quieter one: a regex that matches the wrong
  // thing, or silently picks up a number out of a comment. Every value it claims to have read
  // is checked against config.js as the app itself sees it. A mismatch here is a bookkeeping
  // fault in the harness, NOT a disagreement about the maths, and the message says so.
  const r = need(t);
  if (!r) return;
  const res = spawnSync(PYTHON, ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(dirname(REFERENCE))})
import reference
print(json.dumps(reference.COHERENCE))
`], { encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, `python failed: ${res.stderr}`);
  const py = JSON.parse(res.stdout);

  const expect = {
    resample_hz: COHERENCE.resampleHz,
    window_sec: COHERENCE.windowSec,
    peak_band_main_lobe_bins: COHERENCE.peakBandMainLobeBins,
    score_ratio_at_ten: COHERENCE.scoreRatioAtTen,
    max_artifact_fraction: COHERENCE.maxArtifactFraction,
    max_gap_sec: COHERENCE.maxGapSec
  };
  for (const [key, want] of Object.entries(expect)) {
    assert.equal(
      py[key],
      want,
      `reference.py read ${key} = ${py[key]} but config.js says ${want}. The reference parses ` +
        'config.js; this is a parsing fault in the harness, not a numerical disagreement.'
    );
  }
  assert.deepEqual(py.peak_search_band, COHERENCE.peakSearchBand, 'peak search band');
  assert.deepEqual(py.total_band, COHERENCE.totalBand, 'total band');
});

test('the radix-2 FFT agrees with a naive O(n^2) DFT bin for bin', (t) => {
  const r = need(t);
  if (!r) return;
  for (const [id, key] of [['dft-mixed', 'mixed'], ['dft-real', 'real']]) {
    const input = dftInputs[key];
    const re = Float64Array.from(input.re);
    const im = Float64Array.from(input.im);
    fftInPlace(re, im);
    const want = r[id];
    assert.equal(want.re.length, re.length, `${id} length`);
    // Tolerance scaled to the magnitude of the transform, which is O(N * amplitude).
    let scale = 0;
    for (let k = 0; k < re.length; k++) scale = Math.max(scale, Math.hypot(want.re[k], want.im[k]));
    const tol = Math.max(1e-9, scale * 1e-12);
    for (let k = 0; k < re.length; k++) {
      assert.ok(
        Math.abs(re[k] - want.re[k]) <= tol && Math.abs(im[k] - want.im[k]) <= tol,
        `${id} bin ${k}: JS (${re[k]}, ${im[k]}) vs Python (${want.re[k]}, ${want.im[k]}), tol ${tol}`
      );
    }
  }
});

test('RMSSD, SDNN, pNN50 and mean HR agree to within 0.01 percent', (t) => {
  const r = need(t);
  if (!r) return;
  for (const [id, fx] of [['td-hand', fixtures.tdHand], ['td-flagged', fixtures.tdFlagged]]) {
    const js = timeDomain(fx.rr, fx.flags);
    const py = r[id];

    assert.equal(js.beats, py.beats, `${id} beat count`);
    assert.equal(js.usableBeats, py.usable_beats, `${id} usable beats`);
    assert.equal(js.successivePairs, py.successive_pairs, `${id} successive pairs`);

    relClose(js.rmssd, py.rmssd, TOL.timeDomain, `${id} RMSSD`);
    relClose(js.sdnn, py.sdnn, TOL.timeDomain, `${id} SDNN`);
    relClose(js.pnn50, py.pnn50, TOL.timeDomain, `${id} pNN50`);
    relClose(js.meanRR, py.mean_rr, TOL.timeDomain, `${id} mean RR`);
    relClose(js.meanHR, py.mean_hr, TOL.timeDomain, `${id} mean HR`);
    relClose(js.medianRR, py.median_rr, TOL.timeDomain, `${id} median RR`);
    relClose(js.sd1, py.sd1, TOL.timeDomain, `${id} SD1`);
    relClose(js.hrMax, py.hr_max, TOL.timeDomain, `${id} HR max`);
    relClose(js.hrMin, py.hr_min, TOL.timeDomain, `${id} HR min`);

    // The SDNN divisor convention: the JS must be the sample (n-1) form, which for these
    // lengths is distinguishable from the population form.
    assert.ok(
      relDiff(js.sdnn, py.sdnn_pop) > 10 * TOL.timeDomain,
      `${id}: JS SDNN is indistinguishable from the population-divisor form, so this test ` +
        'does not pin the convention down'
    );
    // The mean-HR convention likewise.
    assert.ok(
      relDiff(js.meanHR, py.mean_hr_of_beats) > 10 * TOL.timeDomain,
      `${id}: the two mean-HR conventions are too close here to tell apart`
    );
  }
});

test('the reference independently reproduces the hand-computed values', (t) => {
  // Belt and braces: the Python must agree with the arithmetic in tests/hrv.test.js too, so
  // a shared misreading of the definitions cannot hide behind JS-Python agreement.
  const r = need(t);
  if (!r) return;
  const py = r['td-hand'];
  assert.ok(Math.abs(py.rmssd - Math.sqrt(2675)) < 1e-9, `RMSSD ${py.rmssd} vs sqrt(2675)`);
  assert.ok(Math.abs(py.sdnn - Math.sqrt(1570)) < 1e-9, `SDNN ${py.sdnn} vs sqrt(1570)`);
  assert.ok(Math.abs(py.pnn50 - 25) < 1e-12);
  assert.ok(Math.abs(py.mean_hr - 60000 / 848) < 1e-9);
});

test('band powers agree to within 0.5 percent on a resampled series', (t) => {
  const r = need(t);
  if (!r) return;
  for (const id of ['psd-hr62', 'psd-hr50', 'psd-hr90', 'psd-rect']) {
    const rs = fixtures[id];
    const window = id === 'psd-rect' ? 'rect' : 'hann';
    const spec = periodogram(detrendLinear(rs.x), rs.fs, { window, nfft: COHERENCE.nfft });
    const py = r[id];

    assert.equal(spec.nfft, py.nfft, `${id} nfft`);
    assert.equal(spec.n, py.n, `${id} sample count`);
    relClose(spec.df, py.df, 1e-12, `${id} bin spacing`);
    relClose(spec.trueResolutionHz, py.true_resolution_hz, 1e-12, `${id} true resolution`);

    const js = bandPowers(spec.freq, spec.psd);
    relClose(js.vlf, py.bands.vlf, TOL.bandPower, `${id} VLF`);
    relClose(js.lf, py.bands.lf, TOL.bandPower, `${id} LF`);
    relClose(js.hf, py.bands.hf, TOL.bandPower, `${id} HF`);
    relClose(js.total, py.bands.total, TOL.bandPower, `${id} total`);
    relClose(js.lfHfRatio, py.bands.lf_hf_ratio, TOL.bandPower, `${id} LF/HF`);
    relClose(js.lfNu, py.bands.lf_nu, TOL.bandPower, `${id} LF n.u.`);

    // And the whole-band integral, which is where a window-normalisation difference would
    // show up as a constant factor rather than as a band-shape difference.
    relClose(
      bandPower(spec.freq, spec.psd, 0, spec.freq[spec.freq.length - 1]),
      py.full_band_power,
      TOL.bandPower,
      `${id} full band`
    );
  }
});

test('both implementations independently satisfy Parseval on the same data', (t) => {
  // Not a comparison of the two -- a check that each one is separately self-consistent. If
  // both were wrong in the same way, this would still catch it; agreement alone would not.
  const r = need(t);
  if (!r) return;
  for (const id of ['psd-hr62', 'psd-rect']) {
    const py = r[id];
    assert.ok(
      relDiff(py.riemann_sum, py.parseval_rhs) < 1e-12,
      `${id}: the Python's own spectrum violates Parseval (${py.riemann_sum} vs ${py.parseval_rhs})`
    );
    const rs = fixtures[id];
    const window = id === 'psd-rect' ? 'rect' : 'hann';
    const spec = periodogram(detrendLinear(rs.x), rs.fs, { window, nfft: COHERENCE.nfft });
    let riemann = 0;
    for (let k = 0; k < spec.psd.length; k++) riemann += spec.psd[k];
    riemann *= spec.df;
    relClose(riemann, py.parseval_rhs, 1e-11, `${id}: JS spectrum against the Python's Parseval RHS`);
  }
});

test('the spectral peak location agrees to a small fraction of a bin', (t) => {
  const r = need(t);
  if (!r) return;
  for (const id of ['psd-hr62', 'psd-hr50', 'psd-hr90', 'psd-rect']) {
    const rs = fixtures[id];
    const window = id === 'psd-rect' ? 'rect' : 'hann';
    const spec = periodogram(detrendLinear(rs.x), rs.fs, { window, nfft: COHERENCE.nfft });
    const js = findPeak(spec.freq, spec.psd, ...COHERENCE.peakSearchBand);
    const py = r[id].peak;
    assert.equal(js.index, py.index, `${id} peak bin`);
    assert.ok(
      Math.abs(js.freq - py.freq) < spec.df * 1e-6,
      `${id} refined peak: JS ${js.freq} vs Python ${py.freq}`
    );
  }
});

test('the coherence ratio and score agree to within 1 percent', (t) => {
  const r = need(t);
  if (!r) return;
  for (const id of ['psd-hr62', 'psd-hr50', 'psd-hr90', 'psd-rect']) {
    const rs = fixtures[id];
    const window = id === 'psd-rect' ? 'rect' : 'hann';
    const spec = periodogram(detrendLinear(rs.x), rs.fs, { window, nfft: COHERENCE.nfft });
    const js = coherenceFromPsd(spec.freq, spec.psd, { spanSec: rs.spanSec });
    const py = r[id].coherence;

    assert.equal(js.ok, py.ok, `${id} ok`);
    relClose(js.integrationHalfWidthHz, py.integration_half_width_hz, 1e-12, `${id} half width`);
    relClose(js.peakPower, py.peak_power, TOL.coherence, `${id} peak power`);
    relClose(js.totalPower, py.total_power, TOL.coherence, `${id} total power`);
    relClose(js.ratio, py.ratio, TOL.coherence, `${id} coherence ratio`);
    relClose(js.score, py.score, TOL.coherence, `${id} coherence score`);
    relClose(js.peakFreqHz, py.peak_freq_hz, 1e-9, `${id} peak frequency`);
  }
});

test('ratioToScore agrees with the reference across the whole displayed range', (t) => {
  // The score is what the user sees, and it is a pure function of the ratio, so it can be
  // compared point by point rather than only at whatever ratio a test signal happens to give.
  const r = need(t);
  if (!r) return;
  const ratios = [0, 0.01, 0.1, 0.5, 1, 2, 5, 10, 15, 20, 100, 1000];
  const res = spawnSync(PYTHON, ['-c', `
import json, sys
sys.path.insert(0, ${JSON.stringify(dirname(REFERENCE))})
import reference
print(json.dumps([reference.ratio_to_score(x) for x in ${JSON.stringify(ratios)}]))
`], { encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, `python failed: ${res.stderr}`);
  const want = JSON.parse(res.stdout);
  for (let i = 0; i < ratios.length; i++) {
    relClose(ratioToScore(ratios[i]), want[i], 1e-12, `score at ratio ${ratios[i]}`);
  }
  // And the documented anchors: ratio 15 is 10, and the scale is clamped.
  assert.equal(ratioToScore(COHERENCE.scoreRatioAtTen), 10);
  assert.equal(ratioToScore(1e9), 10);
  assert.equal(ratioToScore(0), 0);
  assert.equal(ratioToScore(-1), 0);
});

test('the full pipeline agrees end to end, each side doing its own interpolation', (t) => {
  // The only test where the two implementations each run their own PCHIP over the same
  // gapped beat record, so a difference in the interpolation would show up here and nowhere
  // else. Fritsch-Carlson slopes are a published definition, so they must agree.
  const r = need(t);
  if (!r) return;
  const fx = fixtures.pipeline;
  const py = r['pipeline-gapped'];
  assert.equal(py.resample_ok, true);

  const rs = resampleRR(fx.t, fx.rr, fx.flags);
  assert.equal(rs.kept, py.kept, 'kept beats');
  assert.equal(rs.total, py.total, 'total beats');
  relClose(rs.spanSec, py.span_sec, 1e-12, 'span');
  relClose(rs.maxGapSec, py.max_gap_sec, 1e-12, 'longest gap');
  assert.equal(rs.x.length, py.n, 'resampled sample count');

  const spec = rrPsd(fx.t, fx.rr, fx.flags);
  assert.equal(spec.ok, true, `rrPsd gated: ${spec.reason}`);
  relClose(spec.meanRRms, py.mean_rr_resampled, 1e-9, 'mean of the interpolated series');

  const js = bandPowers(spec.freq, spec.psd);
  relClose(js.vlf, py.bands.vlf, TOL.bandPower, 'pipeline VLF');
  relClose(js.lf, py.bands.lf, TOL.bandPower, 'pipeline LF');
  relClose(js.hf, py.bands.hf, TOL.bandPower, 'pipeline HF');
  relClose(js.total, py.bands.total, TOL.bandPower, 'pipeline total');

  const coh = coherenceFromPsd(spec.freq, spec.psd, { spanSec: spec.spanSec });
  relClose(coh.ratio, py.coherence.ratio, TOL.coherence, 'pipeline coherence ratio');
  relClose(coh.score, py.coherence.score, TOL.coherence, 'pipeline coherence score');
  relClose(coh.peakFreqHz, py.coherence.peak_freq_hz, 1e-9, 'pipeline peak frequency');
});

test('the two implementations agree on real recorded beats, not only on constructed ones', (t) => {
  const r = need(t);
  if (!r) return;
  if (!realAvailable.length) {
    t.skip('no real RR fixture present -- see tests/fixtures/README.md');
    return;
  }
  for (const rec of realAvailable) {
    const py = r[`real-${rec.file}`];
    const rr = fixtures[rec.file];
    assert.equal(py.beats, rr.length, `${rec.file}: both sides must read the same file`);

    const jsTd = timeDomain(rr, rr.map(() => OK));
    relClose(jsTd.rmssd, py.time_domain.rmssd, TOL.timeDomain, `${rec.file} RMSSD`);
    relClose(jsTd.sdnn, py.time_domain.sdnn, TOL.timeDomain, `${rec.file} SDNN`);
    relClose(jsTd.pnn50, py.time_domain.pnn50, TOL.timeDomain, `${rec.file} pNN50`);
    relClose(jsTd.meanHR, py.time_domain.mean_hr, TOL.timeDomain, `${rec.file} mean HR`);

    const t0 = beatTimes(rr);
    const spec = rrPsd(t0, rr, rr.map(() => OK));
    const js = bandPowers(spec.freq, spec.psd);
    relClose(js.vlf, py.bands.vlf, TOL.bandPower, `${rec.file} VLF`);
    relClose(js.lf, py.bands.lf, TOL.bandPower, `${rec.file} LF`);
    relClose(js.hf, py.bands.hf, TOL.bandPower, `${rec.file} HF`);

    const coh = coherenceFromPsd(spec.freq, spec.psd, { spanSec: spec.spanSec });
    relClose(coh.ratio, py.coherence.ratio, TOL.coherence, `${rec.file} coherence ratio`);
  }
});

test('the reference refuses to guess a window convention, and the choice matters', (t) => {
  // Proof that the "hann_symmetric" spelling above is load-bearing rather than decorative.
  // An unnamed Hann is an error in the reference, not a silent default -- because the two
  // conventions give measurably different band powers, and a silent default would let a real
  // definitional difference hide inside the 0.5% tolerance.
  const r = need(t);
  if (!r) return;
  const rs = fixtures['psd-hr62'];
  const x = arr(rs.x);

  assert.throws(
    () => runReference([{ id: 'bare', kind: 'psd', x, fs: rs.fs, window: 'hann', detrend: true }]),
    /must be named, not guessed/,
    'the reference accepted an unnamed Hann convention'
  );

  // The two conventions are genuinely different, so naming one is a real decision.
  const both = runReference([
    { id: 'sym', kind: 'psd', x, fs: rs.fs, window: 'hann_symmetric', nfft: COHERENCE.nfft, detrend: true },
    { id: 'per', kind: 'psd', x, fs: rs.fs, window: 'hann_periodic', nfft: COHERENCE.nfft, detrend: true }
  ]).results;
  assert.ok(
    relDiff(both.sym.bands.hf, both.per.bands.hf) > 0,
    'the two Hann conventions produced identical HF power, so this test proves nothing'
  );

  // And the JS matches the symmetric one, which is what app/js/dsp.js implements
  // (denominator N-1, first and last sample exactly zero).
  const spec = periodogram(detrendLinear(rs.x), rs.fs, { window: 'hann', nfft: COHERENCE.nfft });
  const js = bandPowers(spec.freq, spec.psd);
  relClose(js.hf, both.sym.bands.hf, TOL.bandPower, 'JS Hann is the symmetric convention');
});
