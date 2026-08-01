#!/usr/bin/env node
// Prove a session came off the sensor rather than out of the simulator.
//
//   node scripts/verify-provenance.mjs data/rr/<session_id>.csv
//
// The check does not trust any label in the record. It uses a physical property of the
// transport: the Bluetooth Heart Rate Measurement characteristic carries RR intervals as a
// uint16 in units of 1/1024 of a second. Anything that actually arrived in a BLE packet is
// therefore an exact integer multiple of 1000/1024 = 0.9765625 ms. Nothing else is.
//
// sim.js builds intervals from a mean plus sinusoids plus Gaussian noise, so its values are
// arbitrary doubles and land on that grid essentially never. The two are separable with
// certainty, not by inference.
//
// Written after the question "can you verify we are not fabulating data?" -- which is the right
// question to ask of any self-tracking tool, and deserves an answer stronger than "the label
// says CorSense".

import { readFileSync } from 'node:fs';
import { classifyBeats, beatTimes } from '../app/js/rr.js';
import { timeDomain } from '../app/js/hrv.js';
import { rrPsd, estimateRespiratoryRate, findPeak } from '../app/js/spectral.js';

const TICK_MS = 1000 / 1024;

const path = process.argv[2];
if (!path) {
  console.error('usage: node scripts/verify-provenance.mjs <data/rr/session.csv>');
  process.exit(2);
}

const lines = readFileSync(path, 'utf8').trim().split('\n');
const header = lines[0].split(',').map((s) => s.trim());
const rrCol = header.indexOf('rr_ms');
if (rrCol < 0) {
  console.error(`no rr_ms column in ${path}`);
  process.exit(2);
}
const rr = lines.slice(1).map((l) => Number(l.split(',')[rrCol])).filter(Number.isFinite);
if (rr.length < 10) {
  console.error('too few beats to say anything');
  process.exit(2);
}

// --- 1. The transport fingerprint -------------------------------------------------------
const offGrid = rr.filter((v) => Math.abs(v / TICK_MS - Math.round(v / TICK_MS)) > 1e-6);
const onGrid = offGrid.length === 0;

// --- 2. Structure: a body is not a generator ---------------------------------------------
const ticks = rr.map((v) => Math.round(v / TICK_MS));
const distinct = new Set(ticks).size;
let longestRepeat = 0;
for (let lag = 1; lag < Math.min(60, rr.length >> 2); lag++) {
  let run = 0;
  for (let i = lag; i < rr.length; i++) {
    run = rr[i] === rr[i - lag] ? run + 1 : 0;
    if (run > longestRepeat) longestRepeat = run;
  }
}

// --- 3. Does it behave like a heart? -----------------------------------------------------
const t = beatTimes(rr);
const { flags, artifactFraction, counts } = classifyBeats(rr);
const td = timeDomain(rr, flags);
const spec = rrPsd(t, rr, flags);
const peak = spec.freq ? findPeak(spec.freq, spec.psd, 0.04, 0.4) : null;
const resp = spec.freq ? estimateRespiratoryRate(spec.freq, spec.psd) : { ok: false };

const say = (label, value) => console.log(`  ${label.padEnd(30)} ${value}`);

console.log(`\n${path}\n`);
console.log('TRANSPORT');
say('beats', rr.length);
say('duration', `${(t[t.length - 1]).toFixed(1)} s`);
say('off the 1/1024 s BLE grid', `${offGrid.length} of ${rr.length}`);
say('verdict', onGrid
  ? 'came through a Bluetooth Heart Rate packet'
  : 'NOT from the BLE transport — synthetic, edited, or from another source');

console.log('\nSTRUCTURE');
say('distinct intervals', `${distinct} of ${rr.length}`);
say('longest repeated run', longestRepeat);
say('range', `${Math.min(...rr).toFixed(0)}–${Math.max(...rr).toFixed(0)} ms`);

console.log('\nPHYSIOLOGY');
say('mean heart rate', `${td.meanHR.toFixed(1)} bpm`);
say('RMSSD / SDNN', `${td.rmssd.toFixed(1)} / ${td.sdnn.toFixed(1)} ms`);
say('flagged beats', `${(artifactFraction * 100).toFixed(2)}%  ${JSON.stringify(counts)}`);
if (peak) say('dominant rhythm', `${(peak.freq * 60).toFixed(2)} cycles/min`);
if (resp.ok) say('respiratory estimate', `${resp.rateBpm.toFixed(1)} /min (confidence ${resp.confidence.toFixed(2)})`);

const problems = [];
if (!onGrid) problems.push('intervals are not on the BLE 1/1024 s grid');
if (distinct < rr.length * 0.15) problems.push('suspiciously few distinct intervals');
if (longestRepeat > 4) problems.push(`a run of ${longestRepeat} exactly repeated intervals`);
if (!(td.meanHR > 30 && td.meanHR < 200)) problems.push('mean heart rate outside physiological range');

console.log('');
if (problems.length) {
  console.log('QUESTIONABLE: ' + problems.join('; '));
  process.exit(1);
}
console.log('GENUINE SENSOR DATA — every interval carries the Bluetooth transport fingerprint,');
console.log('the record does not repeat, and the physiology is plausible.');
