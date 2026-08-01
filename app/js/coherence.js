// The coherence index, and an honest account of how locked the heart rhythm is to the pacer.
//
// Two things this file deliberately does NOT do, both on cross-model review:
//
//  1. It does not coach breathing rate from phase. The app knows the pacer target, not what
//     the user actually breathed, so a phase angle measured against the pacer is only a phase
//     angle against respiration if the user was following it -- which is the very thing that
//     cannot be verified without a respiration belt. Worse, the direction of the classic
//     "leading means breathe faster" rule depends on a sign convention (lung volume versus
//     airflow differ by a quarter cycle) that cannot be pinned down without that signal. A
//     confidently wrong instruction would push the user away from resonance.
//  2. It does not report a phase lag as a coachable quantity. What it reports instead is
//     phase-locking value: how *consistent* the relationship is, which needs no sign
//     convention and is meaningful on its own. It doubles as a compliance check -- a user
//     ignoring the pacer cannot produce a high PLV at the pacer frequency.
//
// Resonance frequency is therefore determined from amplitude and spectral power, which have
// no sign ambiguity, plus the user's own reported comfort.

import { bandPower, findPeak, goertzelPhase, wrapAngle, detrendLinear } from './dsp.js';
import { COHERENCE, ANALYSIS_VERSION } from './config.js';
import { rrPsd, resampleRR } from './spectral.js';
import { OK } from './rr.js';

/**
 * Coherence ratio from a precomputed PSD.
 *
 * ratio = P_peak / (P_total - P_peak), following the published HeartMath formula. Both bands
 * are fixed in config.js: the denominator's bandwidth changes the score as much as the
 * physiology does, so leaving it unstated would make the number meaningless.
 */
export function coherenceFromPsd(freq, psd, { spanSec, opts = {} } = {}) {
  const cfg = { ...COHERENCE, ...opts };
  const peak = findPeak(freq, psd, cfg.peakSearchBand[0], cfg.peakSearchBand[1]);
  if (!peak) return { ok: false, reason: 'no peak in search band' };

  // Integration half-width matched to the analysis window's own main lobe, so the score
  // does not depend on where the peak falls between bins. See config.js.
  const halfWidth = cfg.peakBandMainLobeBins / (spanSec || cfg.windowSec);

  const peakPower = bandPower(freq, psd, peak.freq - halfWidth, peak.freq + halfWidth);
  const totalPower = bandPower(freq, psd, cfg.totalBand[0], cfg.totalBand[1]);
  const rest = totalPower - peakPower;

  // The peak band can slightly exceed the total band's integral through interpolation at the
  // edges; treat that as maximal concentration rather than emitting a negative denominator.
  const ratio = rest > 0 ? peakPower / rest : cfg.scoreRatioAtTen;

  return {
    ok: true,
    ratio,
    score: ratioToScore(ratio, cfg),
    peakFreqHz: peak.freq,
    peakRateBpm: peak.freq * 60,
    peakPower,
    totalPower,
    integrationHalfWidthHz: halfWidth
  };
}

/** Ratio -> 0..10, logarithmic because the ratio spans two orders of magnitude. */
export function ratioToScore(ratio, cfg = COHERENCE) {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  const s = 10 * Math.log10(1 + ratio) / Math.log10(1 + cfg.scoreRatioAtTen);
  return Math.max(0, Math.min(10, s));
}

/**
 * Full coherence computation for one window of beats.
 *
 * @param {{t:number[], rr:number[], flags:string[], pacerPhase:number[]}} win
 * @param {{pacerRateBpm?:number}} ctx
 */
export function computeCoherence(win, ctx = {}, opts = {}) {
  const cfg = { ...COHERENCE, ...opts };
  const spec = rrPsd(win.t, win.rr, win.flags, cfg);
  if (!spec.freq) {
    return { ok: false, reason: spec.reason ?? 'no spectrum', analysisVersion: ANALYSIS_VERSION };
  }

  const coh = coherenceFromPsd(spec.freq, spec.psd, { spanSec: spec.spanSec, opts: cfg });
  const lock = ctx.pacerRateBpm
    ? phaseLock(win, ctx.pacerRateBpm, cfg)
    : { ok: false, reason: 'not paced' };

  // Where the peak landed relative to the pace. The index itself does not care what rate you
  // breathe at -- only that the spectrum is concentrated somewhere in 0.04-0.26 Hz -- so
  // without this check a high score can mean "breathing fast, very regularly", which is the
  // opposite of the exercise. Reported separately rather than folded into the score, so the
  // stored number keeps one fixed definition.
  const onPace = ctx.pacerRateBpm && coh.ok
    ? {
      ok: Math.abs(coh.peakRateBpm - ctx.pacerRateBpm) <= cfg.onPaceToleranceBpm,
      offByBpm: coh.peakRateBpm - ctx.pacerRateBpm,
      pacerRateBpm: ctx.pacerRateBpm
    }
    : null;

  return {
    ok: spec.ok && coh.ok,
    reason: spec.ok ? coh.reason ?? null : spec.reason,
    onPace,
    warn: spec.warn,
    analysisVersion: ANALYSIS_VERSION,
    ...coh,
    spanSec: spec.spanSec,
    trueResolutionHz: spec.trueResolutionHz,
    artifactFraction: spec.artifactFraction,
    maxGapSec: spec.maxGapSec,
    repairedForSpectral: spec.repairedForSpectral,
    lock
  };
}

/**
 * Phase-locking value between the heart-rate oscillation and the pacer, at the pacer frequency.
 *
 * The window is split into overlapping sub-windows of about two breath cycles each; in every
 * one, the phase of the RR oscillation at the pacer frequency is compared with the phase of
 * the pacer itself, and the consistency of that difference across sub-windows is the PLV.
 * PLV near 1 means the heart is oscillating in a fixed relationship to the breath, whatever
 * that relationship is. Near 0 means the two are unrelated -- most likely the user is not
 * following the pacer, or the signal is too noisy to tell.
 *
 * Deliberately reports no coachable lag. See the note at the top of this file.
 */
export function phaseLock(win, pacerRateBpm, opts = {}) {
  const cfg = { ...COHERENCE, ...opts };
  const f0 = pacerRateBpm / 60;
  const rs = resampleRR(win.t, win.rr, win.flags, { fs: cfg.resampleHz });
  if (!rs.ok) return { ok: false, reason: rs.reason };

  const cycleSec = 1 / f0;
  const subSec = 2 * cycleSec;
  const stepSec = cycleSec / 2;
  const nSub = Math.floor((rs.spanSec - subSec) / stepSec) + 1;
  if (nSub < 3) return { ok: false, reason: 'window too short for a lock estimate' };

  // The pacer's own phase, sampled on the same grid. Where a beat carried a recorded pacer
  // phase we could use it directly, but reconstructing from the known rate keeps this
  // function pure and testable, and the two agree whenever the pacer ran continuously.
  const pacerPhaseAt = (tSec) => 2 * Math.PI * f0 * (tSec - rs.t0) + (ctxPhaseOffset(win) ?? 0);

  let sumRe = 0, sumIm = 0, used = 0;
  const nPerSub = Math.round(subSec * rs.fs);
  for (let s = 0; s < nSub; s++) {
    const i0 = Math.round(s * stepSec * rs.fs);
    if (i0 + nPerSub > rs.x.length) break;
    const seg = detrendLinear(rs.x.subarray(i0, i0 + nPerSub));
    const g = goertzelPhase(seg, rs.fs, f0, { window: cfg.windowFn });
    if (!(g.amplitude > 0)) continue;
    const tSeg = rs.t0 + i0 / rs.fs;
    const d = wrapAngle(g.phase - pacerPhaseAt(tSeg));
    sumRe += Math.cos(d);
    sumIm += Math.sin(d);
    used++;
  }
  if (used < 3) return { ok: false, reason: 'too few usable sub-windows' };

  const plv = Math.hypot(sumRe, sumIm) / used;
  return {
    ok: true,
    plv,
    subWindows: used,
    // Reported for the record and for offline analysis only. Not surfaced as advice.
    meanPhaseDiffRad: Math.atan2(sumIm, sumRe),
    pacerRateBpm,
    following: plv >= 0.6
  };
}

function ctxPhaseOffset(win) {
  // Anchor to the pacer phase recorded at the first clean beat, when available, so the
  // phase difference is referenced to the real pacer and not an arbitrary zero.
  if (!win.pacerPhase) return 0;
  for (let i = 0; i < win.pacerPhase.length; i++) {
    if (win.flags && win.flags[i] !== OK) continue;
    if (Number.isFinite(win.pacerPhase[i])) return win.pacerPhase[i];
  }
  return 0;
}
