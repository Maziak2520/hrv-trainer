// The frequency-axis proof, plus the quality gates.
//
// This is the highest-value file in the suite. Everything the app reports in the frequency
// domain -- the coherence score, the resonance ranking, the respiratory-rate covariate --
// rests on the claim that a rhythm at f Hz shows up at f Hz. That claim fails silently if
// the beat series is resampled on the wrong axis, and it fails by a factor equal to the mean
// interval, so at 50 bpm a 0.1 Hz rhythm would be reported as 0.12 Hz and at 90 bpm as
// 0.067 Hz. A single-heart-rate test cannot see it; sweeping heart rate can.
//
// Every input here is built analytically by tests/helpers/signals.js from
//     RR(t) = meanRR + A*sin(2*pi*f*t)
// with f known from theory. app/js/sim.js is not imported and must not be.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resampleRR, rrPsd, bandPowers, powerAtFrequency, estimateRespiratoryRate, BANDS
} from '../app/js/spectral.js';
import { findPeak, bandPower } from '../app/js/dsp.js';
import { OK, MISSED, RANGE } from '../app/js/rr.js';
import { COHERENCE } from '../app/js/config.js';
import { analyticRR, relDiff } from './helpers/signals.js';

const closeTo = (actual, expected, tol, msg) =>
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ?? ''} expected ${expected}, got ${actual} (|diff| ${Math.abs(actual - expected)} > ${tol})`
  );

// ======================================================================================
// Resampling: the time axis
// ======================================================================================

test('resampleRR grids in elapsed seconds, starting at the first clean beat', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 120 });
  const rs = resampleRR(s.t, s.rr, s.flags);
  assert.equal(rs.ok, true);
  assert.equal(rs.fs, COHERENCE.resampleHz);
  closeTo(rs.t0, s.t[0], 1e-12, 'grid origin is the first clean beat time');
  closeTo(rs.spanSec, s.t[s.t.length - 1] - s.t[0], 1e-12, 'span in seconds');
  // The grid must be uniform in TIME at exactly fs, not one sample per beat.
  assert.equal(rs.x.length, Math.floor(rs.spanSec * rs.fs) + 1);
  for (let i = 1; i < rs.grid.length; i++) {
    closeTo(rs.grid[i] - rs.grid[i - 1], 1 / rs.fs, 1e-12, `grid step at ${i}`);
  }
  // And the sample count must track duration, not beat count -- these differ here by 4x.
  assert.notEqual(rs.x.length, s.rr.length);
});

test('resampleRR sample count depends on duration and not on heart rate', () => {
  // Same 120 s of wall clock at three heart rates: same number of grid samples, wildly
  // different beat counts. If the grid were per-beat the first number would move with HR.
  const counts = [50, 62, 90].map((hr) => {
    const meanRR = 60000 / hr;
    const s = analyticRR({ meanRR, amplitudeMs: 0.05 * meanRR, freqHz: 0.1, durationSec: 120 });
    const rs = resampleRR(s.t, s.rr, s.flags);
    return { grid: rs.x.length, beats: s.rr.length };
  });
  for (const c of counts) {
    closeTo(c.grid, counts[0].grid, 6, 'grid length must be set by elapsed time');
  }
  assert.ok(counts[2].beats > counts[0].beats * 1.5, 'beat counts really do differ');
});

test('resampleRR reproduces the RR value at each retained beat time', () => {
  // The interpolant passes through its knots, so sampling the grid next to a beat must
  // return that beat's interval.
  const s = analyticRR({ meanRR: 900, amplitudeMs: 60, freqHz: 0.12, durationSec: 60 });
  const rs = resampleRR(s.t, s.rr, s.flags);
  for (let i = 5; i < s.t.length - 5; i += 7) {
    const k = Math.round((s.t[i] - rs.t0) * rs.fs);
    const at = rs.grid[k];
    // Interpolated within a quarter-second of a knot: must be within the local slope.
    const tolerance = 12 + 400 * Math.abs(at - s.t[i]);
    closeTo(rs.x[k], s.rr[i], tolerance, `near beat ${i}`);
  }
});

test('resampleRR excludes flagged beats and reports what it had to invent', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 40, freqHz: 0.1, durationSec: 200 });
  const flags = s.flags.slice();
  flags[80] = MISSED;
  flags[81] = MISSED;
  const rs = resampleRR(s.t, s.rr, flags);
  assert.equal(rs.ok, true);
  assert.equal(rs.total, s.rr.length);
  assert.equal(rs.kept, s.rr.length - 2);
  assert.equal(rs.repairedForSpectral, true, 'interpolating across deletions IS repair');
  closeTo(rs.artifactFraction, 2 / s.rr.length, 1e-12, 'artifact fraction');
  // Two consecutive deletions leave a hole of about three mean intervals.
  assert.ok(rs.maxGapSec > 2.5 && rs.maxGapSec < 3.5, `maxGapSec ${rs.maxGapSec}`);
  assert.ok(Number.isFinite(rs.gapAt), 'the gap must be locatable, not just counted');
});

test('resampleRR refuses rather than guessing when there is too little left', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 20, freqHz: 0.1, durationSec: 200 });
  const allBad = s.flags.map(() => RANGE);
  const r1 = resampleRR(s.t, s.rr, allBad);
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /too few clean beats/);

  const short = analyticRR({ meanRR: 1000, amplitudeMs: 0, freqHz: 0.1, durationSec: 3 });
  const r2 = resampleRR(short.t, short.rr, short.flags);
  assert.equal(r2.ok, false, 'a 3 s record cannot support a spectrum');
});

// ======================================================================================
// THE frequency-axis proof
// ======================================================================================

test('rrPsd puts the peak at the frequency that was actually built into the beats', () => {
  for (const f of [0.0917, 0.1, 0.125, 0.2]) {
    const s = analyticRR({ meanRR: 1000, amplitudeMs: 70, freqHz: f, durationSec: 300 });
    const spec = rrPsd(s.t, s.rr, s.flags);
    assert.equal(spec.ok, true, `ok at f=${f}`);
    const peak = findPeak(spec.freq, spec.psd, 0.03, 0.45);
    closeTo(peak.freq, f, spec.trueResolutionHz, `peak location for f=${f}`);
  }
});

test('the recovered peak frequency does NOT move with mean heart rate', () => {
  // The test that catches resampling by beat index. The modulation is fixed at 0.1 Hz; only
  // the mean heart rate changes. A per-beat grid would scale the apparent frequency by the
  // mean interval, giving 0.120 Hz at 50 bpm and 0.067 Hz at 90 bpm -- a 55% spread.
  const f = 0.1;
  const found = [];
  for (const hr of [50, 62, 90]) {
    const meanRR = 60000 / hr;
    const s = analyticRR({
      meanRR,
      amplitudeMs: 0.08 * meanRR, // same relative depth at every rate
      freqHz: f,
      durationSec: 300
    });
    const spec = rrPsd(s.t, s.rr, s.flags);
    assert.equal(spec.ok, true, `spectrum ok at ${hr} bpm`);
    const peak = findPeak(spec.freq, spec.psd, COHERENCE.peakSearchBand[0], COHERENCE.peakSearchBand[1]);
    found.push({ hr, freq: peak.freq, res: spec.trueResolutionHz });
  }

  for (const r of found) {
    closeTo(r.freq, f, r.res, `peak at ${r.hr} bpm must sit at ${f} Hz`);
  }
  const spread = Math.max(...found.map((r) => r.freq)) - Math.min(...found.map((r) => r.freq));
  assert.ok(
    spread < 0.002,
    `peak moved ${spread.toFixed(5)} Hz across 50-90 bpm; a beat-index grid would move it ~0.05 Hz`
  );

  // State the counterfactual explicitly, so the test documents what it defends against and
  // proves it has the power to. A beat-index grid would report f * (60/hr) instead of f. Near
  // 60 bpm the two hypotheses coincide and nothing can distinguish them -- that is exactly
  // why the sweep must include rates well away from 60.
  let discriminating = 0;
  for (const r of found) {
    const ifIndexed = f * (60 / r.hr);
    if (Math.abs(ifIndexed - f) <= 4 * r.res) continue; // this rate cannot tell them apart
    discriminating++;
    assert.ok(
      Math.abs(r.freq - ifIndexed) > 4 * r.res,
      `at ${r.hr} bpm the answer ${r.freq} is indistinguishable from the beat-index answer ${ifIndexed}`
    );
  }
  assert.ok(discriminating >= 2, 'the heart-rate sweep must contain rates that separate the two hypotheses');
});

test('rrPsd is in ms^2/Hz and its band power tracks the modulation amplitude squared', () => {
  // Doubling A must quadruple the power in the band containing the peak. This is a
  // dimensional check on the whole resample-detrend-periodogram chain.
  const powers = [45, 90].map((A) => {
    const s = analyticRR({ meanRR: 1000, amplitudeMs: A, freqHz: 0.1, durationSec: 300 });
    const spec = rrPsd(s.t, s.rr, s.flags);
    return bandPower(spec.freq, spec.psd, 0.08, 0.12);
  });
  assert.ok(relDiff(powers[1] / powers[0], 4) < 0.02, `power ratio ${powers[1] / powers[0]}, want 4`);

  // And the absolute scale: a sinusoid of amplitude A has variance A^2/2, all of which sits
  // under the peak once the mean is detrended away.
  const A = 90;
  const s = analyticRR({ meanRR: 1000, amplitudeMs: A, freqHz: 0.1, durationSec: 300 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const total = bandPower(spec.freq, spec.psd, 0.0033, 0.4);
  assert.ok(
    relDiff(total, (A * A) / 2) < 0.05,
    `integrated power ${total.toFixed(0)} ms^2 vs analytic A^2/2 = ${(A * A) / 2}`
  );
});

test('bandPowers partition correctly and normalised units sum to 100', () => {
  const s = analyticRR({ meanRR: 950, amplitudeMs: 60, freqHz: 0.1, durationSec: 300, noiseMs: 20, seed: 3 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const bp = bandPowers(spec.freq, spec.psd);
  assert.ok(bp.vlf >= 0 && bp.lf > 0 && bp.hf > 0);
  closeTo(bp.total, bp.vlf + bp.lf + bp.hf, 1e-9, 'total is the sum of the three bands');
  closeTo(bp.lfNu + bp.hfNu, 100, 1e-9, 'normalised units');
  closeTo(bp.lfHfRatio, bp.lf / bp.hf, 1e-12, 'LF/HF');
  // The bands must abut exactly, with no gap and no overlap.
  assert.equal(BANDS.vlf[1], BANDS.lf[0]);
  assert.equal(BANDS.lf[1], BANDS.hf[0]);
});

test('powerAtFrequency scores the rate the user was asked for, not the rate they hit', () => {
  // A user paced at 0.1 Hz who actually breathed at 0.13 Hz must score lower at 0.1 than a
  // user who followed the pace. Otherwise drifting off the pace is silently rewarded.
  const onPace = analyticRR({ meanRR: 1000, amplitudeMs: 80, freqHz: 0.1, durationSec: 300 });
  const drifted = analyticRR({ meanRR: 1000, amplitudeMs: 80, freqHz: 0.13, durationSec: 300 });
  const a = rrPsd(onPace.t, onPace.rr, onPace.flags);
  const b = rrPsd(drifted.t, drifted.rr, drifted.flags);
  const scoreA = powerAtFrequency(a.freq, a.psd, 0.1, 0.015);
  const scoreB = powerAtFrequency(b.freq, b.psd, 0.1, 0.015);
  assert.ok(scoreA > 20 * scoreB, `on-pace ${scoreA.toFixed(0)} vs drifted ${scoreB.toFixed(0)}`);
});

// ======================================================================================
// Respiratory rate estimate
// ======================================================================================

test('estimateRespiratoryRate recovers a known HF respiratory frequency', () => {
  for (const [rateBpm, hr] of [[12, 70], [15, 70], [18, 65], [21, 80]]) {
    const f = rateBpm / 60;
    const meanRR = 60000 / hr;
    const s = analyticRR({ meanRR, amplitudeMs: 0.05 * meanRR, freqHz: f, durationSec: 300 });
    const spec = rrPsd(s.t, s.rr, s.flags);
    const est = estimateRespiratoryRate(spec.freq, spec.psd);
    assert.equal(est.ok, true, `ok at ${rateBpm}/min`);
    closeTo(est.rateBpm, rateBpm, 0.5, `recovered rate at ${rateBpm}/min`);
    assert.equal(est.belowRestingRange, false, `${rateBpm}/min is inside the resting range`);
    assert.equal(est.note, null);
    assert.ok(est.confidence > 0.5, `confidence ${est.confidence}`);
  }
});

test('estimateRespiratoryRate flags belowRestingRange for 0.1 Hz modulation', () => {
  // REGRESSION. This returned 12.0 breaths/min at confidence 0.998 with belowRestingRange
  // false, because the old 0.12 Hz lower band edge hid the fundamental and left only its own
  // second harmonic inside the search band. Reporting exactly double the rate, confidently
  // and unflagged, is the single worst outcome for this covariate: the whole point of it is
  // to notice that the subject has learned to breathe more slowly (plan section 6).
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 90, freqHz: 0.1, durationSec: 300 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd);

  closeTo(est.freqHz, 0.1, 0.005, 'must find the fundamental, not its harmonic');
  closeTo(est.rateBpm, 6, 0.3, 'six breaths per minute');
  assert.equal(est.belowRestingRange, true);
  assert.match(est.note, /slower than 9 breaths\/min/);
  assert.ok(
    Math.abs(est.rateBpm - 12) > 2,
    `reported ${est.rateBpm}/min, which is the doubled harmonic answer`
  );
});

test('estimateRespiratoryRate flags belowRestingRange across the whole paced range', () => {
  for (const rateBpm of [4, 4.5, 5, 5.5, 6, 6.5]) {
    const s = analyticRR({ meanRR: 1000, amplitudeMs: 90, freqHz: rateBpm / 60, durationSec: 300 });
    const spec = rrPsd(s.t, s.rr, s.flags);
    const est = estimateRespiratoryRate(spec.freq, spec.psd);
    assert.equal(est.belowRestingRange, true, `${rateBpm}/min must be flagged`);
    closeTo(est.rateBpm, rateBpm, 0.4, `recovered paced rate ${rateBpm}/min`);
  }
});

test('estimateRespiratoryRate rejects a harmonic even if the band edge clips the fundamental', () => {
  // Defence in depth: pass the old, too-narrow band explicitly. Sub-harmonic rejection must
  // stop the factor-of-two answer coming back if this band is ever narrowed again.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 90, freqHz: 0.1, durationSec: 300 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd, { band: [0.12, 0.45] });
  closeTo(est.freqHz, 0.1, 0.006, 'sub-harmonic rejection must win');
  assert.ok(est.harmonicRejected, 'the rejection must be reported, not silent');
  closeTo(est.harmonicRejected.rateBpm, 12, 0.4, 'and it must say what it rejected');
  assert.equal(est.belowRestingRange, true);
});

test('estimateRespiratoryRate does not invent a harmonic for a genuine resting rhythm', () => {
  // A Mayer wave near 0.1 Hz alongside 15/min breathing is NOT a 2:1 harmonic pair
  // (0.25/0.10 = 2.5), so the rejection must not fire and 15/min must survive.
  const s = analyticRR({ meanRR: 860, amplitudeMs: 45, freqHz: 0.25, durationSec: 300 });
  const rr = s.rr.map((v, i) => v + 30 * Math.sin(2 * Math.PI * 0.1 * s.t[i]));
  const spec = rrPsd(s.t, rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd);
  assert.equal(est.harmonicRejected, null, 'a Mayer wave is not a harmonic');
  closeTo(est.rateBpm, 15, 0.6, 'respiratory rate survives an LF companion');
  assert.equal(est.belowRestingRange, false);
});

test('estimateRespiratoryRate always offers an HF candidate alongside the flag', () => {
  // On a slow-breathing record the whole-band answer is below the resting range, and the
  // caller still needs something to log as the covariate. The HF candidate is that something,
  // and it must always be a rate inside the HF band so it cannot be confused with the primary.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 90, freqHz: 0.1, durationSec: 300, noiseMs: 15, seed: 41 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd);
  assert.equal(est.belowRestingRange, true);
  assert.ok(est.hfCandidate, 'an HF candidate must be offered even when the primary is below range');
  assert.ok(
    est.hfCandidate.freqHz >= 0.15 && est.hfCandidate.freqHz <= 0.45,
    `HF candidate ${est.hfCandidate.freqHz} must lie in the HF band`
  );
  assert.ok(est.hfCandidate.rateBpm >= 9 && est.hfCandidate.rateBpm <= 27);
  assert.ok(est.hfCandidate.confidence >= 0 && est.hfCandidate.confidence <= 1.0000001);
});

test('when breathing IS in the HF band the candidate and the primary answer agree', () => {
  const s = analyticRR({ meanRR: 860, amplitudeMs: 45, freqHz: 0.25, durationSec: 300 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd);
  assert.equal(est.belowRestingRange, false);
  closeTo(est.hfCandidate.freqHz, est.freqHz, 1e-12, 'the two must be the same peak');
  closeTo(est.hfCandidate.rateBpm, 15, 0.5);
});

test('estimateRespiratoryRate withholds a number when nothing dominates', () => {
  // Broadband noise with no rhythm: no single respiratory peak, so no estimate.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 0, freqHz: 0.1, durationSec: 300, noiseMs: 60, seed: 17 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  const est = estimateRespiratoryRate(spec.freq, spec.psd);
  assert.equal(est.ok, false);
  assert.match(est.reason, /no single dominant respiratory rhythm/);
});

// ======================================================================================
// Quality gating
// ======================================================================================

test('a sustained hole gates the window even though the artifact percentage is low', () => {
  // The case that only a gap-length test can catch, and the one config.js describes as "what a
  // clip coming loose looks like". A run of consecutive beats deleted out of three hundred is
  // barely over 1% -- comfortably under the 5% artifact gate -- but the spline then has several
  // seconds of nothing to bridge, and it will invent low-frequency power there.
  //
  // The run length is derived from the configured gate rather than hard-coded, so that tuning
  // maxGapSec cannot quietly turn this test into a no-op.
  const meanRR = 1000;
  const s = analyticRR({ meanRR, amplitudeMs: 60, freqHz: 0.1, durationSec: 300 });
  const flags = s.flags.slice();
  const runLength = Math.ceil((COHERENCE.maxGapSec * 1000) / meanRR) + 1;
  for (let i = 150; i < 150 + runLength; i++) flags[i] = MISSED;

  const spec = rrPsd(s.t, s.rr, flags);
  assert.ok(spec.artifactFraction < COHERENCE.maxArtifactFraction,
    `artifact fraction ${spec.artifactFraction} must be under the artifact gate for this test to mean anything`);
  assert.ok(spec.maxGapSec > COHERENCE.maxGapSec, `gap was only ${spec.maxGapSec} s`);
  assert.equal(spec.ok, false, 'a sustained hole must gate the window');
  assert.match(spec.reason, /gap/, `reason must cite the gap, got: ${spec.reason}`);
  assert.ok(!/artifacts/.test(spec.reason), 'and must cite the gap specifically, not the percentage');
  assert.equal(spec.repairedForSpectral, true);
  // The spectrum is still returned so it can be inspected -- it is the `ok` flag, not the
  // absence of data, that stops it being displayed.
  assert.ok(spec.freq && spec.psd, 'spectrum still available for inspection');
});

test('scattered artifacts above 5 percent gate the window on percentage alone', () => {
  // Single isolated deletions at 900 ms mean RR leave 1.8 s holes, under the 2.0 s gap gate,
  // so this isolates the percentage test from the gap test.
  const s = analyticRR({ meanRR: 900, amplitudeMs: 30, freqHz: 0.1, durationSec: 300 });
  const flags = s.flags.slice();
  let flagged = 0;
  for (let i = 5; i < flags.length - 5; i += 12) {
    flags[i] = MISSED;
    flagged++;
  }
  const fraction = flagged / flags.length;
  assert.ok(fraction > 0.05, `need over 5% for this test, got ${fraction}`);

  const spec = rrPsd(s.t, s.rr, flags);
  assert.ok(spec.maxGapSec <= COHERENCE.maxGapSec,
    `gaps must stay under the gap gate to isolate the percentage test, got ${spec.maxGapSec}`);
  assert.equal(spec.ok, false);
  assert.match(spec.reason, /artifacts/);
});

test('a clean window passes both gates and warns on neither', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 70, freqHz: 0.1, durationSec: 300 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  assert.equal(spec.ok, true);
  assert.equal(spec.reason, null);
  assert.equal(spec.warn, false);
  assert.equal(spec.repairedForSpectral, false, 'nothing was deleted, so nothing was repaired');
  assert.equal(spec.artifactFraction, 0);
});

test('rrPsd warns before it gates', () => {
  // Between warnArtifactFraction (3%) and maxArtifactFraction (5%) the number is shown with
  // a warning rather than withheld.
  const s = analyticRR({ meanRR: 900, amplitudeMs: 30, freqHz: 0.1, durationSec: 300 });
  const flags = s.flags.slice();
  const target = Math.round(0.04 * flags.length);
  for (let k = 0; k < target; k++) flags[5 + k * 20] = MISSED;
  const spec = rrPsd(s.t, s.rr, flags);
  assert.ok(spec.artifactFraction > COHERENCE.warnArtifactFraction);
  assert.ok(spec.artifactFraction < COHERENCE.maxArtifactFraction);
  assert.equal(spec.warn, true, 'must warn');
  assert.equal(spec.ok, true, 'but must not withhold');
});

test('rrPsd propagates a resampling refusal rather than returning a spectrum', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 20, freqHz: 0.1, durationSec: 200 });
  const spec = rrPsd(s.t, s.rr, s.flags.map(() => RANGE));
  assert.equal(spec.ok, false);
  assert.match(spec.reason, /too few clean beats/);
  assert.equal(spec.freq, undefined, 'no spectrum must be offered when there was no data');
});

test('the reported resolution is the honest one, not the padded bin spacing', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 70, freqHz: 0.1, durationSec: 64 });
  const spec = rrPsd(s.t, s.rr, s.flags);
  // A 64 s window can genuinely resolve about 1/64 Hz however finely it is interpolated.
  closeTo(spec.trueResolutionHz, 1 / spec.spanSec, 2e-3, 'true resolution ~ 1/T');
  assert.ok(spec.df < spec.trueResolutionHz / 4, 'padding is finer than the real resolution');
  assert.ok(spec.trueResolutionHz > 0.01, 'and a 64 s window really is that coarse');
});

test('all beats OK is equivalent to passing no flags at all', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 120 });
  const a = resampleRR(s.t, s.rr, s.flags);
  const b = resampleRR(s.t, s.rr, s.flags.map(() => OK));
  assert.deepEqual(Array.from(a.x), Array.from(b.x));
});
