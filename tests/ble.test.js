// Byte-level tests for the Heart Rate Measurement parser.
//
// This is the cheapest bug in the system to write and the most expensive to have. If the
// flags byte is misread, CorSense's Energy Expended field -- which carries a device status
// code, not kilojoules -- is consumed as an RR interval, and ONE garbage interval enters
// EVERY packet. Nothing crashes, nothing looks odd, the chart is smooth, and RMSSD is
// inflated forever. docs/plan.md section 5 calls it the worst kind of bug because it looks
// like stable data.
//
// Packets are built here byte by byte from the Bluetooth SIG layout, so the expected bytes
// come from the specification and not from the app. sim.js's toHeartRatePackets is used in
// exactly one test, and only as a convenience for producing bytes -- what those bytes must
// decode to is asserted against the intervals that went in, never against sim.js's opinion.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseHeartRateMeasurement,
  HEART_RATE_SERVICE, HEART_RATE_MEASUREMENT, BATTERY_SERVICE, BATTERY_LEVEL
} from '../app/js/ble.js';
import { toHeartRatePackets } from '../app/js/sim.js';

/** A DataView over exactly these bytes. */
const dv = (...bytes) => new DataView(new Uint8Array(bytes).buffer);
/** Little-endian uint16 as a byte pair, per the specification. */
const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
/** Milliseconds for a raw 1/1024-second field value. */
const raw = (ms) => u16(Math.round((ms * 1024) / 1000));

test('the standard UUIDs are the assigned numbers', () => {
  assert.equal(HEART_RATE_SERVICE, 0x180d);
  assert.equal(HEART_RATE_MEASUREMENT, 0x2a37);
  assert.equal(BATTERY_SERVICE, 0x180f);
  assert.equal(BATTERY_LEVEL, 0x2a19);
});

// ======================================================================================
// Heart rate field width
// ======================================================================================

test('uint8 heart rate, no optional fields', () => {
  const p = parseHeartRateMeasurement(dv(0x00, 62));
  assert.equal(p.ok, true);
  assert.equal(p.heartRate, 62);
  assert.equal(p.rrPresent, false);
  assert.deepEqual(p.rrIntervalsMs, []);
  assert.equal(p.energyExpended, null);
  assert.equal(p.trailingBytes, 0);
});

test('uint8 heart rate spans the full byte range', () => {
  assert.equal(parseHeartRateMeasurement(dv(0x00, 255)).heartRate, 255);
  assert.equal(parseHeartRateMeasurement(dv(0x00, 0)).heartRate, 0);
});

test('uint16 heart rate is read little-endian when bit 0 is set', () => {
  // 300 = 0x012C -> bytes 0x2C 0x01
  const p = parseHeartRateMeasurement(dv(0x01, 0x2c, 0x01));
  assert.equal(p.ok, true);
  assert.equal(p.heartRate, 300);
  assert.deepEqual(p.rrIntervalsMs, []);
});

test('the same two data bytes mean different things depending on bit 0', () => {
  // Proves the flag is actually consulted rather than the width being assumed.
  assert.equal(parseHeartRateMeasurement(dv(0x00, 0x40, 0x00)).heartRate, 0x40);
  assert.equal(parseHeartRateMeasurement(dv(0x01, 0x40, 0x01)).heartRate, 0x0140);
});

// ======================================================================================
// Sensor contact
// ======================================================================================

test('sensor contact is reported as supported and detected independently', () => {
  // bit 1 detected, bit 2 supported
  const none = parseHeartRateMeasurement(dv(0x00, 60));
  assert.equal(none.contactSupported, false);
  assert.equal(none.contactDetected, false);

  const supportedNotDetected = parseHeartRateMeasurement(dv(0x04, 60));
  assert.equal(supportedNotDetected.contactSupported, true);
  assert.equal(supportedNotDetected.contactDetected, false);

  const supportedAndDetected = parseHeartRateMeasurement(dv(0x06, 60));
  assert.equal(supportedAndDetected.contactSupported, true);
  assert.equal(supportedAndDetected.contactDetected, true);
});

// ======================================================================================
// RR intervals and the 1/1024 s unit
// ======================================================================================

test('RR intervals are absent unless bit 4 says otherwise', () => {
  // Trailing bytes present but the flag clear: they are NOT intervals and must be reported
  // as unconsumed rather than decoded on a guess.
  const p = parseHeartRateMeasurement(dv(0x00, 60, 0x00, 0x04));
  assert.equal(p.ok, true);
  assert.equal(p.rrPresent, false);
  assert.deepEqual(p.rrIntervalsMs, []);
  assert.equal(p.trailingBytes, 2);
});

test('RR intervals convert from 1/1024 s to milliseconds exactly', () => {
  // The unit is 1/1024 s, not 1/1000 s. Treating it as milliseconds would inflate every
  // interval by 2.4% and every reported RR by the same, silently.
  const cases = [
    [1024, 1000], // one second exactly -- the headline case
    [512, 500],
    [2048, 2000],
    [1, 1000 / 1024],
    [819, (819 * 1000) / 1024], // 799.8046875
    [1000, (1000 * 1000) / 1024], // 976.5625 -- NOT 1000
    [65535, (65535 * 1000) / 1024]
  ];
  for (const [rawValue, expectedMs] of cases) {
    const p = parseHeartRateMeasurement(dv(0x10, 60, ...u16(rawValue)));
    assert.equal(p.ok, true);
    assert.equal(p.rrIntervalsMs.length, 1);
    assert.equal(p.rrIntervalsMs[0], expectedMs, `raw ${rawValue}`);
  }
  // Spelled out: a raw 1000 must not decode to 1000 ms.
  const p = parseHeartRateMeasurement(dv(0x10, 60, ...u16(1000)));
  assert.notEqual(p.rrIntervalsMs[0], 1000);
});

test('several RR intervals in one packet are decoded in order', () => {
  const p = parseHeartRateMeasurement(dv(0x10, 60, ...raw(1000), ...raw(900), ...raw(1100)));
  assert.equal(p.ok, true);
  assert.equal(p.rrIntervalsMs.length, 3);
  assert.ok(p.rrIntervalsMs[0] > p.rrIntervalsMs[1], 'order preserved');
  assert.ok(p.rrIntervalsMs[2] > p.rrIntervalsMs[0], 'order preserved');
  assert.equal(p.trailingBytes, 0);
});

test('RR flag set with no interval bytes yields an empty list, not a fabricated one', () => {
  const p = parseHeartRateMeasurement(dv(0x10, 60));
  assert.equal(p.ok, true);
  assert.equal(p.rrPresent, true);
  assert.deepEqual(p.rrIntervalsMs, []);
});

// ======================================================================================
// THE CorSense case
// ======================================================================================

test('CorSense: the Energy Expended status code never reaches rrIntervalsMs', () => {
  // Flags 0x18 = energy expended present (bit 3) + RR present (bit 4), which is what
  // CorSense sends. The energy field carries an internal status code. If the parser skips
  // it, that code is decoded as the first RR interval of every single packet.
  const statusCode = 0x0102; // 258
  const p = parseHeartRateMeasurement(dv(0x18, 62, ...u16(statusCode), ...raw(1000)));

  assert.equal(p.ok, true);
  assert.equal(p.heartRate, 62);
  assert.equal(p.energyExpended, statusCode, 'the field must be consumed and kept separate');
  assert.equal(p.rrIntervalsMs.length, 1, 'exactly one interval was transmitted');
  assert.equal(p.rrIntervalsMs[0], 1000);
  assert.equal(p.trailingBytes, 0, 'every byte accounted for');

  // The specific garbage value the misparse would produce: 258 * 1000/1024 = 251.95 ms,
  // which is a plausible-looking number and inside no physiological range check that
  // wouldn't also reject real beats.
  const wouldBe = (statusCode * 1000) / 1024;
  assert.ok(
    !p.rrIntervalsMs.includes(wouldBe),
    `the status code leaked in as ${wouldBe} ms`
  );
  for (const v of p.rrIntervalsMs) {
    assert.ok(v > 300 && v < 2000, `interval ${v} ms is not physiological`);
  }
});

test('CorSense: the status code stays out across every packet shape it can arrive in', () => {
  // Multi-interval packets, 16-bit heart rate, and status codes that look like intervals.
  for (const statusCode of [0, 1, 0x0102, 900, 1024, 0xffff]) {
    for (const hr16 of [false, true]) {
      for (const intervals of [[1000], [980, 1010], [900, 1000, 1100, 950]]) {
        const flags = 0x18 | (hr16 ? 0x01 : 0x00);
        const bytes = [flags, ...(hr16 ? u16(62) : [62]), ...u16(statusCode)];
        for (const ms of intervals) bytes.push(...raw(ms));
        const p = parseHeartRateMeasurement(dv(...bytes));

        assert.equal(p.ok, true, `status=${statusCode} hr16=${hr16}`);
        assert.equal(p.energyExpended, statusCode);
        assert.equal(p.heartRate, 62);
        assert.equal(
          p.rrIntervalsMs.length,
          intervals.length,
          `status=${statusCode} hr16=${hr16} n=${intervals.length}: got ${p.rrIntervalsMs.length} intervals`
        );
        for (let i = 0; i < intervals.length; i++) {
          assert.ok(
            Math.abs(p.rrIntervalsMs[i] - intervals[i]) < 0.5,
            `interval ${i}: expected ~${intervals[i]}, got ${p.rrIntervalsMs[i]}`
          );
        }
        assert.equal(p.trailingBytes, 0);
      }
    }
  }
});

test('the energy field is consumed even when no RR intervals follow it', () => {
  const p = parseHeartRateMeasurement(dv(0x08, 60, ...u16(1234)));
  assert.equal(p.ok, true);
  assert.equal(p.energyExpended, 1234);
  assert.deepEqual(p.rrIntervalsMs, []);
  assert.equal(p.trailingBytes, 0);
});

test('with the energy bit clear, those two bytes ARE the first interval', () => {
  // The mirror image of the CorSense bug: over-consuming when the field is absent would
  // silently drop one real interval per packet.
  const p = parseHeartRateMeasurement(dv(0x10, 60, ...raw(1000), ...raw(900)));
  assert.equal(p.rrIntervalsMs.length, 2);
  assert.equal(p.rrIntervalsMs[0], 1000);
});

test('a CorSense-shaped byte stream round-trips the intervals that went into it', () => {
  // sim.js is used here ONLY to lay out bytes. The oracle is `intervals`, the array this
  // test wrote itself; sim.js is never asked what the answer should be.
  const intervals = [1000, 950, 1020, 880, 1100];
  const packets = toHeartRatePackets(intervals, { withEnergyField: true, perPacket: 1, statusCode: 0x0102 });
  assert.equal(packets.length, intervals.length);

  const decoded = [];
  for (const packet of packets) {
    const p = parseHeartRateMeasurement(packet);
    assert.equal(p.ok, true);
    assert.equal(p.energyExpended, 0x0102);
    assert.equal(p.rrIntervalsMs.length, 1, 'one interval in, one interval out');
    decoded.push(p.rrIntervalsMs[0]);
  }
  for (let i = 0; i < intervals.length; i++) {
    // 1/1024 s quantisation is the only permitted loss: half a tick is 0.49 ms.
    assert.ok(
      Math.abs(decoded[i] - intervals[i]) <= 0.5,
      `interval ${i}: put in ${intervals[i]}, got back ${decoded[i]}`
    );
  }
  // And the count is exactly right: no per-packet extra, which is the failure mode.
  assert.equal(decoded.length, intervals.length);
});

// ======================================================================================
// Malformed input
// ======================================================================================

test('missing or too-short packets are refused, not guessed at', () => {
  for (const bad of [null, undefined, dv(), dv(0x00)]) {
    const p = parseHeartRateMeasurement(bad);
    assert.equal(p.ok, false, `input ${bad ? bad.byteLength + ' bytes' : String(bad)}`);
    assert.match(p.reason, /too short/);
    assert.deepEqual(p.rrIntervalsMs, [], 'a refusal must still hand back an empty list');
  }
});

test('a truncated uint16 heart rate is refused', () => {
  const p = parseHeartRateMeasurement(dv(0x01, 0x2c));
  assert.equal(p.ok, false);
  assert.match(p.reason, /truncated heart rate/);
  assert.deepEqual(p.rrIntervalsMs, []);
});

test('a truncated energy field is refused rather than read past the end', () => {
  const p = parseHeartRateMeasurement(dv(0x08, 60, 0x11));
  assert.equal(p.ok, false);
  assert.match(p.reason, /truncated energy/);
  assert.deepEqual(p.rrIntervalsMs, []);
});

test('a truncated RR field is refused, because a misaligned packet is not partly usable', () => {
  // An odd number of bytes left where 16-bit intervals should be means the packet boundary
  // was lost. Whatever the parser could salvage before the stump may itself be misaligned,
  // and a wrong RR interval is worse than a dropped one -- this is the same class of failure
  // as the Energy Expended quirk. So the whole packet is refused and the caller logs a bad
  // packet, exactly as it does for a truncated energy field.
  const p = parseHeartRateMeasurement(dv(0x10, 60, ...raw(1000), 0x2c));
  assert.equal(p.ok, false, 'a dangling half-interval must not be silently discarded');
  assert.match(p.reason, /truncated RR/);
  assert.deepEqual(p.rrIntervalsMs, []);

  // Same for a single stray byte immediately after the heart rate.
  const q = parseHeartRateMeasurement(dv(0x10, 60, 0x2c));
  assert.equal(q.ok, false);
  assert.match(q.reason, /truncated RR/);
});

test('every well-formed flag combination parses with all bytes accounted for', () => {
  // Exhaustive over the five defined flag bits. `trailingBytes === 0` is the invariant that
  // proves the offsets add up: if any field were skipped or double-counted, bytes would be
  // left over or the packet would come back truncated.
  for (let flags = 0; flags < 32; flags++) {
    const hr16 = (flags & 0x01) !== 0;
    const energy = (flags & 0x08) !== 0;
    const rr = (flags & 0x10) !== 0;
    const bytes = [flags, ...(hr16 ? u16(500) : [70])];
    if (energy) bytes.push(...u16(0x0102));
    const intervals = rr ? [1000, 940] : [];
    for (const ms of intervals) bytes.push(...raw(ms));

    const p = parseHeartRateMeasurement(dv(...bytes));
    assert.equal(p.ok, true, `flags 0x${flags.toString(16)}`);
    assert.equal(p.flags, flags);
    assert.equal(p.heartRate, hr16 ? 500 : 70, `flags 0x${flags.toString(16)} heart rate`);
    assert.equal(p.energyExpended, energy ? 0x0102 : null, `flags 0x${flags.toString(16)} energy`);
    assert.equal(
      p.rrIntervalsMs.length,
      intervals.length,
      `flags 0x${flags.toString(16)}: expected ${intervals.length} intervals, got ${p.rrIntervalsMs.length}`
    );
    assert.equal(p.trailingBytes, 0, `flags 0x${flags.toString(16)}: unconsumed bytes`);
  }
});

test('reserved flag bits are ignored rather than shifting the layout', () => {
  // Bits 5-7 are reserved. A device setting one must not change where the fields are.
  const base = [0x18, 62, ...u16(0x0102), ...raw(1000)];
  const expected = parseHeartRateMeasurement(dv(...base));
  for (const extra of [0x20, 0x40, 0x80]) {
    const p = parseHeartRateMeasurement(dv(base[0] | extra, ...base.slice(1)));
    assert.equal(p.ok, true, `reserved bit 0x${extra.toString(16)}`);
    assert.equal(p.heartRate, expected.heartRate);
    assert.equal(p.energyExpended, expected.energyExpended);
    assert.deepEqual(p.rrIntervalsMs, expected.rrIntervalsMs);
  }
});

test('the parser is pure -- it does not mutate the DataView it was given', () => {
  const bytes = [0x18, 62, ...u16(0x0102), ...raw(1000)];
  const view = dv(...bytes);
  parseHeartRateMeasurement(view);
  parseHeartRateMeasurement(view);
  const after = [];
  for (let i = 0; i < view.byteLength; i++) after.push(view.getUint8(i));
  assert.deepEqual(after, bytes);
  // And repeated parses agree.
  assert.deepEqual(
    parseHeartRateMeasurement(view).rrIntervalsMs,
    parseHeartRateMeasurement(view).rrIntervalsMs
  );
});

test('parsing never throws, whatever bytes arrive', () => {
  // A malformed notification must produce a refusal the caller can log, never an exception
  // that kills the notification handler and silently ends the session.
  for (let len = 0; len <= 12; len++) {
    for (const fill of [0x00, 0x1f, 0xff]) {
      const bytes = new Array(len).fill(fill);
      const p = parseHeartRateMeasurement(dv(...bytes));
      assert.equal(typeof p.ok, 'boolean', `len=${len} fill=${fill}`);
      assert.ok(Array.isArray(p.rrIntervalsMs), `len=${len} fill=${fill}`);
      for (const v of p.rrIntervalsMs) {
        assert.ok(Number.isFinite(v) && v >= 0, `len=${len} fill=${fill} produced ${v}`);
      }
    }
  }
});
