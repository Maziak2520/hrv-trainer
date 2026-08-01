// Regression tests for the session recorder and the pacer.
//
// Every case here is a bug that shipped and was found by running the app, not by reasoning about
// it. Inputs are built analytically rather than taken from sim.js -- see tests/reference for why
// the simulator is never an oracle.

import test from 'node:test';
import assert from 'node:assert/strict';

import { Pacer } from '../app/js/pacer.js';
import { SessionRecorder, PROTOCOLS } from '../app/js/session.js';
import { rsaAmplitudeByCycle } from '../app/js/hrv.js';
import { OK, MISSED } from '../app/js/rr.js';

/** Deterministic beats with a known respiratory swing. No simulator involved. */
function beats({ meanRR = 970, amplitudeMs = 110, rateBpm = 5.5, durationSec = 240 } = {}) {
  const f = rateBpm / 60;
  const out = [];
  let t = 0;
  while (t < durationSec) {
    const rr = meanRR + amplitudeMs * Math.sin(2 * Math.PI * f * t);
    out.push(rr);
    t += rr / 1000;
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Pacer.setRate
// ---------------------------------------------------------------------------------------

test('setRate keeps the whole-cycle count, not just the position inside the cycle', () => {
  // The bug: setRate rebased elapsed time to the position WITHIN the current cycle and threw
  // the cycle count away, so cycleIndex dropped to 0. The recorder emits a completed breath
  // only when that index rises, so per-breath amplitude went silent for a whole stage after
  // every rate change -- i.e. every stage of the resonance assessment.
  const p = new Pacer({ rateBpm: 6.0, inhaleFraction: 0.4 });
  p.start(0);

  const beforeMs = 10 * p.cycleSec * 1000 + 3000;   // ten whole breaths plus a bit
  const idxBefore = p.cycleIndex(beforeMs);
  const posBefore = p.cyclePosition(beforeMs);
  assert.equal(idxBefore, 10);

  p.setRate(5.0, beforeMs);

  assert.equal(p.cycleIndex(beforeMs), idxBefore, 'cycle index must not reset');
  assert.ok(Math.abs(p.cyclePosition(beforeMs) - posBefore) < 1e-9, 'position within the breath must be preserved');
  assert.equal(p.rateBpm, 5.0);

  // And it must keep counting upwards from there rather than restarting.
  const later = beforeMs + 2 * p.cycleSec * 1000;
  assert.equal(p.cycleIndex(later), idxBefore + 2);
});

test('setRate is continuous across a whole sweep of rates', () => {
  const p = new Pacer({ rateBpm: 6.5, inhaleFraction: 0.4 });
  p.start(0);
  let now = 0;
  let lastIndex = 0;
  for (const rate of [6.0, 5.5, 5.0, 4.5, 4.0]) {
    now += 180_000;                       // a three-minute stage
    const idx = p.cycleIndex(now);
    const pos = p.cyclePosition(now);
    assert.ok(idx >= lastIndex, `cycle index went backwards at ${rate}/min: ${idx} < ${lastIndex}`);
    p.setRate(rate, now);
    assert.equal(p.cycleIndex(now), idx, `index jumped when switching to ${rate}/min`);
    assert.ok(Math.abs(p.cyclePosition(now) - pos) < 1e-9, `phase jumped when switching to ${rate}/min`);
    lastIndex = idx;
  }
});

test('setRate while paused preserves the count too', () => {
  const p = new Pacer({ rateBpm: 6.0 });
  p.start(0);
  const at = 5 * p.cycleSec * 1000 + 1000;
  p.pause(at);
  const idx = p.cycleIndex(at);
  p.setRate(5.0, at);
  assert.equal(p.cycleIndex(at), idx);
});

// ---------------------------------------------------------------------------------------
// Per-breath amplitude, grouped by the pacer's own label
// ---------------------------------------------------------------------------------------

test('rsaAmplitudeByCycle groups by the recorded cycle and needs four clean beats', () => {
  const rr = [1000, 900, 1100, 950, 1050, 1000, 800, 1200];
  const flags = rr.map(() => OK);
  const cycle = [0, 0, 0, 0, 1, 1, 1, 1];
  const all = rsaAmplitudeByCycle(rr, flags, cycle);
  assert.equal(all.cyclesUsed, 2);
  // Cycle 0 spans 900..1100 ms -> 66.67..54.55 bpm
  assert.ok(Math.abs(all.perCycle[0].amplitude - (60000 / 900 - 60000 / 1100)) < 1e-9);

  // One cycle only.
  assert.equal(rsaAmplitudeByCycle(rr, flags, cycle, 1).cyclesUsed, 1);

  // Three clean beats is not enough to claim a peak and a trough.
  const thin = rsaAmplitudeByCycle(rr, [OK, OK, OK, MISSED, OK, OK, OK, OK], cycle, 0);
  assert.equal(thin.cyclesUsed, 0);

  // Unpaced beats carry NaN and are simply not grouped.
  assert.equal(rsaAmplitudeByCycle(rr, flags, rr.map(() => NaN)).cyclesUsed, 0);
});

test('per-breath amplitude keeps firing after a rate change', () => {
  // The other half of the same bug. The cycle span used to be derived from pacer-elapsed time
  // and compared against the beat clock -- two clocks with different origins -- so for later
  // stages the span contained no beats and the event silently stopped.
  let clock = 0;
  const rec = new SessionRecorder({
    protocol: PROTOCOLS['rf-assessment'],
    now: () => clock,
    startedAtDate: new Date('2026-07-31T08:00:00'),
    simulated: true
  });

  const seen = [];
  rec.addEventListener('cycle', (e) => seen.push({ ...e.detail, rate: rec.pacer.rateBpm }));
  rec.start();

  const feed = (rateBpm, seconds) => {
    for (const rr of beats({ rateBpm, durationSec: seconds })) {
      clock += rr;
      rec.acceptPacket({ intervalsMs: [rr] });
      rec.tick();
    }
  };

  feed(6.5, 200);
  const afterFirst = seen.length;
  assert.ok(afterFirst > 10, `expected breaths in the first stage, got ${afterFirst}`);

  // Advance to the next stage, exactly as the assessment does.
  rec.advanceStage();
  assert.equal(rec.pacer.rateBpm, 6.0);
  feed(6.0, 200);

  const inSecondStage = seen.length - afterFirst;
  assert.ok(inSecondStage > 10, `per-breath amplitude went silent after the rate change: ${inSecondStage} breaths`);

  // Third stage too, so this is not an off-by-one that survives exactly one change.
  const beforeThird = seen.length;
  rec.advanceStage();
  feed(5.5, 200);
  assert.ok(seen.length - beforeThird > 10, 'silent in the third stage');

  // Cycle indices must be strictly increasing across the whole session.
  for (let i = 1; i < seen.length; i++) {
    assert.ok(seen[i].index > seen[i - 1].index,
      `cycle index not increasing at ${i}: ${seen[i - 1].index} -> ${seen[i].index}`);
  }
  // And the amplitudes must be physiological, not artefacts of the grouping.
  for (const c of seen) assert.ok(c.amplitude > 0 && c.amplitude < 100, `implausible amplitude ${c.amplitude}`);
});

// ---------------------------------------------------------------------------------------
// Stall recovery
// ---------------------------------------------------------------------------------------

test('a stalled recorder recovers on the next beat, a paused one stays paused', () => {
  // The bug: markStalled() paused the recorder, and acceptPacket dropped packets while not
  // running -- so the very beats that would clear the stall were thrown away and the session
  // could never restart itself.
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'paced-daily', now: () => clock });
  rec.start();

  clock += 1000;
  rec.acceptPacket({ intervalsMs: [1000] });
  assert.equal(rec.stream.length, 1);

  rec.markStalled();
  assert.equal(rec.stalled, true);
  assert.equal(rec.running, false);

  clock += 1000;
  rec.acceptPacket({ intervalsMs: [980] });
  assert.equal(rec.stalled, false, 'beats returning must clear the stall');
  assert.equal(rec.running, true, 'and resume the session');
  assert.equal(rec.stream.length, 2, 'and the beat must be kept, not dropped');

  // A deliberate pause is different: nothing is measured while the user has stepped away.
  rec.pause('user pressed pause');
  clock += 1000;
  rec.acceptPacket({ intervalsMs: [990] });
  assert.equal(rec.stream.length, 2, 'a deliberate pause must still drop beats');
  assert.equal(rec.running, false);
});

// ---------------------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------------------

test('a simulated session is marked as such and never claims to be the sensor', () => {
  // Otherwise synthetic beats are indistinguishable from a measurement in sessions.csv, and
  // the standing rule for this record is that devices are never mixed in one trend.
  let clock = 0;
  const run = (opts) => {
    clock = 0;
    const rec = new SessionRecorder({ protocol: 'paced-daily', now: () => clock, ...opts });
    rec.start();
    for (const rr of beats({ durationSec: 120 })) {
      clock += rr;
      rec.acceptPacket({ intervalsMs: [rr] });
      rec.tick();
    }
    return rec.finish().row;
  };

  const sim = run({ simulated: true, device: 'CorSense' });
  assert.equal(sim.simulated, 'yes');
  assert.equal(sim.device, 'simulator', 'a simulated session must not be filed under the sensor name');

  const real = run({ simulated: false, device: 'CorSense' });
  assert.equal(real.simulated, '');
  assert.equal(real.device, 'CorSense');
});

test('the beats payload carries the pacer cycle so amplitude is recomputable offline', () => {
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'paced-daily', now: () => clock });
  rec.start();
  for (const rr of beats({ durationSec: 120 })) {
    clock += rr;
    rec.acceptPacket({ intervalsMs: [rr] });
    rec.tick();
  }
  const { beats: payload, row } = rec.finish();
  assert.equal(payload.pacerCycle.length, payload.rr.length);
  assert.ok(payload.pacerCycle.every(Number.isFinite), 'every beat of a paced session has a cycle');

  // The stored summary must match what the raw beats reproduce.
  const recomputed = rsaAmplitudeByCycle(payload.rr, payload.flags, payload.pacerCycle);
  assert.ok(Math.abs(recomputed.meanAmplitude - Number(row.rsa_amplitude_mean)) < 1.0,
    `summary ${row.rsa_amplitude_mean} vs recomputed ${recomputed.meanAmplitude.toFixed(1)}`);
});

// ---------------------------------------------------------------------------------------
// Cleared protocols: the orthostatic transition is the measurement
// ---------------------------------------------------------------------------------------

test('the two doctor-worthy protocols still carry their cautions', () => {
  // These are the protocols most worth clearing with a doctor first. Whatever anyone has agreed,
  // the mechanics remain: standing carries a fall risk, and a beta-blocker makes the orthostatic
  // result meaningless. Neither of those is a permission question, so neither may be dropped.
  for (const id of ['orthostatic', 'post-exercise']) {
    const p = PROTOCOLS[id];
    assert.ok(p.safety && p.safety.length > 40, `${id} must carry a practical safety note`);
    assert.ok(p.medicationNote, `${id} must say what invalidates or limits the result`);
    assert.ok(p.coach, `${id} needs instructions to be runnable at all`);
  }
  assert.match(PROTOCOLS.orthostatic.safety, /light-headed|fall/i);
  assert.match(PROTOCOLS.orthostatic.medicationNote, /beta-blocker/i);
});

test('the orthostatic test cannot be finished without recording the stand', () => {
  // Ten minutes of beats with no transition is not a test. Better to block than to store a row
  // whose hr_rise column is silently blank forever.
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'orthostatic', now: () => clock });
  rec.start();
  assert.deepEqual(rec.missingMarks().map((m) => m.id), ['stand']);

  rec.mark('stand');
  assert.deepEqual(rec.missingMarks(), []);
  // Marking twice must not create a second transition.
  assert.equal(rec.mark('stand'), null);
  assert.equal(rec.marks.length, 1);
});

test('a mark is stored against the beat clock, not only elapsed time', () => {
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'orthostatic', now: () => clock });
  rec.start();
  for (const rr of beats({ durationSec: 60, rateBpm: 6 })) {
    clock += rr;
    rec.acceptPacket({ intervalsMs: [rr] });
  }
  const m = rec.mark('stand');
  // The two clocks have different origins, and comparing them is what silently broke per-breath
  // amplitude once already. Both are recorded so the analysis never has to guess.
  assert.ok(m.atBeatSec > 55 && m.atBeatSec < 65, `beat clock looks wrong: ${m.atBeatSec}`);
  assert.ok(m.beatIndex > 50);
});

test('standing shows up as a heart-rate rise and an RMSSD drop across the mark', () => {
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'orthostatic', now: () => clock });
  rec.start();

  // Supine: slow, with a big respiratory swing. Standing: faster, and much less variable — the
  // real physiological signature of the test.
  const feed = (opts) => {
    for (const rr of beats(opts)) { clock += rr; rec.acceptPacket({ intervalsMs: [rr] }); }
  };
  feed({ meanRR: 1000, amplitudeMs: 90, durationSec: 200 });
  rec.mark('stand');
  feed({ meanRR: 750, amplitudeMs: 15, durationSec: 200 });

  const { row, detail } = rec.finish();
  assert.ok(detail.phases.before && detail.phases.after, 'both phases must be measurable');
  assert.ok(Number(row.hr_rise) > 10, `expected a clear rise, got ${row.hr_rise}`);
  assert.ok(Number(row.hr_after) > Number(row.hr_before));
  assert.ok(Number(row.rmssd_before) > Number(row.rmssd_after), 'RMSSD should fall on standing');
  assert.ok(Number(row.stand_at_sec) > 190, 'the transition time must be recorded');

  // The first 30 s after standing is a transient and is excluded, so "after" reflects the new
  // steady state rather than how briskly he got up.
  assert.equal(detail.phases.settleSec, 30);
});

test('these columns stay blank on every other protocol rather than reading zero', () => {
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'paced-daily', now: () => clock });
  rec.start();
  for (const rr of beats({ durationSec: 120 })) { clock += rr; rec.acceptPacket({ intervalsMs: [rr] }); rec.tick(); }
  const { row } = rec.finish();
  for (const c of ['stand_at_sec', 'hr_before', 'hr_after', 'hr_rise', 'rmssd_before', 'rmssd_after']) {
    assert.equal(row[c], '', `${c} must be blank, not zero, on a protocol with no transition`);
  }
});

test('too few beats in a phase yields no number rather than a bad one', () => {
  let clock = 0;
  const rec = new SessionRecorder({ protocol: 'orthostatic', now: () => clock });
  rec.start();
  for (const rr of beats({ durationSec: 12 })) { clock += rr; rec.acceptPacket({ intervalsMs: [rr] }); }
  rec.mark('stand');
  for (const rr of beats({ durationSec: 12 })) { clock += rr; rec.acceptPacket({ intervalsMs: [rr] }); }
  const { row, detail } = rec.finish();
  assert.equal(detail.phases.before, null, 'a dozen beats cannot describe a phase');
  assert.equal(row.hr_rise, '');
});
