// Time-domain HRV metrics against values computed by hand.
//
// The arithmetic for the fixed five-interval array is written out in the comment below so a
// reader can check it without running anything. Expected values are given as exact closed
// forms (sqrt(2675), 4240/5) rather than as decimals, so the assertions are not limited by
// how many digits were typed -- but the decimal is quoted alongside each one so the intent
// is legible.

import test from 'node:test';
import assert from 'node:assert/strict';

import { timeDomain, rsaAmplitudePerCycle, baselineStats } from '../app/js/hrv.js';
import { OK, RANGE, MISSED } from '../app/js/rr.js';
import { relDiff } from './helpers/signals.js';

const closeTo = (actual, expected, tol, msg) =>
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ?? ''} expected ${expected}, got ${actual} (|diff| ${Math.abs(actual - expected)} > ${tol})`
  );

// --------------------------------------------------------------------------------------
// The hand-computed case.
//
//   RR = [800, 850, 820, 900, 870] ms, all five beats clean.
//
//   sum            = 800 + 850 + 820 + 900 + 870 = 4240
//   meanRR         = 4240 / 5                    = 848 ms
//   meanHR         = 60000 / 848                 = 70.7547169811... bpm
//   medianRR       = 850 ms (the middle value of the sorted list 800,820,850,870,900)
//
//   deviations from the mean: -48, +2, -28, +52, +22
//   squares:                 2304,  4,  784, 2704, 484   -> sum 6280
//   SDNN (sample, n-1)      = sqrt(6280 / 4) = sqrt(1570) = 39.6232255123... ms
//
//   successive differences:  +50, -30, +80, -30      (4 pairs)
//   squares:                2500,  900, 6400,  900   -> sum 10700
//   RMSSD                   = sqrt(10700 / 4) = sqrt(2675) = 51.7204021639... ms
//   SD1                     = RMSSD / sqrt(2)              = 36.5718470958... ms
//   lnRMSSD                 = ln(sqrt(2675))               = 3.9458523297...
//
//   pNN50: differences with |d| > 50 ms. Note 50 itself is NOT > 50, so only the +80
//          qualifies -> 1 of 4 = 25.0 %
//
//   instantaneous rates 60000/RR: 75, 70.588..., 73.170..., 66.666..., 68.965...
//   hrMax = 75 (from the 800 ms interval), hrMin = 60000/900 = 66.666... bpm
//   hrMax - hrMin = 8.333... bpm
// --------------------------------------------------------------------------------------
const HAND = [800, 850, 820, 900, 870];
const ALL_OK = HAND.map(() => OK);

test('timeDomain matches the hand-computed five-interval case', () => {
  const td = timeDomain(HAND, ALL_OK);

  assert.equal(td.beats, 5);
  assert.equal(td.usableBeats, 5);
  assert.equal(td.artifactFraction, 0);
  assert.equal(td.successivePairs, 4);

  closeTo(td.meanRR, 4240 / 5, 1e-12, 'meanRR = 848 ms');
  closeTo(td.meanHR, 60000 / 848, 1e-12, 'meanHR = 70.7547 bpm');
  assert.equal(td.medianRR, 850);

  closeTo(td.sdnn, Math.sqrt(1570), 1e-12, 'SDNN = sqrt(1570) = 39.6232 ms');
  closeTo(td.rmssd, Math.sqrt(2675), 1e-12, 'RMSSD = sqrt(2675) = 51.7204 ms');
  closeTo(td.sd1, Math.sqrt(2675) / Math.SQRT2, 1e-12, 'SD1 = 36.5717 ms');
  closeTo(td.lnRmssd, Math.log(Math.sqrt(2675)), 1e-12, 'lnRMSSD = 3.9459');
  closeTo(td.pnn50, 25, 1e-12, 'pNN50 = 25 %');

  closeTo(td.hrMax, 75, 1e-12, 'hrMax = 75 bpm');
  closeTo(td.hrMin, 60000 / 900, 1e-12, 'hrMin = 66.667 bpm');
  closeTo(td.hrMaxMinusHrMin, 75 - 60000 / 900, 1e-12, 'hrMax - hrMin = 8.333 bpm');

  // And the decimals, so the comment above is checkable at a glance.
  closeTo(td.sdnn, 39.6232255123, 1e-9);
  closeTo(td.rmssd, 51.720402163943, 1e-9);
  closeTo(td.meanHR, 70.7547169811, 1e-9);
});

test('pNN50 uses a strict inequality at exactly 50 ms', () => {
  // Differences of exactly 50 ms must not count. [1000, 1050] -> d = 50 -> 0 %.
  const exact = timeDomain([1000, 1050, 1000, 1050], [OK, OK, OK, OK]);
  closeTo(exact.pnn50, 0, 1e-12, 'exactly 50 ms is not "more than 50 ms"');
  // One millisecond more and every pair counts.
  const over = timeDomain([1000, 1051, 1000, 1051], [OK, OK, OK, OK]);
  closeTo(over.pnn50, 100, 1e-12, '51 ms does count');
});

test('SDNN is the sample standard deviation, dividing by n-1', () => {
  // Distinguishing the two conventions on a case where they differ a lot: n = 2.
  // RR = [900, 1100]: mean 1000, sum of squares 20000.
  //   sample     = sqrt(20000/1) = 141.4213562373 ms
  //   population = sqrt(20000/2) = 100 ms
  const td = timeDomain([900, 1100], [OK, OK]);
  closeTo(td.sdnn, Math.sqrt(20000), 1e-12, 'sample SD');
  assert.ok(Math.abs(td.sdnn - 100) > 40, 'must not be the population SD');
});

test('mean HR is the reciprocal of the mean interval, not the mean of the rates', () => {
  // The two differ by Jensen's inequality, and the difference grows with variability. For
  // [600, 1400]: 60000/1000 = 60.0 bpm, while mean(100, 42.857) = 71.43 bpm.
  const td = timeDomain([600, 1400], [OK, OK]);
  closeTo(td.meanHR, 60, 1e-12, 'reciprocal of the mean interval');
  const meanOfRates = (60000 / 600 + 60000 / 1400) / 2;
  assert.ok(Math.abs(td.meanHR - meanOfRates) > 10, 'and it is genuinely a different number');
  closeTo(td.meanHR, 60000 / td.meanRR, 1e-12, 'internally consistent');
});

test('timeDomain withholds every metric when there are too few clean beats', () => {
  for (const [rr, flags] of [
    [[], []],
    [[1000], [OK]],
    [[1000, 1000], [RANGE, RANGE]],
    [[1000, 1000, 1000], [OK, RANGE, RANGE]]
  ]) {
    const td = timeDomain(rr, flags);
    assert.ok(Number.isNaN(td.rmssd), `rmssd for ${JSON.stringify(rr)}`);
    assert.ok(Number.isNaN(td.sdnn));
    assert.ok(Number.isNaN(td.meanHR));
    assert.ok(Number.isNaN(td.pnn50));
    assert.equal(td.successivePairs, 0);
  }
});

test('a clean pair surrounded by flagged beats still yields SDNN but no RMSSD pair', () => {
  // Two clean beats that are not adjacent: SDNN is defined over them, RMSSD is not.
  const rr = [1000, 900, 1100, 950];
  const flags = [OK, MISSED, OK, MISSED];
  const td = timeDomain(rr, flags);
  assert.equal(td.usableBeats, 2);
  closeTo(td.meanRR, 1050, 1e-12);
  assert.ok(Number.isFinite(td.sdnn));
  assert.equal(td.successivePairs, 0, 'no adjacent clean pair exists');
  assert.ok(Number.isNaN(td.rmssd));
  assert.ok(Number.isNaN(td.pnn50));
});

test('artifactFraction is the share of beats not labelled ok', () => {
  const rr = new Array(10).fill(1000);
  const flags = rr.map((_, i) => (i < 3 ? RANGE : OK));
  const td = timeDomain(rr, flags);
  closeTo(td.artifactFraction, 0.3, 1e-15);
  assert.equal(td.usableBeats, 7);
  assert.equal(td.beats, 10);
});

// ======================================================================================
// Per-cycle RSA amplitude
// ======================================================================================

test('rsaAmplitudePerCycle measures HR max minus HR min within each breath', () => {
  // Two ten-second cycles. In the first, intervals run 1000..800 ms, so HR runs
  // 60..75 bpm and the amplitude is exactly 15 bpm. In the second they run 1000..900,
  // so HR runs 60..66.666... and the amplitude is 6.666... bpm.
  const t = [];
  const rr = [];
  const push = (times, intervals) => {
    for (let i = 0; i < times.length; i++) {
      t.push(times[i]);
      rr.push(intervals[i]);
    }
  };
  push([1, 3, 5, 7], [1000, 900, 1000, 800]);
  push([11, 13, 15, 17], [1000, 950, 1000, 900]);
  const flags = rr.map(() => OK);
  const cycles = [{ start: 0, end: 10 }, { start: 10, end: 20 }];

  const out = rsaAmplitudePerCycle(t, rr, flags, cycles);
  assert.equal(out.cyclesUsed, 2);
  closeTo(out.perCycle[0].amplitude, 60000 / 800 - 60000 / 1000, 1e-12, 'cycle 1 = 15 bpm');
  closeTo(out.perCycle[1].amplitude, 60000 / 900 - 60000 / 1000, 1e-12, 'cycle 2 = 6.667 bpm');
  closeTo(out.meanAmplitude, (15 + (60000 / 900 - 60)) / 2, 1e-12, 'mean of the two');
  assert.equal(out.perCycle[0].beats, 4);
});

test('rsaAmplitudePerCycle skips cycles with too few clean beats to have a peak and a trough', () => {
  const t = [1, 2, 3, 11, 12, 13, 14, 15];
  const rr = [1000, 900, 1000, 1000, 900, 1000, 850, 950];
  const flags = rr.map(() => OK);
  const cycles = [{ start: 0, end: 10 }, { start: 10, end: 20 }];
  const out = rsaAmplitudePerCycle(t, rr, flags, cycles);
  assert.equal(out.cyclesUsed, 1, 'three beats cannot describe a breath');
  assert.equal(out.perCycle[0].start, 10);
});

test('rsaAmplitudePerCycle excludes flagged beats, so one artifact cannot set the amplitude', () => {
  const t = [1, 2, 3, 4, 5, 6];
  const rrClean = [1000, 950, 1000, 960, 1000, 980];
  const flags = rrClean.map(() => OK);
  const cycles = [{ start: 0, end: 10 }];
  const before = rsaAmplitudePerCycle(t, rrClean, flags, cycles);

  const rrWithSpike = rrClean.slice();
  rrWithSpike[2] = 1900; // a missed beat: HR 31.6, which would dominate hi-lo outright
  const flagged = flags.slice();
  flagged[2] = MISSED;
  const after = rsaAmplitudePerCycle(t, rrWithSpike, flagged, cycles);

  assert.ok(after.cyclesUsed === 1);
  assert.ok(
    after.perCycle[0].amplitude <= before.perCycle[0].amplitude + 1e-9,
    `a flagged beat raised the amplitude from ${before.perCycle[0].amplitude} to ${after.perCycle[0].amplitude}`
  );

  // And if the same spike were NOT flagged it would wreck the number -- showing the
  // exclusion is what is doing the work.
  const unflagged = rsaAmplitudePerCycle(t, rrWithSpike, flags, cycles);
  assert.ok(unflagged.perCycle[0].amplitude > 3 * before.perCycle[0].amplitude);
});

test('rsaAmplitudePerCycle uses half-open cycle spans, so no beat is counted twice', () => {
  // A beat exactly on a boundary belongs to the later cycle only.
  const t = [5, 10, 11, 12, 13, 15, 16, 17];
  const rr = [1000, 900, 1000, 950, 1000, 900, 1000, 980];
  const flags = rr.map(() => OK);
  const cycles = [{ start: 0, end: 10 }, { start: 10, end: 20 }];
  const out = rsaAmplitudePerCycle(t, rr, flags, cycles);
  assert.equal(out.cyclesUsed, 1, 'the first cycle has one beat, the second has seven');
  assert.equal(out.perCycle[0].beats, 7);
});

test('rsaAmplitudePerCycle returns NaN rather than 0 when no cycle qualifies', () => {
  const out = rsaAmplitudePerCycle([1, 2], [1000, 900], [OK, OK], [{ start: 0, end: 10 }]);
  assert.equal(out.cyclesUsed, 0);
  assert.ok(Number.isNaN(out.meanAmplitude));
  assert.ok(Number.isNaN(out.medianAmplitude));
});

// ======================================================================================
// baselineStats
// ======================================================================================

test('baselineStats works on the log scale, with hand-checkable numbers', () => {
  // Chosen so the log values are exactly 3.0, 3.2, 3.4, 3.6, 3.8:
  //   lnMean = 3.4
  //   deviations -0.4, -0.2, 0, +0.2, +0.4; squares 0.16, 0.04, 0, 0.04, 0.16 -> 0.4
  //   lnSd (sample) = sqrt(0.4/4) = sqrt(0.1) = 0.3162277660
  //   geometric mean = exp(3.4) = 29.9641000474 ms
  //   cvPercent = (exp(0.3162277660) - 1) * 100 = 37.1942701967...
  const lns = [3.0, 3.2, 3.4, 3.6, 3.8];
  const vals = lns.map(Math.exp);
  const b = baselineStats(vals, { window: 7 });

  assert.equal(b.n, 5);
  closeTo(b.lnMean, 3.4, 1e-12, 'lnMean');
  closeTo(b.lnSd, Math.sqrt(0.1), 1e-12, 'lnSd = sqrt(0.1) = 0.31623');
  closeTo(b.mean, Math.exp(3.4), 1e-9, 'geometric mean = 29.9641 ms');
  closeTo(b.cvPercent, (Math.exp(Math.sqrt(0.1)) - 1) * 100, 1e-9, 'cv = 37.1943 %');

  // The geometric mean must be below the arithmetic mean of a spread-out set.
  const arithmetic = vals.reduce((a, c) => a + c, 0) / vals.length;
  assert.ok(b.mean < arithmetic, 'the log scale must not reproduce the arithmetic mean');
});

test('baselineStats rolling series is a trailing geometric mean over the window', () => {
  const lns = [3.0, 3.2, 3.4, 3.6, 3.8];
  const vals = lns.map(Math.exp);
  const b = baselineStats(vals, { window: 3 });
  assert.equal(b.rolling.length, 5);
  closeTo(b.rolling[0], Math.exp(3.0), 1e-9, 'first point is itself');
  closeTo(b.rolling[1], Math.exp((3.0 + 3.2) / 2), 1e-9, 'then two');
  closeTo(b.rolling[2], Math.exp((3.0 + 3.2 + 3.4) / 3), 1e-9, 'then three');
  closeTo(b.rolling[3], Math.exp((3.2 + 3.4 + 3.6) / 3), 1e-9, 'then it slides');
  closeTo(b.rolling[4], Math.exp((3.4 + 3.6 + 3.8) / 3), 1e-9);
});

test('baselineStats is robust to one very good morning, which a raw mean is not', () => {
  // The reason for the log scale (plan section 6). A single outlier day must not carry the
  // baseline the way it carries an arithmetic mean.
  const steady = [40, 42, 38, 41, 39, 43, 40];
  const withSpike = [...steady.slice(0, 6), 160];
  const a = baselineStats(steady);
  const b = baselineStats(withSpike);
  const arithA = steady.reduce((x, y) => x + y) / steady.length;
  const arithB = withSpike.reduce((x, y) => x + y) / withSpike.length;
  assert.ok(
    relDiff(b.mean, a.mean) < relDiff(arithB, arithA),
    'the geometric mean must move less than the arithmetic mean'
  );
});

test('smallestDetectableChangePercent grows as variance grows', () => {
  // More day-to-day noise means a larger change is needed to stand out from it.
  const base = 3.7;
  const previous = [];
  for (const sd of [0.05, 0.1, 0.2, 0.4]) {
    // A symmetric five-point set with exactly the requested sample SD on the log scale:
    // deviations k*sd for k in {-2,-1,0,1,2} have sample variance sd^2 * 10/4.
    const scale = sd / Math.sqrt(10 / 4);
    const vals = [-2, -1, 0, 1, 2].map((k) => Math.exp(base + k * scale));
    const b = baselineStats(vals, { window: 7 });
    closeTo(b.lnSd, sd, 1e-9, `constructed lnSd for sd=${sd}`);
    if (previous.length) {
      assert.ok(
        b.smallestDetectableChangePercent > previous[previous.length - 1],
        `SDC did not grow when lnSd rose to ${sd}`
      );
    }
    previous.push(b.smallestDetectableChangePercent);
  }
  // And it must be a substantial number, not a rounding error -- the plan predicts the app
  // will have to tell the user that a 10% change is not detectable.
  assert.ok(previous[1] > 5, `SDC at lnSd=0.1 was only ${previous[1]}%`);
});

test('smallestDetectableChangePercent shrinks as the window lengthens', () => {
  const scale = 0.2 / Math.sqrt(10 / 4);
  const vals = [-2, -1, 0, 1, 2].map((k) => Math.exp(3.7 + k * scale));
  let last = Infinity;
  for (const window of [3, 7, 14, 28]) {
    const sdc = baselineStats(vals, { window }).smallestDetectableChangePercent;
    assert.ok(sdc < last, `SDC did not shrink at window=${window} (${sdc} vs ${last})`);
    last = sdc;
  }
  // Averaging more readings must help roughly like 1/sqrt(n): quadrupling the window should
  // bring the requirement down by close to half.
  const at7 = baselineStats(vals, { window: 7 }).smallestDetectableChangePercent;
  const at28 = baselineStats(vals, { window: 28 }).smallestDetectableChangePercent;
  assert.ok(at28 < at7 * 0.7, `4x the window only moved SDC from ${at7}% to ${at28}%`);
});

test('baselineStats discards impossible readings instead of poisoning the log', () => {
  const b = baselineStats([40, 0, -3, NaN, Infinity, 44, 42]);
  assert.equal(b.n, 3, 'only the three positive finite readings count');
  assert.ok(Number.isFinite(b.lnMean));
  assert.ok(Number.isFinite(b.lnSd));
});

test('baselineStats on a single reading reports no spread rather than a fake one', () => {
  const b = baselineStats([42]);
  assert.equal(b.n, 1);
  closeTo(b.mean, 42, 1e-12);
  assert.ok(Number.isNaN(b.lnSd), 'one reading has no standard deviation');
  assert.ok(Number.isNaN(b.cvPercent));
  assert.ok(Number.isNaN(b.smallestDetectableChangePercent), 'and no detectable-change figure');
});

test('baselineStats on no readings at all is empty, not zero', () => {
  const b = baselineStats([]);
  assert.equal(b.n, 0);
  assert.ok(Number.isNaN(b.mean));
  assert.deepEqual(b.rolling, []);
  assert.ok(Number.isNaN(b.smallestDetectableChangePercent));
});

test('baselineStats reports zero spread for a perfectly constant series', () => {
  const b = baselineStats([40, 40, 40, 40, 40]);
  closeTo(b.mean, 40, 1e-12);
  closeTo(b.lnSd, 0, 1e-12);
  closeTo(b.cvPercent, 0, 1e-12);
  closeTo(b.smallestDetectableChangePercent, 0, 1e-12);
});
