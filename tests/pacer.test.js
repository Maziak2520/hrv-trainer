// Pacer timing, driven by an injected clock.
//
// A pacer that drifts is not a 5.5 breaths/min pacer, it is an unknown-rate pacer -- and every
// frequency-domain number computed against it is then wrong by an unknown amount. The whole
// design of app/js/pacer.js turns on phase being a pure function of (now - startedAt), never
// accumulated frame by frame, so the tests here feed it a clock they control and check the
// closed form directly.
//
// The clock is a plain object holding a number of milliseconds. Nothing here touches
// performance.now(), setTimeout, or WebAudio, so the timing is exactly reproducible.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Pacer } from '../app/js/pacer.js';
import { PACER, RF_ASSESSMENT } from '../app/js/config.js';

const closeTo = (actual, expected, tol, msg) =>
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ?? ''} expected ${expected}, got ${actual} (|diff| ${Math.abs(actual - expected)} > ${tol})`
  );

/** An injected clock. `ms` is what the pacer will be told performance.now() is. */
function fakeClock(startMs = 0) {
  return {
    ms: startMs,
    advanceSec(sec) {
      this.ms += sec * 1000;
      return this.ms;
    },
    /** Advance in small steps, querying at each one, to prove queries carry no state. */
    stepSec(totalSec, stepSec, onStep) {
      const target = this.ms + totalSec * 1000;
      while (this.ms < target) {
        this.ms = Math.min(target, this.ms + stepSec * 1000);
        if (onStep) onStep(this.ms);
      }
      return this.ms;
    }
  };
}

const TWO_PI = 2 * Math.PI;
/** The closed form the pacer must match: phase is elapsed time modulo the cycle. */
const idealPhase = (elapsedSec, cycleSec) =>
  TWO_PI * (((elapsedSec % cycleSec) + cycleSec) % cycleSec) / cycleSec;

// ======================================================================================
// Configuration defaults
// ======================================================================================

test('a default pacer reads its configuration, not a hard-coded rate', () => {
  const p = new Pacer();
  assert.equal(p.rateBpm, PACER.defaultRateBpm);
  assert.equal(p.inhaleFraction, PACER.defaultInhaleFraction);
  closeTo(p.cycleSec, 60 / PACER.defaultRateBpm, 1e-15);
  assert.equal(p.running, false);
  assert.equal(p.startedAt, null);
});

test('cycleSec is 60/rate for every rate the assessment uses', () => {
  for (const rate of RF_ASSESSMENT.rates) {
    closeTo(new Pacer({ rateBpm: rate }).cycleSec, 60 / rate, 1e-15, `${rate} bpm`);
  }
});

// ======================================================================================
// No drift
// ======================================================================================

test('phase is exact after hours of elapsed time', () => {
  // Compared against the closed form, not against a previous reading. A tolerance of 1e-9 rad
  // on a 10 s cycle is under two nanoseconds of timing error.
  for (const rateBpm of [4, 5, 5.5, 6, 6.5, 12]) {
    const clock = fakeClock(1234.5); // deliberately not zero
    const p = new Pacer({ rateBpm });
    p.start(clock.ms);
    const c = p.cycleSec;

    for (const elapsedSec of [0.001, 1, 9.999, 60, 600, 3600, 7200, 36000, 86400]) {
      const now = 1234.5 + elapsedSec * 1000;
      closeTo(p.elapsedSec(now), elapsedSec, 1e-9, `elapsed at ${rateBpm} bpm`);
      closeTo(
        p.phase(now),
        idealPhase(elapsedSec, c),
        1e-9,
        `phase after ${elapsedSec} s at ${rateBpm} bpm`
      );
      closeTo(p.cyclePosition(now), idealPhase(elapsedSec, c) / TWO_PI, 1e-12, 'cyclePosition');
    }
  }
});

test('a whole number of cycles returns exactly to phase zero, even after ten hours', () => {
  // At 6 bpm the cycle is exactly 10 s, so 36000 s is exactly 3600 cycles. Anything that
  // accumulated frame by frame would be visibly off by now.
  const p = new Pacer({ rateBpm: 6 });
  p.start(0);
  assert.equal(p.phase(36000 * 1000), 0, 'phase must be exactly 0, not merely close');
  assert.equal(p.cyclePosition(36000 * 1000), 0);
  assert.equal(p.cycleIndex(36000 * 1000), 3600);
  // 5.5 bpm over an hour is 330 cycles; the cycle length is not representable exactly, so
  // this one is checked to floating-point tolerance rather than to zero.
  const q = new Pacer({ rateBpm: 5.5 });
  q.start(0);
  closeTo(q.phase(3600 * 1000), 0, 1e-9, '330 cycles at 5.5 bpm');
});

test('querying phase thousands of times changes nothing -- the pacer holds no frame state', () => {
  // The failure this guards: a pacer that advanced its own position on each query or each
  // animation frame. Two pacers, one queried at 60 Hz for ten minutes and one queried once,
  // must agree exactly.
  const rateBpm = 5.5;
  const busy = new Pacer({ rateBpm });
  const idle = new Pacer({ rateBpm });
  busy.start(0);
  idle.start(0);

  const clock = fakeClock(0);
  let frames = 0;
  clock.stepSec(600, 1 / 60, (now) => {
    busy.phase(now);
    busy.state(now);
    busy.cyclePosition(now);
    frames++;
  });
  assert.ok(frames > 35000, `only ${frames} frames simulated`);
  assert.equal(busy.phase(clock.ms), idle.phase(clock.ms));
  assert.equal(busy.elapsedSec(clock.ms), idle.elapsedSec(clock.ms));
});

test('a stuttering clock does not change what is measured', () => {
  // Irregular, sometimes long frame gaps -- a throttled background tab. The answer at the end
  // depends only on the final `now`.
  const p = new Pacer({ rateBpm: 5.5 });
  p.start(0);
  const gaps = [16, 17, 16, 250, 16, 4000, 33, 16, 900, 16];
  let now = 0;
  for (let round = 0; round < 20; round++) {
    for (const g of gaps) {
      now += g;
      p.phase(now);
    }
  }
  closeTo(p.phase(now), idealPhase(now / 1000, p.cycleSec), 1e-9, 'phase after a stuttering run');
});

// ======================================================================================
// setRate
// ======================================================================================

test('setRate preserves the position within the cycle, with no discontinuity', () => {
  // The resonance assessment changes rate between stages. A naive reassignment would jump the
  // pacer mid-breath, which the user sees and follows.
  const p = new Pacer({ rateBpm: 6 }); // cycle 10 s
  p.start(0);
  const at = 7000; // 7 s in: position 0.7 of the way through the breath
  closeTo(p.cyclePosition(at), 0.7, 1e-12, 'precondition');
  const before = p.cyclePosition(at);

  p.setRate(5, at); // cycle becomes 12 s
  closeTo(p.cyclePosition(at), before, 1e-12, 'position must be preserved across the change');
  closeTo(p.phase(at), before * TWO_PI, 1e-12, 'and so must phase');
  assert.equal(p.rateBpm, 5);
  closeTo(p.cycleSec, 12, 1e-15);

  // Continuity: an instant either side of the change must be an instant apart, not a jump.
  const justAfter = p.cyclePosition(at + 1);
  closeTo(justAfter - before, 1 / 12000, 1e-9, 'position advances at the NEW rate, smoothly');
});

test('setRate is continuous at every rate the assessment steps through', () => {
  const p = new Pacer({ rateBpm: RF_ASSESSMENT.rates[0] });
  const clock = fakeClock(500);
  p.start(clock.ms);
  let now = clock.advanceSec(37.3);

  for (const rate of RF_ASSESSMENT.rates.slice(1)) {
    const before = p.cyclePosition(now);
    p.setRate(rate, now);
    closeTo(p.cyclePosition(now), before, 1e-12, `continuity into ${rate} bpm`);
    // And the target the visual follows must not jump either.
    now += 1;
    const step = Math.abs(p.state(now).cyclePosition - before);
    assert.ok(step < 0.01, `visual position jumped by ${step} at ${rate} bpm`);
    now = clock.advanceSec(RF_ASSESSMENT.stageSec);
  }
});

test('setRate while paused preserves position too, and resumes from it', () => {
  const p = new Pacer({ rateBpm: 6 });
  p.start(0);
  p.pause(7000);
  closeTo(p.cyclePosition(9999999), 0.7, 1e-12, 'paused position holds');
  p.setRate(5, 9999999);
  closeTo(p.cyclePosition(9999999), 0.7, 1e-12, 'position survives a paused rate change');
  closeTo(p.pausedElapsed, 0.7 * 12, 1e-12, 'and is stored in the new cycle units');
  p.start(50000);
  closeTo(p.cyclePosition(50000), 0.7, 1e-12, 'and it resumes from there');
});

test('setRate before the pacer has ever started leaves it at the beginning of a breath', () => {
  const p = new Pacer({ rateBpm: 6 });
  p.setRate(5.5, 12345);
  assert.equal(p.rateBpm, 5.5);
  assert.equal(p.pausedElapsed, 0);
  assert.equal(p.running, false);
});

// ======================================================================================
// pause / resume
// ======================================================================================

test('pause and resume neither lose nor gain cycle time', () => {
  const p = new Pacer({ rateBpm: 6 });
  p.start(1000);
  p.pause(6000); // 5 s of breathing done
  closeTo(p.elapsedSec(6000), 5, 1e-12);

  // Time passes while paused and must not count.
  closeTo(p.elapsedSec(9999), 5, 1e-12, 'a paused pacer does not advance');
  closeTo(p.elapsedSec(500000), 5, 1e-12, 'however long the pause');

  p.start(500000);
  closeTo(p.elapsedSec(503000), 8, 1e-12, 'resumed: 5 s before plus 3 s after');
  closeTo(p.cyclePosition(503000), 0.8, 1e-12);
});

test('many pause/resume cycles accumulate exactly the running time and nothing else', () => {
  const p = new Pacer({ rateBpm: 5.5 });
  const clock = fakeClock(0);
  let expected = 0;
  p.start(clock.ms);

  for (let i = 0; i < 50; i++) {
    const run = 3 + (i % 7) * 1.5;
    clock.advanceSec(run);
    expected += run;
    p.pause(clock.ms);
    closeTo(p.elapsedSec(clock.ms), expected, 1e-9, `after run ${i}`);
    clock.advanceSec(11 + (i % 5) * 4); // paused: must not count
    p.start(clock.ms);
    closeTo(p.elapsedSec(clock.ms), expected, 1e-9, `after pause ${i}`);
  }
  clock.advanceSec(2);
  closeTo(p.elapsedSec(clock.ms), expected + 2, 1e-9, 'total cycle time');
  closeTo(p.phase(clock.ms), idealPhase(expected + 2, p.cycleSec), 1e-9, 'and phase follows it');
});

test('pausing an already paused pacer is a no-op', () => {
  const p = new Pacer({ rateBpm: 6 });
  p.start(0);
  p.pause(5000);
  p.pause(90000); // must not overwrite pausedElapsed with the later time
  closeTo(p.elapsedSec(90000), 5, 1e-12);
});

test('reset returns the pacer to the start of a breath', () => {
  const p = new Pacer({ rateBpm: 6 });
  p.start(0);
  p.pause(7000);
  p.reset();
  assert.equal(p.startedAt, null);
  assert.equal(p.pausedElapsed, 0);
  assert.equal(p.running, false);
  assert.equal(p.elapsedSec(99999), 0);
  assert.equal(p.cyclePosition(99999), 0);
});

// ======================================================================================
// Stage structure
// ======================================================================================

test('inhale and exhale durations match inhaleFraction exactly', () => {
  for (const rateBpm of RF_ASSESSMENT.rates) {
    const inh = RF_ASSESSMENT.inhaleFraction;
    const p = new Pacer({ rateBpm, inhaleFraction: inh });
    p.start(0);
    const c = 60 / rateBpm;
    const s = p.state(0);
    closeTo(s.inhaleSec, inh * c, 1e-12, `inhale at ${rateBpm} bpm`);
    closeTo(s.exhaleSec, (1 - inh) * c, 1e-12, `exhale at ${rateBpm} bpm`);
    closeTo(s.inhaleSec + s.exhaleSec, c, 1e-12, 'the two must fill the cycle');
    // 40:60 in:ex as the protocol specifies -- exhale must be the longer of the two.
    assert.ok(s.exhaleSec > s.inhaleSec, `at ${rateBpm} bpm exhale must be longer than inhale`);
  }
});

test('stage boundaries fall exactly where inhaleFraction says', () => {
  const p = new Pacer({ rateBpm: 6, inhaleFraction: 0.4 }); // cycle 10 s, inhale 0..4 s
  p.start(0);
  const stageAt = (sec) => p.state(sec * 1000).stage;
  assert.equal(stageAt(0), 'inhale');
  assert.equal(stageAt(3.999), 'inhale');
  assert.equal(stageAt(4), 'exhale', 'the boundary belongs to the next stage');
  assert.equal(stageAt(9.999), 'exhale');
  assert.equal(stageAt(10), 'inhale', 'and the cycle wraps');

  // secondsLeftInStage must count down to zero at the boundary and never go negative.
  closeTo(p.state(0).secondsLeftInStage, 4, 1e-12);
  closeTo(p.state(2000).secondsLeftInStage, 2, 1e-12);
  closeTo(p.state(4000).secondsLeftInStage, 6, 1e-12, 'exhale has six seconds');
  closeTo(p.state(9500).secondsLeftInStage, 0.5, 1e-12);
  for (let ms = 0; ms < 10000; ms += 37) {
    assert.ok(p.state(ms).secondsLeftInStage >= 0, `negative countdown at ${ms} ms`);
  }
});

test('the visual target is a smooth 0..1 ramp that turns around at the stage boundaries', () => {
  const p = new Pacer({ rateBpm: 6, inhaleFraction: 0.4 });
  p.start(0);
  closeTo(p.state(0).target, 0, 1e-12, 'fully exhaled at the start of inhale');
  closeTo(p.state(4000).target, 1, 1e-12, 'fully inhaled at the turnaround');
  closeTo(p.state(2000).target, 0.5, 1e-12, 'halfway up at the halfway point');
  closeTo(p.state(7000).target, 0.5, 1e-12, 'and halfway down halfway through exhale');

  // Continuous, monotone up then monotone down, and always inside [0, 1].
  let prev = p.state(0).target;
  let rising = true;
  for (let ms = 10; ms < 10000; ms += 10) {
    const v = p.state(ms).target;
    assert.ok(v >= -1e-12 && v <= 1 + 1e-12, `target ${v} out of range at ${ms} ms`);
    assert.ok(Math.abs(v - prev) < 0.02, `target jumped by ${Math.abs(v - prev)} at ${ms} ms`);
    if (rising && v < prev - 1e-12) rising = false;
    if (!rising) assert.ok(v <= prev + 1e-12, `target rose again during exhale at ${ms} ms`);
    prev = v;
  }
  assert.equal(rising, false, 'the target must come back down within the cycle');
});

test('breath holds are honoured as their own stages when configured', () => {
  // 0.3 inhale + 0.1 hold + 0.5 exhale + 0.1 hold = 1.0, so all four stages are reachable.
  // (Holds are configurable here but hard-excluded from the programme for this subject --
  // see CLAUDE.md. This tests the timing arithmetic, not a protocol that will be offered.)
  const p = new Pacer({ rateBpm: 6, inhaleFraction: 0.3, holdAfterInhale: 0.1, holdAfterExhale: 0.1 });
  p.start(0);
  const stageAt = (sec) => p.state(sec * 1000).stage;
  assert.equal(stageAt(1), 'inhale');
  assert.equal(stageAt(3.5), 'hold-in');
  assert.equal(stageAt(5), 'exhale');
  assert.equal(stageAt(9.5), 'hold-out');
  assert.equal(stageAt(10), 'inhale');
  closeTo(p.state(3500).target, 1, 1e-12, 'held at the top');
  closeTo(p.state(9500).target, 0, 1e-12, 'held at the bottom');
});

// ======================================================================================
// cycleBoundaries
// ======================================================================================

test('cycleBoundaries tiles the interval with no gaps and no overlaps', () => {
  const p = new Pacer({ rateBpm: 6 }); // cycle 10 s
  const out = p.cycleBoundaries(0, 65);
  assert.ok(out.length >= 7, `only ${out.length} cycles for 65 s`);
  closeTo(out[0].start, 0, 1e-12);
  for (let i = 1; i < out.length; i++) {
    closeTo(out[i].start, out[i - 1].end, 1e-12, `cycle ${i} must start where ${i - 1} ended`);
    assert.equal(out[i].index, out[i - 1].index + 1, 'indices must be consecutive');
  }
  assert.ok(out[out.length - 1].end >= 65, 'the last cycle must reach the end of the interval');
  for (const c of out) closeTo(c.end - c.start, 10, 1e-12, 'every cycle is one cycleSec long');
});

test('cycleBoundaries from a non-zero start still tiles, anchored to the session clock', () => {
  // Cycles are absolute positions in the session, so a window starting mid-breath must get the
  // cycle that contains its start -- otherwise per-breath RSA amplitude would be sliced across
  // breaths rather than within them.
  const p = new Pacer({ rateBpm: 6 });
  const out = p.cycleBoundaries(23, 47);
  closeTo(out[0].start, 20, 1e-12, 'the cycle containing t=23 begins at 20');
  assert.equal(out[0].index, 2);
  for (let i = 1; i < out.length; i++) closeTo(out[i].start, out[i - 1].end, 1e-12);
  assert.ok(out[out.length - 1].end >= 47);
  // Every cycle returned must actually overlap [23, 47).
  for (const c of out) assert.ok(c.end > 23 && c.start < 47, `cycle ${JSON.stringify(c)} is outside`);
});

test('cycleBoundaries covers every instant of the requested interval exactly once', () => {
  const p = new Pacer({ rateBpm: 5.5 });
  const out = p.cycleBoundaries(13.7, 91.2);
  for (let t = 13.7; t < 91.2; t += 0.05) {
    const hits = out.filter((c) => t >= c.start && t < c.end);
    assert.equal(hits.length, 1, `t=${t.toFixed(2)} was covered ${hits.length} times`);
  }
});

test('cycleBoundaries over an interval shorter than one breath returns that one breath', () => {
  const p = new Pacer({ rateBpm: 6 });
  const out = p.cycleBoundaries(21, 22);
  assert.equal(out.length, 1);
  closeTo(out[0].start, 20, 1e-12);
  closeTo(out[0].end, 30, 1e-12);
});

test('cycleBoundaries returns nothing for an empty or inverted interval', () => {
  const p = new Pacer({ rateBpm: 6 });
  assert.deepEqual(p.cycleBoundaries(30, 30), []);
  assert.deepEqual(p.cycleBoundaries(40, 20), []);
});

test('cycleBoundaries agrees with cycleIndex about which breath a time belongs to', () => {
  const p = new Pacer({ rateBpm: 5.5 });
  p.start(0);
  const out = p.cycleBoundaries(0, 120);
  for (const c of out) {
    const mid = (c.start + c.end) / 2;
    assert.equal(p.cycleIndex(mid * 1000), c.index, `midpoint of cycle ${c.index}`);
  }
});
