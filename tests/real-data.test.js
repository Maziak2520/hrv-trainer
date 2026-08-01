// End-to-end sanity on REAL recorded beats.
//
// Everything else in the suite feeds the pipeline inputs this repository constructed: analytic
// sinusoids, hand-built byte arrays, injected defects of known shape. All of those can be
// right while the code still falls over on the texture of a real record -- non-stationary
// trends, occasional big steps, whatever the recording equipment did.
//
// So this file runs the whole chain on five-minute excerpts of two PhysioNet Holter records.
// Provenance, licence and the two caveats that limit what may be asserted are in
// tests/fixtures/README.md. In short: the publishers removed artifacts by splicing, so these
// records must NOT be used to test artifact detection; and they are ECG-derived, so nothing
// here is a reference value for the app's own finger-PPG sensor.
//
// The assertions are therefore physiological plausibility and internal consistency, with
// generous bounds -- deliberately not golden values recorded from a previous run, which would
// only prove the code still does whatever it did last time.

import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyBeats, beatTimes, OK } from '../app/js/rr.js';
import { timeDomain } from '../app/js/hrv.js';
import { rrPsd, bandPowers, estimateRespiratoryRate } from '../app/js/spectral.js';
import { coherenceFromPsd } from '../app/js/coherence.js';
import { REAL_RECORDS, loadRrCsv, hasFixture } from './helpers/fixtures.js';

const available = REAL_RECORDS.filter((r) => hasFixture(r.file));

test('a real RR record is present at all', (t) => {
  if (!available.length) {
    t.skip(
      'No real RR fixture is present, so the pipeline has never been run on anything but ' +
        'input this repository generated itself. See tests/fixtures/README.md for what to add.'
    );
    return;
  }
  assert.ok(available.length >= 1);
  // Two subjects at deliberately different heart rates, for the same reason the frequency-axis
  // test sweeps heart rate.
  assert.ok(available.length >= 2, 'a second subject at a different heart rate is worth having');
});

for (const rec of available) {
  test(`real record: ${rec.label}`, () => {
    const rr = loadRrCsv(rec.file);
    assert.ok(rr.length > 150, `only ${rr.length} beats`);
    for (const v of rr) {
      assert.ok(Number.isFinite(v) && v > 200 && v < 3000, `implausible raw interval ${v}`);
    }

    const t = beatTimes(rr);
    const spanSec = t[t.length - 1];
    assert.ok(spanSec > 240 && spanSec < 360, `span ${spanSec.toFixed(1)} s should be about 5 minutes`);

    // ---- artifact classification -------------------------------------------------------
    // These excerpts were chosen as the cleanest windows in each record, so a healthy
    // classifier should find almost nothing. A high number here would mean the classifier is
    // reading ordinary physiology as damage -- the same failure the RSA test guards against,
    // but on a real trace rather than a constructed one.
    const { flags, artifactFraction, counts } = classifyBeats(rr);
    assert.ok(
      artifactFraction < 0.02,
      `flagged ${(artifactFraction * 100).toFixed(1)}% of a clean real record: ${JSON.stringify(counts)}`
    );

    // ---- time domain -------------------------------------------------------------------
    const td = timeDomain(rr, flags);
    const [hrLo, hrHi] = rec.expectMeanHrRange;
    assert.ok(td.meanHR > hrLo && td.meanHR < hrHi, `mean HR ${td.meanHR.toFixed(1)} outside [${hrLo}, ${hrHi}]`);
    assert.ok(td.rmssd > 3 && td.rmssd < 200, `RMSSD ${td.rmssd.toFixed(1)} ms is not physiological`);
    assert.ok(td.sdnn > 5 && td.sdnn < 250, `SDNN ${td.sdnn.toFixed(1)} ms is not physiological`);
    assert.ok(td.pnn50 >= 0 && td.pnn50 <= 100, `pNN50 ${td.pnn50}`);
    assert.ok(td.hrMax > td.meanHR && td.hrMin < td.meanHR, 'the mean must lie between the extremes');
    assert.ok(td.hrMaxMinusHrMin > 1, 'a real record is not metronomic');

    // Internal consistency that has to hold for any input at all.
    assert.ok(Math.abs(td.meanHR - 60000 / td.meanRR) < 1e-9);
    assert.ok(Math.abs(td.sd1 - td.rmssd / Math.SQRT2) < 1e-9);
    assert.ok(Math.abs(td.lnRmssd - Math.log(td.rmssd)) < 1e-12);

    // ---- spectrum ----------------------------------------------------------------------
    const spec = rrPsd(t, rr, flags);
    assert.equal(spec.ok, true, `a clean 5-minute real record was gated: ${spec.reason}`);
    assert.ok(spec.maxGapSec < 2.5, `unexpected gap of ${spec.maxGapSec.toFixed(2)} s in a clean record`);
    assert.ok(Math.abs(spec.trueResolutionHz - 1 / spec.spanSec) < 5e-4, 'resolution should be about 1/T');
    assert.ok(
      Math.abs(spec.meanRRms - td.meanRR) < 0.05 * td.meanRR,
      `the interpolated series' mean (${spec.meanRRms.toFixed(0)}) should track the beats' mean (${td.meanRR.toFixed(0)})`
    );

    const bp = bandPowers(spec.freq, spec.psd);
    for (const key of ['vlf', 'lf', 'hf']) {
      assert.ok(bp[key] > 0, `${key} power must be positive on a real record`);
      assert.ok(Number.isFinite(bp[key]));
    }
    assert.ok(Math.abs(bp.total - (bp.vlf + bp.lf + bp.hf)) < 1e-9);
    assert.ok(Math.abs(bp.lfNu + bp.hfNu - 100) < 1e-9);
    // Total spectral power and SDNN both measure variance, so they must be the same order of
    // magnitude. This is the check that catches a PSD scaling error on real data: SDNN^2 is
    // roughly the variance, and the integrated PSD over 0.0033-0.4 Hz is most of it.
    const ratio = bp.total / (td.sdnn * td.sdnn);
    assert.ok(
      ratio > 0.15 && ratio < 3,
      `integrated PSD ${bp.total.toFixed(0)} ms^2 against SDNN^2 ${(td.sdnn ** 2).toFixed(0)} ms^2 ` +
        `is a factor of ${ratio.toFixed(2)} out -- a scaling error, not physiology`
    );

    // ---- respiratory rate --------------------------------------------------------------
    const resp = estimateRespiratoryRate(spec.freq, spec.psd);
    // The HF candidate must always be a plausible breathing rate, whatever the whole-band
    // search decided. This is the field a morning reading would actually log.
    assert.ok(resp.hfCandidate, 'an HF candidate must always be offered');
    assert.ok(
      resp.hfCandidate.rateBpm >= 9 && resp.hfCandidate.rateBpm <= 27,
      `HF candidate ${resp.hfCandidate.rateBpm.toFixed(1)} breaths/min is outside the HF band`
    );
    // Free-living Holter segments are LF-dominated, so the whole-band peak commonly lands
    // below 0.15 Hz. When it does, the function must say so rather than present it as a
    // spontaneous resting respiratory rate. See tests/fixtures/README.md and the note in
    // estimateRespiratoryRate for why this ambiguity cannot be resolved from beats alone.
    if (resp.belowRestingRange) {
      assert.match(resp.note, /must not be treated as a spontaneous resting respiratory rate/);
      assert.ok(resp.freqHz < 0.15);
    } else {
      assert.equal(resp.note, null);
      assert.ok(resp.rateBpm >= 9 && resp.rateBpm <= 27, `rate ${resp.rateBpm}`);
    }
    assert.ok(resp.confidence >= 0 && resp.confidence <= 1.0000001, `confidence ${resp.confidence}`);

    // ---- coherence ---------------------------------------------------------------------
    const coh = coherenceFromPsd(spec.freq, spec.psd, { spanSec: spec.spanSec });
    assert.equal(coh.ok, true);
    assert.ok(coh.ratio > 0 && Number.isFinite(coh.ratio), `ratio ${coh.ratio}`);
    assert.ok(coh.score >= 0 && coh.score <= 10, `score ${coh.score}`);
    assert.ok(coh.peakPower > 0 && coh.peakPower <= coh.totalPower * 1.001, 'peak power within total');
    // These subjects were not doing coherent breathing, so the score must be low. If a
    // free-breathing Holter segment ever scored well, the index would be measuring nothing.
    assert.ok(
      coh.score < 5,
      `a free-breathing record scored ${coh.score.toFixed(2)}/10 for coherence, which would mean ` +
        'the index does not distinguish resonance breathing from ordinary breathing'
    );
    assert.ok(
      coh.peakRateBpm >= 2.4 && coh.peakRateBpm <= 15.6,
      `peak ${coh.peakRateBpm.toFixed(1)} /min outside the published search band`
    );
  });
}

test('the two real subjects differ in the way their heart rates predict', () => {
  if (available.length < 2) return;
  const stats = available.map((rec) => {
    const rr = loadRrCsv(rec.file);
    const { flags } = classifyBeats(rr);
    return { rec, td: timeDomain(rr, flags) };
  });
  const [slow, fast] = stats.sort((a, b) => a.td.meanHR - b.td.meanHR);
  assert.ok(
    fast.td.meanHR - slow.td.meanHR > 15,
    `the two records should differ substantially in heart rate, got ${slow.td.meanHR.toFixed(0)} and ${fast.td.meanHR.toFixed(0)}`
  );
  // Beat-to-beat variability falls as heart rate rises -- one of the most reliable
  // relationships in the whole field. If this ever inverted on real data, either the records
  // changed or RMSSD is being computed wrongly.
  assert.ok(
    slow.td.rmssd > fast.td.rmssd,
    `RMSSD did not fall with rising heart rate: ${slow.td.rmssd.toFixed(1)} at ${slow.td.meanHR.toFixed(0)} bpm ` +
      `vs ${fast.td.rmssd.toFixed(1)} at ${fast.td.meanHR.toFixed(0)} bpm`
  );
});

test('the frequency axis does not shift between two real subjects at different heart rates', () => {
  // The heart-rate-invariance argument, repeated on real beats. A beat-index resample would
  // scale the frequency axis by the mean interval, and these two subjects' mean intervals
  // differ by about 40% -- so the whole reported spectrum would be stretched relative to the
  // other subject's. Here it is checked through a quantity that has a fixed physical meaning:
  // the Nyquist frequency of the resampled grid, and the bin spacing, must be identical for
  // both subjects because both are set by the resampling rate and the window length in
  // SECONDS, not by how many beats happened to arrive.
  if (available.length < 2) return;
  const specs = available.map((rec) => {
    const rr = loadRrCsv(rec.file);
    const { flags } = classifyBeats(rr);
    return { rec, spec: rrPsd(beatTimes(rr), rr, flags), beats: rr.length };
  });

  const beatCounts = specs.map((s) => s.beats);
  assert.ok(Math.max(...beatCounts) / Math.min(...beatCounts) > 1.3, 'the beat counts really do differ');

  const nyquists = specs.map((s) => s.spec.freq[s.spec.freq.length - 1]);
  assert.ok(Math.abs(nyquists[0] - nyquists[1]) < 1e-12, `Nyquist moved: ${nyquists}`);
  const dfs = specs.map((s) => s.spec.df);
  assert.ok(Math.abs(dfs[0] - dfs[1]) < 1e-12, `bin spacing moved: ${dfs}`);
  // And the honest resolution tracks the window length in seconds, which is the same 5 minutes
  // for both, not the beat count, which is not.
  const res = specs.map((s) => s.spec.trueResolutionHz);
  assert.ok(Math.abs(res[0] - res[1]) < 5e-4, `true resolution moved with beat count: ${res}`);
});

test('all beats OK is what the classifier actually produces on these records', () => {
  // Guards the assumption the cross-reference test makes when it passes all-OK flags to the
  // Python reference for these files: if the classifier started flagging beats here, the two
  // sides would be computing over different beat sets and the comparison would be invalid.
  for (const rec of available) {
    const rr = loadRrCsv(rec.file);
    const { flags } = classifyBeats(rr);
    assert.ok(
      flags.every((f) => f === OK),
      `${rec.file} now has flagged beats, so tests/cross-reference.test.js must pass the real ` +
        'flags to the reference instead of assuming all-OK'
    );
  }
});
