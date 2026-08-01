// RR interval series -> power spectral density, with explicit quality gating.
//
// The spectral path is where a plausible-looking number is easiest to fabricate. Deleting
// artifact beats and interpolating across them IS repair, whatever the time-domain path
// calls it, so it is labelled `repairedForSpectral` and gated on both the artifact fraction
// and the longest contiguous hole. A single four-second dropout in the middle of a window
// is worse than scattered single beats at the same overall percentage, and only the gap
// length test catches it.

import { pchip, detrendLinear, periodogram, bandPower, findPeak, mean } from './dsp.js';
import { OK } from './rr.js';
import { COHERENCE } from './config.js';

/**
 * Resample a beat-indexed RR series onto a uniform time grid.
 *
 * The grid is in SECONDS OF ELAPSED TIME, from cumulative RR sums -- never beat index.
 * Resampling by index warps the frequency axis by the mean heart rate, which would make
 * every reported frequency wrong by tens of percent.
 */
export function resampleRR(t, rrMs, flags, { fs = COHERENCE.resampleHz } = {}) {
  const knotT = [];
  const knotV = [];
  for (let i = 0; i < rrMs.length; i++) {
    if (flags && flags[i] !== OK) continue;
    knotT.push(t[i]);
    knotV.push(rrMs[i]);
  }

  const total = rrMs.length;
  const kept = knotV.length;
  const artifactFraction = total ? 1 - kept / total : 1;

  if (kept < 8) {
    return { ok: false, reason: 'too few clean beats', artifactFraction, kept, total };
  }

  // Longest hole between retained knots, i.e. the longest span the spline has to invent.
  let maxGapSec = 0;
  let gapAt = NaN;
  for (let i = 1; i < knotT.length; i++) {
    const gap = knotT[i] - knotT[i - 1];
    if (gap > maxGapSec) { maxGapSec = gap; gapAt = knotT[i - 1]; }
  }

  const t0 = knotT[0];
  const t1 = knotT[knotT.length - 1];
  const spanSec = t1 - t0;
  const n = Math.floor(spanSec * fs) + 1;
  if (n < 16) {
    return { ok: false, reason: 'window too short', artifactFraction, kept, total, spanSec };
  }

  const grid = new Float64Array(n);
  for (let i = 0; i < n; i++) grid[i] = t0 + i / fs;

  const x = pchip(knotT, knotV, grid);

  return {
    ok: true,
    x,                       // interpolated RR in ms, uniform in time
    fs,
    t0,
    spanSec,
    grid,
    kept,
    total,
    artifactFraction,
    maxGapSec,
    gapAt,
    repairedForSpectral: kept < total
  };
}

/**
 * PSD of an RR window, in ms^2/Hz.
 *
 * Returns quality flags rather than throwing: the caller decides whether to display a
 * number, and the default is to withhold it.
 */
export function rrPsd(t, rrMs, flags, opts = {}) {
  const cfg = { ...COHERENCE, ...opts };
  const rs = resampleRR(t, rrMs, flags, { fs: cfg.resampleHz });
  if (!rs.ok) return { ok: false, reason: rs.reason, ...rs };

  const detrended = detrendLinear(rs.x);
  const spec = periodogram(detrended, rs.fs, { window: cfg.windowFn, nfft: cfg.nfft });

  const gates = [];
  if (rs.artifactFraction > cfg.maxArtifactFraction) {
    gates.push(`artifacts ${(rs.artifactFraction * 100).toFixed(1)}% exceed ${(cfg.maxArtifactFraction * 100).toFixed(0)}%`);
  }
  if (rs.maxGapSec > cfg.maxGapSec) {
    gates.push(`${rs.maxGapSec.toFixed(1)} s gap exceeds ${cfg.maxGapSec.toFixed(1)} s`);
  }

  return {
    ok: gates.length === 0,
    reason: gates.join('; ') || null,
    warn: rs.artifactFraction > cfg.warnArtifactFraction,
    freq: spec.freq,
    psd: spec.psd,
    df: spec.df,
    trueResolutionHz: spec.trueResolutionHz,
    spanSec: rs.spanSec,
    artifactFraction: rs.artifactFraction,
    maxGapSec: rs.maxGapSec,
    repairedForSpectral: rs.repairedForSpectral,
    meanRRms: mean(rs.x)
  };
}

export const BANDS = Object.freeze({
  vlf: [0.0033, 0.04],
  lf: [0.04, 0.15],
  hf: [0.15, 0.40]
});

/** Conventional HRV band powers, in ms^2. */
export function bandPowers(freq, psd) {
  const vlf = bandPower(freq, psd, ...BANDS.vlf);
  const lf = bandPower(freq, psd, ...BANDS.lf);
  const hf = bandPower(freq, psd, ...BANDS.hf);
  const total = vlf + lf + hf;
  return {
    vlf, lf, hf, total,
    lfHfRatio: hf > 0 ? lf / hf : NaN,
    lfNu: (lf + hf) > 0 ? (100 * lf) / (lf + hf) : NaN,
    hfNu: (lf + hf) > 0 ? (100 * hf) / (lf + hf) : NaN
  };
}

/**
 * Power in a narrow band centred on a target frequency.
 *
 * Used by the resonance assessment to score each paced rate at the frequency the user was
 * actually asked to breathe, rather than at wherever the largest peak happened to land --
 * if they drifted off the pace, that should cost them, not be silently rewarded.
 */
export function powerAtFrequency(freq, psd, f0, halfWidthHz) {
  return bandPower(freq, psd, Math.max(0, f0 - halfWidthHz), f0 + halfWidthHz);
}

/**
 * Respiratory rate estimated from the beats alone, by locating the respiratory peak.
 *
 * This exists because of the confound that would otherwise make the whole record
 * uninterpretable: someone who practises slow breathing for twenty minutes a day breathes more
 * slowly at rest weeks later, and slower resting breathing raises RMSSD directly and
 * mechanically, with no change whatsoever in autonomic health. Without this covariate, the
 * training corrupts its own outcome measure and the resulting upward curve means nothing.
 *
 * At rest the respiratory peak sits in the high-frequency band, and a narrow HF-only search
 * would be the obvious choice. It is wrong, and the way it fails is the exact failure this
 * function exists to prevent. `band` therefore spans 0.05-0.45 Hz, 3 to 27 breaths/min.
 *
 * Searching only 0.12-0.45 Hz, as this did until validation caught it, cannot see the
 * fundamental of anyone breathing slower than 7.2/min -- so it locks onto that fundamental's
 * own second harmonic instead and reports exactly DOUBLE the true rate, with high confidence
 * and no warning. Measured on an analytic 6.0/min series whose harmonic carried 1/1300th of
 * the fundamental's power, the answer came back 12.0 breaths/min at confidence 0.998. Someone
 * who has learned to breathe slowly would be recorded as breathing normally, which is
 * precisely the confound the covariate is for. The search band must cover every rate the
 * subject could plausibly be breathing at, including the 3-12/min the app's own pacer offers.
 *
 * The cost of the wider band is honest and worth paying: at genuine rest a Mayer wave near
 * 0.1 Hz can rival the respiratory peak, and from the beats alone the two are not separable.
 * The result is then a peak below 0.15 Hz, `belowRestingRange` set, and the caller told the
 * reading cannot be treated as spontaneous rest -- a flagged maybe instead of a confident
 * wrong number.
 *
 * Sub-harmonic rejection is kept as well, so that clipping the fundamental at the band edge
 * can never silently resurrect the factor of two if this band is ever narrowed again.
 *
 * `hfCandidate` is the best peak restricted to the HF band alone, reported alongside. On real
 * free-breathing records the low-frequency peak usually wins the whole-band search -- both
 * PhysioNet fixtures in tests/fixtures/ do exactly that -- so without this the function would
 * answer "cannot tell" on most genuine resting readings and the covariate would be useless in
 * practice. With it, a caller logging a morning reading can record the HF candidate as the
 * respiratory rate AND the `belowRestingRange` flag next to it, which is the honest pair: here
 * is the number, and here is why it might not mean what you think. It is deliberately a
 * separate field rather than a fallback, so the primary answer keeps one fixed definition.
 *
 * Confidence is the peak's share of the search band's power. Low confidence means no single
 * respiratory rhythm dominated and the estimate should not be used.
 */
export function estimateRespiratoryRate(freq, psd, { band = [0.05, 0.45], minConfidence = 0.25 } = {}) {
  const peak = findPeak(freq, psd, band[0], band[1]);
  if (!peak) return { ok: false, reason: 'no respiratory peak found' };

  const halfWidth = 0.02;
  const bandTotal = bandPower(freq, psd, band[0], band[1]);
  const powerNear = (f) => bandPower(freq, psd, f - halfWidth, f + halfWidth);

  // The best peak inside the conventional HF band, scored against HF power only.
  const hfBand = [Math.max(band[0], 0.15), band[1]];
  const hfPeak = hfBand[1] > hfBand[0] ? findPeak(freq, psd, hfBand[0], hfBand[1]) : null;
  const hfTotal = hfPeak ? bandPower(freq, psd, hfBand[0], hfBand[1]) : 0;
  const hfCandidate = hfPeak
    ? {
      freqHz: hfPeak.freq,
      rateBpm: hfPeak.freq * 60,
      confidence: hfTotal > 0 ? powerNear(hfPeak.freq) / hfTotal : 0
    }
    : null;

  // If a stronger peak sits at half this frequency, this one is its harmonic and not a
  // breathing rate. Requires a tight 2:1 ratio: a respiratory harmonic is locked at exactly
  // twice the fundamental, whereas a Mayer wave is an independent oscillator that happens to
  // be nearby, so a loose ratio test would confuse the two.
  let chosen = peak;
  let harmonicRejected = null;
  const sub = findPeak(freq, psd, peak.freq / 2 - halfWidth, peak.freq / 2 + halfWidth);
  if (sub && sub.freq > 0 && Math.abs(peak.freq / sub.freq - 2) < 0.05 && sub.power > peak.power) {
    harmonicRejected = { freqHz: peak.freq, rateBpm: peak.freq * 60 };
    chosen = sub;
  }

  const peakPower = powerNear(chosen.freq);
  const confidence = bandTotal > 0 ? peakPower / bandTotal : 0;
  const belowRestingRange = chosen.freq < 0.15;

  return {
    ok: confidence >= minConfidence,
    reason: confidence >= minConfidence ? null : 'no single dominant respiratory rhythm',
    rateBpm: chosen.freq * 60,
    freqHz: chosen.freq,
    confidence,
    belowRestingRange,
    harmonicRejected,
    hfCandidate,
    note: belowRestingRange
      ? 'slower than 9 breaths/min — either paced or deliberate breathing rather than spontaneous rest, or a low-frequency (Mayer) oscillation that the beats alone cannot tell apart from slow breathing. Either way this reading must not be treated as a spontaneous resting respiratory rate.'
      : null
  };
}

export { findPeak };
