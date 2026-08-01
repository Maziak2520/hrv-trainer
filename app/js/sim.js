// Synthetic RR generator.
//
// FOR DEVELOPMENT ONLY. This file is NOT evidence and must never be the ground truth in a
// validation test. It shares an author -- and therefore any misunderstanding -- with the
// analysis code, so a broken pipeline fed a synthetic sine produces a clean peak in the wrong
// place and a test asserting it passes. Correctness is established against analytic
// expectations and an independent implementation; see tests/ and docs/plan.md section 5.
//
// What it IS for: exercising the UI with no sensor attached, and generating inputs whose
// *qualitative* properties are known (an artifact was injected here, the breathing rate
// changed there) so behaviour can be inspected.

/** Deterministic PRNG, so a simulated session is reproducible from its seed. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  // Box-Muller
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Second-order resonant response, standing in for the baroreflex loop.
 *
 * Gain peaks at the resonance rate and the phase rolls from 0 through -90 degrees at resonance
 * towards -180. Present so that simulated sessions behave qualitatively like the real thing --
 * breathing near resonance produces the largest RSA -- not as a physiological model to trust.
 */
export function resonantResponse(fBreath, fRes, zeta = 0.25) {
  const r = fBreath / fRes;
  const reDen = 1 - r * r;
  const imDen = 2 * zeta * r;
  const gain = 1 / Math.hypot(reDen, imDen);
  const phase = -Math.atan2(imDen, reDen);
  return { gain, phase };
}

export const SIM_DEFAULTS = Object.freeze({
  durationSec: 300,
  meanHR: 62,
  breathingRateBpm: 5.5,
  resonanceRateBpm: 5.5,
  damping: 0.25,
  rsaAmplitudeMs: 90,      // amplitude at resonance, before the resonant gain is applied
  lfNoiseMs: 8,
  hfNoiseMs: 6,
  whiteNoiseMs: 4,
  pttAmplitudeMs: 0,       // set >0 to model the finger-PPG transit-time artifact
  missedBeatRate: 0,       // probability per beat
  extraBeatRate: 0,
  ectopicRate: 0,
  seed: 12345
});

/**
 * Generate a beat series.
 *
 * @returns {{rr:number[], t:number[], truth:object}} rr in ms, t in seconds
 */
export function simulateRR(options = {}) {
  const o = { ...SIM_DEFAULTS, ...options };
  const rand = mulberry32(o.seed);
  const meanRR = 60000 / o.meanHR;
  const fB = o.breathingRateBpm / 60;
  const fRes = o.resonanceRateBpm / 60;
  const { gain, phase } = resonantResponse(fB, fRes, o.damping);
  const amp = o.rsaAmplitudeMs * gain;

  // Slow LF wandering, as a pair of incommensurate low-frequency tones rather than filtered
  // noise, so it stays reproducible and its frequency content is known.
  const lfPhase1 = rand() * 2 * Math.PI;
  const lfPhase2 = rand() * 2 * Math.PI;

  const rr = [];
  const t = [];
  let tSec = 0;
  let prevPtt = 0;

  while (tSec < o.durationSec) {
    const rsa = amp * Math.sin(2 * Math.PI * fB * tSec + phase);
    const lf = o.lfNoiseMs * (Math.sin(2 * Math.PI * 0.031 * tSec + lfPhase1) + 0.7 * Math.sin(2 * Math.PI * 0.017 * tSec + lfPhase2));
    const hf = o.hfNoiseMs * Math.sin(2 * Math.PI * 0.25 * tSec);
    const white = o.whiteNoiseMs * gaussian(rand);

    let interval = meanRR + rsa + lf + hf + white;

    // Finger-PPG artifact: the measured interval carries the CHANGE in pulse transit time,
    // which is respiration-modulated. Being a difference, it enters as a derivative -- larger
    // at higher breathing frequencies and about 90 degrees out of phase with the true RSA.
    if (o.pttAmplitudeMs > 0) {
      const ptt = o.pttAmplitudeMs * Math.sin(2 * Math.PI * fB * tSec);
      interval += ptt - prevPtt;
      prevPtt = ptt;
    }

    interval = Math.max(250, interval);
    const roll = rand();

    if (roll < o.missedBeatRate) {
      // A beat the sensor failed to see: two true intervals merge into one long one.
      const nextRsa = amp * Math.sin(2 * Math.PI * fB * (tSec + interval / 1000) + phase);
      const merged = interval + meanRR + nextRsa;
      tSec += merged / 1000;
      rr.push(merged);
      t.push(tSec);
      continue;
    }
    if (roll < o.missedBeatRate + o.extraBeatRate) {
      // A spurious detection: one interval splits into two short ones.
      const split = interval * (0.35 + 0.3 * rand());
      tSec += split / 1000;
      rr.push(split); t.push(tSec);
      tSec += (interval - split) / 1000;
      rr.push(interval - split); t.push(tSec);
      continue;
    }
    if (roll < o.missedBeatRate + o.extraBeatRate + o.ectopicRate) {
      // Premature beat followed by a compensatory pause.
      const early = interval * 0.62;
      const pause = interval * 1.42;
      tSec += early / 1000; rr.push(early); t.push(tSec);
      tSec += pause / 1000; rr.push(pause); t.push(tSec);
      continue;
    }

    tSec += interval / 1000;
    rr.push(interval);
    t.push(tSec);
  }

  return {
    rr,
    t,
    truth: {
      meanRR,
      breathingFreqHz: fB,
      breathingRateBpm: o.breathingRateBpm,
      rsaAmplitudeMs: amp,
      resonantGain: gain,
      resonantPhaseRad: phase,
      options: o
    }
  };
}

/**
 * Pack intervals into Heart Rate Measurement packets shaped the way CorSense sends them,
 * including a status code in the Energy Expended field. Used to test the parser against the
 * exact byte layout that would otherwise inject one garbage interval per packet.
 *
 * @param {number[]} intervalsMs
 * @param {{withEnergyField?:boolean, hr16?:boolean, perPacket?:number, statusCode?:number}} opts
 * @returns {DataView[]}
 */
export function toHeartRatePackets(intervalsMs, opts = {}) {
  const { withEnergyField = true, hr16 = false, perPacket = 1, statusCode = 0x0102 } = opts;
  const packets = [];
  for (let i = 0; i < intervalsMs.length; i += perPacket) {
    const chunk = intervalsMs.slice(i, i + perPacket);
    const hr = Math.round(60000 / (chunk[0] || 1000));
    let flags = 0x10;                       // RR present
    if (hr16) flags |= 0x01;
    if (withEnergyField) flags |= 0x08;
    const size = 1 + (hr16 ? 2 : 1) + (withEnergyField ? 2 : 0) + chunk.length * 2;
    const buf = new ArrayBuffer(size);
    const dv = new DataView(buf);
    let off = 0;
    dv.setUint8(off++, flags);
    if (hr16) { dv.setUint16(off, hr, true); off += 2; }
    else { dv.setUint8(off++, Math.min(255, hr)); }
    if (withEnergyField) { dv.setUint16(off, statusCode, true); off += 2; }
    for (const ms of chunk) {
      dv.setUint16(off, Math.round((ms * 1024) / 1000), true);
      off += 2;
    }
    packets.push(dv);
  }
  return packets;
}

/**
 * Feed a simulated session into a callback at wall-clock speed (or faster), so the UI can be
 * driven with no sensor. Returns a stop function.
 */
export function playSimulation(onPacket, options = {}) {
  const { speed = 1, ...simOpts } = options;
  const { rr } = simulateRR(simOpts);
  let i = 0;
  let cancelled = false;
  const step = () => {
    if (cancelled || i >= rr.length) return;
    const interval = rr[i];
    onPacket({ intervalsMs: [interval], heartRate: Math.round(60000 / interval), receivedAt: performance.now() });
    i++;
    setTimeout(step, interval / speed);
  };
  setTimeout(step, 0);
  return () => { cancelled = true; };
}
