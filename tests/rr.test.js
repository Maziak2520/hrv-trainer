// Artifact classification, the beat clock, and the RR accumulator.
//
// THE key test in this file is the first one. Resonance breathing is supposed to produce a
// 200 ms peak-to-trough swing in RR at 0.1 Hz -- that is the entire goal of the practice --
// and consecutive intervals therefore differ by tens of milliseconds beat after beat. A
// naive deviation-from-local-median detector reads that healthy oscillation as a wall of
// artifacts, marks the best sessions the user ever produces as unusable, and does it more
// the better they get. If that regression ever lands, `strong genuine RSA is not an artifact`
// fails first.
//
// Defects are injected here by hand, with their shape and position known from arithmetic.
// app/js/sim.js is not imported.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyBeats, beatTimes, RRStream, DEFAULTS,
  OK, RANGE, MISSED, EXTRA, LONG, SHORT
} from '../app/js/rr.js';
import { timeDomain } from '../app/js/hrv.js';
import { analyticRR, relDiff } from './helpers/signals.js';

const closeTo = (actual, expected, tol, msg) =>
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ?? ''} expected ${expected}, got ${actual} (|diff| ${Math.abs(actual - expected)} > ${tol})`
  );

/** RMSSD computed the naive way: every consecutive pair, flags ignored. The wrong answer. */
function naiveRmssd(rr) {
  let s = 0;
  for (let i = 1; i < rr.length; i++) s += (rr[i] - rr[i - 1]) ** 2;
  return Math.sqrt(s / (rr.length - 1));
}

// ======================================================================================
// THE key test: genuine RSA must not read as artifacts
// ======================================================================================

test('strong genuine RSA is not an artifact', () => {
  // 200 ms peak-to-trough at 0.1 Hz -- a textbook resonance-breathing session, and the best
  // possible outcome of the practice. Consecutive intervals differ by up to ~60 ms here.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 100, freqHz: 0.1, durationSec: 300 });

  // Confirm the input really is as demanding as claimed, so a passing test means something.
  let peak = -Infinity;
  let trough = Infinity;
  let worstStep = 0;
  for (let i = 0; i < s.rr.length; i++) {
    peak = Math.max(peak, s.rr[i]);
    trough = Math.min(trough, s.rr[i]);
    if (i) worstStep = Math.max(worstStep, Math.abs(s.rr[i] - s.rr[i - 1]));
  }
  assert.ok(peak - trough > 195, `swing is only ${(peak - trough).toFixed(0)} ms`);
  assert.ok(worstStep > 40, `largest beat-to-beat step is only ${worstStep.toFixed(0)} ms`);

  const { flags, artifactFraction, counts } = classifyBeats(s.rr);
  assert.equal(artifactFraction, 0, `flagged ${JSON.stringify(counts)} on a clean RSA session`);
  assert.equal(flags.filter((f) => f !== OK).length, 0);
});

test('strong RSA survives at every plausible resonance rate, heart rate and noise level', () => {
  // The classifier must not become a rate-dependent tax on the practice.
  for (const rateBpm of [4, 5, 5.5, 6, 6.5]) {
    for (const hr of [50, 62, 90]) {
      const meanRR = 60000 / hr;
      const s = analyticRR({
        meanRR,
        amplitudeMs: 0.1 * meanRR, // 20% peak-to-trough, a large genuine RSA
        freqHz: rateBpm / 60,
        durationSec: 240,
        noiseMs: 12,
        seed: 31
      });
      const { artifactFraction } = classifyBeats(s.rr);
      assert.ok(
        artifactFraction < 0.01,
        `${rateBpm}/min at ${hr} bpm flagged ${(artifactFraction * 100).toFixed(1)}% as artifacts`
      );
    }
  }
});

test('fast shallow resting breathing is not an artifact either', () => {
  // At 0.25 Hz the RR oscillation turns over every two beats, which is the hardest case for
  // any second-difference statistic -- the oscillation looks like alternation.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 45, freqHz: 0.25, durationSec: 300, noiseMs: 8, seed: 12 });
  const { artifactFraction } = classifyBeats(s.rr);
  assert.ok(artifactFraction < 0.01, `flagged ${(artifactFraction * 100).toFixed(1)}%`);
});

test('a naive deviation-from-local-median detector would fail the same input, by a lot', () => {
  // Demonstrates that the test above has teeth: it is not passing because the input is easy.
  // This is the rejected algorithm, implemented here only to show what it would have said.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 100, freqHz: 0.1, durationSec: 300 });
  const rr = s.rr;
  let naiveFlags = 0;
  const half = 5;
  for (let i = 0; i < rr.length; i++) {
    const win = [];
    for (let j = Math.max(0, i - half); j <= Math.min(rr.length - 1, i + half); j++) {
      if (j !== i) win.push(rr[j]);
    }
    win.sort((a, b) => a - b);
    const med = win[win.length >> 1];
    if (Math.abs(rr[i] - med) > DEFAULTS.absToleranceMs) naiveFlags++;
  }
  const naiveFraction = naiveFlags / rr.length;
  assert.ok(
    naiveFraction > 0.3,
    `the rejected median detector only flagged ${(naiveFraction * 100).toFixed(0)}%, so this ` +
      'comparison no longer demonstrates anything and needs rethinking'
  );
  assert.equal(classifyBeats(rr).artifactFraction, 0, 'while the second-difference test flags none');
});

// ======================================================================================
// Injected defects
// ======================================================================================

test('a doubled interval is labelled missed', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 40, freqHz: 0.1, durationSec: 200 });
  const rr = s.rr.slice();
  const at = 90;
  rr[at] = s.rr[at] * 2; // the sensor did not see one beat, so two intervals merged
  const { flags, counts } = classifyBeats(rr);
  assert.equal(flags[at], MISSED, `flags around ${at}: ${flags.slice(at - 2, at + 3).join(',')}`);
  assert.equal(counts[MISSED], 1);
});

test('a halved interval is labelled extra', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 40, freqHz: 0.1, durationSec: 200 });
  const rr = s.rr.slice();
  const at = 90;
  rr[at] = s.rr[at] * 0.5; // a spurious detection split one interval in two
  const { flags, counts } = classifyBeats(rr);
  assert.equal(flags[at], EXTRA);
  assert.equal(counts[EXTRA], 1);
});

test('an ectopic beat plus its compensatory pause is flagged as a short/long pair', () => {
  // A premature beat shortens one interval and lengthens the next, and the pair preserves
  // total elapsed time -- which is why neither member looks out of range on its own.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 40, freqHz: 0.1, durationSec: 200 });
  const rr = s.rr.slice();
  const at = 100;
  const total = s.rr[at] + s.rr[at + 1];
  rr[at] = total * 0.35; // early
  rr[at + 1] = total * 0.65; // compensatory pause
  closeTo(rr[at] + rr[at + 1], total, 1e-9, 'the pair must conserve elapsed time');

  const { flags } = classifyBeats(rr);
  assert.notEqual(flags[at], OK, 'the premature beat must be flagged');
  assert.notEqual(flags[at + 1], OK, 'the compensatory pause must be flagged');
  assert.ok([SHORT, EXTRA].includes(flags[at]), `premature beat labelled ${flags[at]}`);
  assert.ok([LONG, MISSED].includes(flags[at + 1]), `pause labelled ${flags[at + 1]}`);
});

test('out-of-range values are labelled range, whatever their neighbours look like', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 40, freqHz: 0.1, durationSec: 200 });
  const rr = s.rr.slice();
  rr[20] = 250; // faster than HR 200
  rr[60] = 2500; // slower than HR 30
  rr[100] = NaN;
  rr[140] = 0;
  const { flags, counts } = classifyBeats(rr);
  for (const i of [20, 60, 100, 140]) assert.equal(flags[i], RANGE, `beat ${i}`);
  assert.equal(counts[RANGE], 4);
  // The range test is absolute, so it must fire at the very first and very last beat too,
  // where the second-difference test has no neighbours to work with.
  const edge = s.rr.slice();
  edge[0] = 100;
  edge[edge.length - 1] = 9000;
  const e = classifyBeats(edge);
  assert.equal(e.flags[0], RANGE);
  assert.equal(e.flags[e.flags.length - 1], RANGE);
});

test('range limits are honoured exactly at the boundaries', () => {
  const rr = new Array(40).fill(1000);
  rr[10] = DEFAULTS.minMs; // 300 -- inclusive, so allowed by the range test
  rr[20] = DEFAULTS.maxMs; // 2000 -- inclusive
  rr[30] = DEFAULTS.minMs - 1;
  const { flags } = classifyBeats(rr);
  assert.notEqual(flags[10], RANGE, 'minMs itself is in range');
  assert.notEqual(flags[20], RANGE, 'maxMs itself is in range');
  assert.equal(flags[30], RANGE);
});

test('classification degrades gracefully on tiny inputs', () => {
  assert.deepEqual(classifyBeats([]).flags, []);
  assert.equal(classifyBeats([]).artifactFraction, 0);
  assert.deepEqual(classifyBeats([1000]).flags, [OK]);
  assert.deepEqual(classifyBeats([1000, 1000]).flags, [OK, OK]);
  assert.deepEqual(classifyBeats([1000, 1000, 1000]).flags, [OK, OK, OK]);
});

test('counts and artifactFraction agree with the flag array', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 200 });
  const rr = s.rr.slice();
  rr[30] = 2100;
  rr[60] = 250;
  rr[90] = s.rr[90] * 2;
  const { flags, counts, artifactFraction } = classifyBeats(rr);
  const bad = flags.filter((f) => f !== OK).length;
  closeTo(artifactFraction, bad / flags.length, 1e-15, 'fraction');
  let sum = 0;
  for (const k of Object.keys(counts)) sum += counts[k];
  assert.equal(sum, flags.length, 'counts must sum to the number of beats');
});

// ======================================================================================
// RMSSD must not be inflated by differencing across a flagged beat
// ======================================================================================

test('RMSSD excludes pairs spanning a flagged beat', () => {
  // Construct the exact trap: a clean RSA series with one missed beat injected. Naive
  // differencing sees two enormous jumps -- into the doubled interval and out of it -- that
  // exist only because a beat is absent, and one such beat is enough to double the reported
  // RMSSD. The correct answer is the clean series' RMSSD, essentially unchanged.
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 300 });
  const clean = timeDomain(s.rr, s.flags);

  const rr = s.rr.slice();
  const at = 150;
  rr[at] = s.rr[at] * 2;

  const { flags } = classifyBeats(rr);
  assert.equal(flags[at], MISSED, 'precondition: the injected beat is detected');

  const naive = naiveRmssd(rr);
  const got = timeDomain(rr, flags);

  assert.ok(
    naive > clean.rmssd * 3,
    `the trap must be real: naive RMSSD ${naive.toFixed(1)} vs clean ${clean.rmssd.toFixed(1)}`
  );
  assert.ok(
    relDiff(got.rmssd, clean.rmssd) < 0.05,
    `RMSSD moved from ${clean.rmssd.toFixed(2)} to ${got.rmssd.toFixed(2)} because of one absent beat`
  );
  assert.ok(got.rmssd < naive / 2, 'and it must be nowhere near the naive answer');

  // Explicitly: no pair touching a flagged beat may contribute.
  for (let i = 1; i < rr.length; i++) {
    if (flags[i] === OK && flags[i - 1] === OK) continue;
    // The pair (i-1, i) is excluded; the count reflects that.
  }
  const expectedPairs = (() => {
    let p = 0;
    for (let i = 1; i < rr.length; i++) if (flags[i] === OK && flags[i - 1] === OK) p++;
    return p;
  })();
  assert.equal(got.successivePairs, expectedPairs);
  assert.ok(got.successivePairs < rr.length - 1, 'some pairs really were dropped');
});

test('RMSSD is not rescued by accident when the flagged beat sits at an edge', () => {
  const rr = new Array(80).fill(1000);
  rr[1] = 2000;
  rr[78] = 2000;
  const { flags } = classifyBeats(rr);
  const td = timeDomain(rr, flags);
  assert.ok(td.rmssd < 1, `RMSSD ${td.rmssd} on an otherwise perfectly regular series`);
});

test('a flagged beat is excluded from SDNN as well as from RMSSD', () => {
  const rr = new Array(120).fill(1000);
  rr[50] = 1900;
  const { flags } = classifyBeats(rr);
  const td = timeDomain(rr, flags);
  assert.ok(td.sdnn < 1, `SDNN ${td.sdnn} -- the 1900 ms interval must not enter it`);
  assert.equal(td.usableBeats, flags.filter((f) => f === OK).length);
  assert.ok(td.usableBeats < rr.length);
});

// ======================================================================================
// The beat clock
// ======================================================================================

test('beatTimes is the cumulative sum of intervals in seconds', () => {
  const rr = [800, 1000, 1200, 900];
  const t = beatTimes(rr);
  assert.deepEqual(Array.from(t), [0.8, 1.8, 3.0, 3.9]);
});

test('beatTimes places beat i at the END of interval i, matching resampleRR knots', () => {
  const rr = [1000, 1000, 1000];
  const t = beatTimes(rr);
  assert.equal(t[0], 1, 'the first beat time is one interval in, not zero');
  assert.equal(t[t.length - 1], 3);
  assert.equal(beatTimes([]).length, 0);
});

test('beatTimes uses the intervals as the clock, never packet arrival', () => {
  // Same intervals, and the answer must not depend on anything else being available.
  const rr = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 60 }).rr;
  const t = beatTimes(rr);
  let acc = 0;
  for (let i = 0; i < rr.length; i++) {
    acc += rr[i];
    closeTo(t[i], acc / 1000, 1e-12, `beat ${i}`);
  }
});

// ======================================================================================
// RRStream
// ======================================================================================

test('RRStream accumulates a beat clock and drops impossible values', () => {
  const st = new RRStream();
  st.push([1000, 900], { pacerPhase: 0.5, receivedAt: 123 });
  st.push([-5, 0, NaN, 1100]);
  assert.equal(st.length, 3, 'non-positive and non-finite intervals must not enter the record');
  assert.deepEqual(st.rr, [1000, 900, 1100]);
  assert.deepEqual(st.t, [1, 1.9, 3]);
  closeTo(st.durationSec, 3, 1e-12);
  assert.equal(st.pacerPhase[0], 0.5);
  assert.equal(st.receivedAt[0], 123);
});

test('RRStream reclassifies lazily and window() returns the trailing span', () => {
  const s = analyticRR({ meanRR: 1000, amplitudeMs: 50, freqHz: 0.1, durationSec: 200 });
  const st = new RRStream();
  for (const rr of s.rr) st.push([rr], { pacerPhase: 0 });
  const win = st.window(64);
  assert.ok(win.spanSec <= 64 + 2 && win.spanSec > 60, `window span ${win.spanSec}`);
  assert.equal(win.rr.length, win.flags.length);
  assert.equal(win.rr.length, win.t.length);
  assert.ok(win.startIndex > 0);
  // Flags must have been computed without an explicit reclassify() call.
  assert.equal(win.flags.length, st.rr.length - win.startIndex);
  assert.ok(win.flags.every((f) => f === OK), 'a clean analytic session has no artifacts');
});

test('RRStream.all() returns copies, so callers cannot corrupt the record', () => {
  const st = new RRStream();
  st.push([1000, 1000, 1000, 1000]);
  const a = st.all();
  a.rr[0] = 12345;
  a.flags[0] = RANGE;
  assert.equal(st.rr[0], 1000);
  assert.equal(st.flags[0], OK);
});

test('RRStream on an empty record does not throw', () => {
  const st = new RRStream();
  assert.equal(st.length, 0);
  assert.equal(st.durationSec, 0);
  const w = st.window(64);
  assert.deepEqual(w.rr, []);
  assert.equal(w.spanSec, 0);
});

test('classifyOptions reach the classifier', () => {
  // On a perfectly metronomic series the local quartile deviation is zero, so the threshold
  // is the absolute floor and nothing else -- which makes it the cleanest way to show the
  // option is actually plumbed through. A 50 ms step sits just inside the 60 ms floor.
  const rr = new Array(60).fill(1000);
  rr[30] = 1050;
  assert.equal(classifyBeats(rr).flags[30], OK, 'the 60 ms default floor absorbs a 50 ms step');
  const strict = classifyBeats(rr, { absToleranceMs: 10 });
  assert.equal(strict.flags[30], LONG, 'a 10 ms floor must catch it, and call it long');

  const st = new RRStream({ classifyOptions: { absToleranceMs: 10 } });
  st.push(rr);
  st.reclassify();
  assert.equal(st.flags[30], LONG, 'RRStream must pass its options through');
});

test('the absolute tolerance floor exists so a very steady record is not shredded', () => {
  // With qd = 0 the adaptive part of the threshold vanishes, and without a floor every
  // sub-millisecond wobble in a metronomic record would be an "outlier".
  const rr = new Array(60).fill(1000);
  for (let i = 0; i < rr.length; i++) rr[i] += (i % 2 ? 1 : -1) * 3;
  assert.equal(classifyBeats(rr).artifactFraction, 0, 'a +/-3 ms wobble is not 60 artifacts');
});
