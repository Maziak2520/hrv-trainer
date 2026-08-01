#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
INDEPENDENT REFERENCE IMPLEMENTATION -- a second opinion on app/js/*.js.

WHY THIS FILE EXISTS
====================
The JavaScript analysis code in app/js/ has one author. So does the synthetic RR
generator in app/js/sim.js. Validating the first against the second proves only that
the author was self-consistent: a pipeline that resamples on the wrong axis, or gets
the one-sided factor of two wrong, will happily produce a clean peak in the wrong
place, and a test written against the simulator will assert the mistake and pass.
docs/plan.md section 5 rules that out.

This file is therefore written from the *mathematical definitions*, in a different
language, using deliberately different algorithms:

  * the DFT here is the naive O(n^2) sum straight out of its definition,
    X[k] = sum_n x[n] exp(-2*pi*i*k*n/M).  The JS uses an in-place radix-2
    Cooley-Tukey FFT.  Two different algorithms agreeing to 1e-12 is evidence;
    one algorithm agreeing with itself is not.
  * the band power here builds an explicit node list and applies the trapezoid rule
    to it.  The JS accumulates trapezoids in a running loop.
  * the time-domain metrics here are transcriptions of their textbook formulae.

THE ONE RULE
============
NEVER edit this file to make it agree with the JavaScript.

If the two disagree, exactly one of three things is true:
  (a) the JavaScript is wrong  -> fix app/js/,
  (b) this file is wrong       -> fix it *by re-deriving from the definition*,
      never by copying what the JS does,
  (c) the two are computing genuinely different quantities because a definition
      is ambiguous (sample vs population SD; symmetric vs periodic Hann; mean of
      reciprocals vs reciprocal of the mean).  Then the ambiguity must be named
      out loud, resolved on its merits, and written down -- in config.js or an ADR
      -- not papered over by nudging a tolerance.
Silently reshaping this file to match the JS destroys the only independent evidence
in the test suite.  It would be worse than deleting it, because it would look like
evidence.

Ambiguities already found and how they are handled here:
  * Hann window.  Two conventions in common use: symmetric (denominator N-1, what
    MATLAB's hann() and scipy's get_window('hann', sym=True) give) and periodic
    (denominator N, what scipy.signal.periodogram uses).  Both are implemented,
    and the caller must name the one it wants: "hann_symmetric" or "hann_periodic".
    There is no default, because a silent default here would hide a real difference.
  * SDNN.  Reported both ways: `sdnn` uses the sample (N-1) divisor, `sdnn_pop`
    the population (N) divisor.
  * Mean HR.  Reported both ways: `mean_hr` = 60000/mean(RR) (the reciprocal of the
    mean interval, which is the true beats-per-minute of the segment) and
    `mean_hr_of_beats` = mean(60000/RR) (the mean of the instantaneous rates, which
    is larger by Jensen's inequality).  They are different quantities and a caller
    that does not say which it means has a bug.

STANDARD LIBRARY ONLY.  No numpy, no scipy.  This must run on a bare python3.

INTERFACE
=========
Reads one JSON object -- from a file path given as argv[1], or from stdin -- of the
form {"cases": [ {"id": ..., "kind": ..., ...}, ... ]} and writes
{"results": {id: {...}}, "meta": {...}} to stdout.  Case kinds are documented at
`run_case` below.
"""

import cmath
import csv  # noqa: F401  -- part of the permitted stdlib surface; used by load_rr_csv
import json
import math
import re
import sys
from pathlib import Path

# --------------------------------------------------------------------------------------
# Frozen analysis parameters, READ FROM app/js/config.js rather than transcribed.
#
# These are the *specification* -- the numbers both implementations are supposed to obey --
# not the thing under test.  Sharing a configuration value is not sharing an algorithm.
#
# They were hand-copied here at first, and the duplication broke within the hour: the
# display scale was recalibrated in config.js from 15 to 150 and this file silently kept
# claiming 15, so the cross-check failed on a disagreement that existed only between two
# copies of a constant.  A stale reference is worse than no reference -- it spends the
# reviewer's attention on a bookkeeping error and trains them to dismiss real failures.
# So the values are parsed from the one place they are defined.
#
# This is emphatically NOT licence to make the reference agree with the JS. The algorithms
# below are written from their mathematical definitions and must stay that way. If the two
# implementations disagree on a RESULT, one of them is wrong -- investigate, never adjust.
# --------------------------------------------------------------------------------------
CONFIG_JS = Path(__file__).resolve().parents[2] / "app" / "js" / "config.js"


def _read_config_js(path=CONFIG_JS):
    """Pull the numeric constants out of config.js. Deliberately strict: a name that cannot
    be found raises, rather than silently falling back to a stale default."""
    try:
        src = path.read_text(encoding="utf-8")
    except OSError as exc:  # pragma: no cover - surfaced to the caller as a failed run
        raise RuntimeError(f"cannot read {path}: {exc}") from exc

    # Comments carry prose containing numbers, so strip them before matching.
    src = re.sub(r"//[^\n]*", "", src)
    src = re.sub(r"/\*.*?\*/", "", src, flags=re.S)

    def number(name):
        m = re.search(rf"\b{name}\s*:\s*(-?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)", src)
        if not m:
            raise RuntimeError(f"{name} not found in {path}")
        return float(m.group(1))

    def pair(name):
        m = re.search(
            rf"\b{name}\s*:\s*\[\s*(-?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)\s*,"
            rf"\s*(-?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)\s*\]",
            src,
        )
        if not m:
            raise RuntimeError(f"{name} not found in {path}")
        return (float(m.group(1)), float(m.group(2)))

    return {
        "resample_hz": number("resampleHz"),
        "window_sec": number("windowSec"),
        "peak_search_band": pair("peakSearchBand"),
        "peak_band_main_lobe_bins": number("peakBandMainLobeBins"),
        "total_band": pair("totalBand"),
        "score_ratio_at_ten": number("scoreRatioAtTen"),
        "max_artifact_fraction": number("maxArtifactFraction"),
        "max_gap_sec": number("maxGapSec"),
    }


COHERENCE = _read_config_js()

BANDS = {
    "vlf": (0.0033, 0.04),
    "lf": (0.04, 0.15),
    "hf": (0.15, 0.40),
}


# --------------------------------------------------------------------------------------
# Windows
# --------------------------------------------------------------------------------------
def window_values(kind, n):
    """Window of length n.  `kind` must name its convention explicitly."""
    if kind in ("rect", "none", "boxcar"):
        return [1.0] * n
    if kind == "hann_symmetric":
        # w[i] = 0.5 - 0.5*cos(2*pi*i/(N-1)): first and last sample are exactly zero.
        if n == 1:
            return [1.0]
        return [0.5 - 0.5 * math.cos(2.0 * math.pi * i / (n - 1)) for i in range(n)]
    if kind == "hann_periodic":
        # w[i] = 0.5 - 0.5*cos(2*pi*i/N): the N-periodic extension, used when the
        # window is thought of as one period of a periodic sequence.
        return [0.5 - 0.5 * math.cos(2.0 * math.pi * i / n) for i in range(n)]
    raise ValueError(
        "window kind %r is not one of rect | hann_symmetric | hann_periodic; "
        "the convention must be named, not guessed" % (kind,)
    )


# --------------------------------------------------------------------------------------
# The DFT, straight from the definition
# --------------------------------------------------------------------------------------
def _twiddles(m):
    """exp(-2*pi*i*j/M) for j = 0..M-1.

    exp(-2*pi*i*k*n/M) depends on (k*n) mod M and nothing else, so tabulating one
    period is exact, not an approximation.  It keeps the naive O(n^2) sum below
    honest -- still one multiply-add per (k, n) pair, no divide-and-conquer.
    """
    return [cmath.exp(-2.0j * math.pi * j / m) for j in range(m)]


def dft(x_re, x_im=None, m=None):
    """Full complex DFT.  O(len(x) * M) multiply-adds, no recursion, no factorisation.

    Returns a list of M complex numbers.  If M > len(x) the input is zero-padded on
    the right, and the padding contributes nothing, so the inner sum runs only over
    the samples that exist.
    """
    n = len(x_re)
    if x_im is None:
        x_im = [0.0] * n
    if m is None:
        m = n
    if m < n:
        raise ValueError("dft: transform length %d shorter than input %d" % (m, n))
    x = [complex(x_re[i], x_im[i]) for i in range(n)]
    w = _twiddles(m)
    out = []
    for k in range(m):
        acc = 0.0 + 0.0j
        kn = 0
        for i in range(n):
            acc += x[i] * w[kn]
            kn += k
            if kn >= m:
                kn -= m
        out.append(acc)
    return out


def dft_half(x, m, window=None):
    """Bins 0..M/2 only -- all a one-sided PSD needs.  Same definition as `dft`."""
    n = len(x)
    if m < n:
        raise ValueError("dft_half: transform length %d shorter than input %d" % (m, n))
    xs = list(x) if window is None else [x[i] * window[i] for i in range(n)]
    w = _twiddles(m)
    half = m // 2
    out = []
    for k in range(half + 1):
        acc = 0.0 + 0.0j
        kn = 0
        for i in range(n):
            acc += xs[i] * w[kn]
            kn += k
            if kn >= m:
                kn -= m
        out.append(acc)
    return out


def next_pow2(n):
    p = 1
    while p < n:
        p *= 2
    return p


# --------------------------------------------------------------------------------------
# Detrend
# --------------------------------------------------------------------------------------
def detrend_linear(x):
    """Subtract the least-squares straight line fitted against sample index.

    Ordinary least squares: slope = Sxy/Sxx about the means, intercept follows.
    """
    n = len(x)
    if n < 2:
        return [0.0] * n
    mean_i = (n - 1) / 2.0
    mean_x = sum(x) / n
    sxx = 0.0
    sxy = 0.0
    for i in range(n):
        di = i - mean_i
        sxx += di * di
        sxy += di * (x[i] - mean_x)
    slope = 0.0 if sxx == 0.0 else sxy / sxx
    return [x[i] - (mean_x + slope * (i - mean_i)) for i in range(n)]


# --------------------------------------------------------------------------------------
# One-sided PSD
# --------------------------------------------------------------------------------------
def periodogram(x, fs, window="hann_symmetric", nfft=None):
    """One-sided power spectral density estimate, units of (units of x)^2 / Hz.

    Definition used:

        S(f_k) = |X_k|^2 / (fs * sum_n w[n]^2)          for k = 0 and k = M/2
        S(f_k) = 2 |X_k|^2 / (fs * sum_n w[n]^2)        for 0 < k < M/2

    where X_k is the DFT of the windowed (and zero-padded) data.  The sum-of-squares
    window normalisation is what makes the estimate a *density*: it is the factor for
    which Parseval holds, i.e.

        df * sum_{k=0}^{M/2} S(f_k)  ==  (sum_n w[n]^2 x[n]^2) / (sum_n w[n]^2)

    exactly, with df = fs/M.  With a rectangular window that right-hand side is the
    mean square of the data.  The factor of 2 folds each negative-frequency bin onto
    its positive twin; bin 0 and, for even M, bin M/2 have no twin and must not be
    doubled.  Getting either of those two things wrong is the classic silent error,
    which is why the caller is handed `parseval_rhs` to check against.
    """
    n = len(x)
    if n < 4:
        raise ValueError("periodogram: need at least 4 samples")
    w = window_values(window, n)
    m = max(next_pow2(n), int(nfft or 0))
    if m & (m - 1):
        raise ValueError("periodogram: nfft %d is not a power of two" % m)

    sum_w2 = sum(wi * wi for wi in w)
    spec = dft_half(x, m, window=w)
    half = m // 2
    norm = 1.0 / (fs * sum_w2)

    freq = [k * fs / m for k in range(half + 1)]
    psd = []
    for k in range(half + 1):
        p = (spec[k].real ** 2 + spec[k].imag ** 2) * norm
        if 0 < k < half:
            p *= 2.0
        psd.append(p)

    return {
        "freq": freq,
        "psd": psd,
        "df": fs / m,
        "true_resolution_hz": fs / n,
        "nfft": m,
        "n": n,
        "sum_w2": sum_w2,
        # The exact right-hand side of Parseval for this window and this data.
        "parseval_rhs": sum(w[i] * w[i] * x[i] * x[i] for i in range(n)) / sum_w2,
        "riemann_sum": (fs / m) * sum(psd),
    }


# --------------------------------------------------------------------------------------
# Band power
# --------------------------------------------------------------------------------------
def band_power(freq, psd, f1, f2):
    """Integral of the PSD over [f1, f2] by the trapezoid rule.

    Built as an explicit node list -- the two (interpolated) endpoints plus every
    sample strictly inside -- and then integrated in one pass.  The endpoints are
    linearly interpolated so that the answer is a continuous function of the band
    edges; a band boundary landing between bins must not snap to a bin.
    """
    if f2 <= f1 or not freq:
        return 0.0
    lo = max(f1, freq[0])
    hi = min(f2, freq[-1])
    if hi <= lo:
        return 0.0

    def value_at(f):
        if f <= freq[0]:
            return psd[0]
        if f >= freq[-1]:
            return psd[-1]
        # freq is strictly increasing; find the bracketing pair.
        j = 0
        k = len(freq) - 1
        while k - j > 1:
            mid = (j + k) // 2
            if freq[mid] <= f:
                j = mid
            else:
                k = mid
        span = freq[j + 1] - freq[j]
        t = 0.0 if span == 0.0 else (f - freq[j]) / span
        return psd[j] + t * (psd[j + 1] - psd[j])

    nodes = [(lo, value_at(lo))]
    for i in range(len(freq)):
        if lo < freq[i] < hi:
            nodes.append((freq[i], psd[i]))
    nodes.append((hi, value_at(hi)))

    total = 0.0
    for i in range(1, len(nodes)):
        f_a, p_a = nodes[i - 1]
        f_b, p_b = nodes[i]
        total += 0.5 * (p_a + p_b) * (f_b - f_a)
    return total


def band_powers(freq, psd):
    vlf = band_power(freq, psd, *BANDS["vlf"])
    lf = band_power(freq, psd, *BANDS["lf"])
    hf = band_power(freq, psd, *BANDS["hf"])
    total = vlf + lf + hf
    return {
        "vlf": vlf,
        "lf": lf,
        "hf": hf,
        "total": total,
        "lf_hf_ratio": (lf / hf) if hf > 0 else None,
        "lf_nu": (100.0 * lf / (lf + hf)) if (lf + hf) > 0 else None,
        "hf_nu": (100.0 * hf / (lf + hf)) if (lf + hf) > 0 else None,
    }


def find_peak(freq, psd, f1, f2):
    """Largest PSD sample in [f1, f2], refined by fitting a parabola to it and its
    two neighbours.

    For three equally spaced samples y(-1), y(0), y(+1) the vertex of the parabola
    through them sits at delta = (y(-1) - y(+1)) / (2*(y(-1) - 2 y(0) + y(+1)))
    bins away from the centre sample, and the vertex height is
    y(0) - (y(-1) - y(+1)) * delta / 4.
    """
    best_k = -1
    best = float("-inf")
    for k in range(len(freq)):
        if freq[k] < f1 or freq[k] > f2:
            continue
        if psd[k] > best:
            best = psd[k]
            best_k = k
    if best_k < 0:
        return None

    peak_f = freq[best_k]
    peak_p = best
    if 0 < best_k < len(psd) - 1:
        yl, y0, yr = psd[best_k - 1], psd[best_k], psd[best_k + 1]
        denom = yl - 2.0 * y0 + yr
        if denom != 0.0:
            delta = 0.5 * (yl - yr) / denom
            if abs(delta) <= 1.0:
                peak_f = freq[best_k] + delta * (freq[best_k + 1] - freq[best_k])
                peak_p = y0 - 0.25 * (yl - yr) * delta
    return {"freq": peak_f, "power": peak_p, "index": best_k}


# --------------------------------------------------------------------------------------
# Coherence, per app/js/config.js COHERENCE
# --------------------------------------------------------------------------------------
def coherence_from_psd(freq, psd, span_sec, cfg=None):
    """ratio = P_peak / (P_total - P_peak), the published HeartMath form.

    P_peak integrates a band centred on the spectral peak whose half-width is
    peak_band_main_lobe_bins / span_sec -- matched to the analysis window's own main
    lobe, as config.js documents.  P_total integrates the fixed total band.
    """
    cfg = cfg or COHERENCE
    peak = find_peak(freq, psd, *cfg["peak_search_band"])
    if peak is None:
        return {"ok": False, "reason": "no peak in search band"}
    half_width = cfg["peak_band_main_lobe_bins"] / (span_sec or cfg["window_sec"])
    peak_power = band_power(freq, psd, peak["freq"] - half_width, peak["freq"] + half_width)
    total_power = band_power(freq, psd, *cfg["total_band"])
    rest = total_power - peak_power
    ratio = (peak_power / rest) if rest > 0 else cfg["score_ratio_at_ten"]
    return {
        "ok": True,
        "ratio": ratio,
        "score": ratio_to_score(ratio, cfg),
        "peak_freq_hz": peak["freq"],
        "peak_rate_bpm": peak["freq"] * 60.0,
        "peak_power": peak_power,
        "total_power": total_power,
        "integration_half_width_hz": half_width,
    }


def ratio_to_score(ratio, cfg=None):
    """0..10, logarithmic, anchored so that `score_ratio_at_ten` maps to 10."""
    cfg = cfg or COHERENCE
    if not math.isfinite(ratio) or ratio <= 0:
        return 0.0
    s = 10.0 * math.log10(1.0 + ratio) / math.log10(1.0 + cfg["score_ratio_at_ten"])
    return max(0.0, min(10.0, s))


# --------------------------------------------------------------------------------------
# Time-domain HRV, from the textbook definitions
# --------------------------------------------------------------------------------------
def time_domain(rr_ms, flags=None):
    """SDNN, RMSSD, pNN50, mean HR.

    Definitions (Task Force of ESC/NASPE 1996):
      SDNN  = standard deviation of all NN intervals
      RMSSD = sqrt( mean( (NN[i+1] - NN[i])^2 ) )
      pNN50 = 100 * (number of successive pairs differing by more than 50 ms)
                  / (number of successive pairs)

    `flags` is an optional list of per-beat labels; only intervals labelled "ok"
    enter SDNN, and only pairs whose BOTH members are labelled "ok" enter RMSSD and
    pNN50.  Differencing across an excluded beat would manufacture a large successive
    difference out of nothing, which is the standard way to inflate RMSSD.
    """
    n = len(rr_ms)
    if flags is None:
        flags = ["ok"] * n
    good = [rr_ms[i] for i in range(n) if flags[i] == "ok"]

    out = {
        "beats": n,
        "usable_beats": len(good),
        "artifact_fraction": (1.0 - len(good) / n) if n else 0.0,
    }
    if len(good) < 2:
        out.update(
            mean_rr=None, mean_hr=None, mean_hr_of_beats=None, median_rr=None,
            sdnn=None, sdnn_pop=None, rmssd=None, ln_rmssd=None, pnn50=None,
            sd1=None, hr_max=None, hr_min=None, successive_pairs=0,
        )
        return out

    mean_rr = sum(good) / len(good)
    ss = sum((v - mean_rr) ** 2 for v in good)
    sdnn = math.sqrt(ss / (len(good) - 1))
    sdnn_pop = math.sqrt(ss / len(good))

    diffs = []
    for i in range(1, n):
        if flags[i] != "ok" or flags[i - 1] != "ok":
            continue
        diffs.append(rr_ms[i] - rr_ms[i - 1])

    if diffs:
        rmssd = math.sqrt(sum(d * d for d in diffs) / len(diffs))
        pnn50 = 100.0 * sum(1 for d in diffs if abs(d) > 50.0) / len(diffs)
    else:
        rmssd = None
        pnn50 = None

    rates = [60000.0 / v for v in good]
    srt = sorted(good)
    mid = len(srt) // 2
    median_rr = srt[mid] if len(srt) % 2 else 0.5 * (srt[mid - 1] + srt[mid])

    out.update(
        mean_rr=mean_rr,
        # Reciprocal of the mean interval: the segment's actual beats per minute.
        mean_hr=60000.0 / mean_rr,
        # Mean of the instantaneous rates: a different quantity, always >= the above.
        mean_hr_of_beats=sum(rates) / len(rates),
        median_rr=median_rr,
        sdnn=sdnn,
        sdnn_pop=sdnn_pop,
        rmssd=rmssd,
        ln_rmssd=(math.log(rmssd) if rmssd and rmssd > 0 else None),
        pnn50=pnn50,
        sd1=(rmssd / math.sqrt(2.0) if rmssd is not None else None),
        hr_max=max(rates),
        hr_min=min(rates),
        successive_pairs=len(diffs),
    )
    return out


# --------------------------------------------------------------------------------------
# Monotone cubic Hermite interpolation (PCHIP), from Fritsch & Carlson 1980
# --------------------------------------------------------------------------------------
def pchip(xs, ys, xq):
    """Piecewise cubic Hermite interpolant with Fritsch-Carlson slopes.

    On each interval the cubic is determined by the two endpoint values and the two
    endpoint slopes d[k].  The interior slopes are the weighted harmonic mean of the
    two adjacent secant slopes,

        (w1 + w2) / (w1/delta[k-1] + w2/delta[k]),
        w1 = 2 h[k] + h[k-1],  w2 = h[k] + 2 h[k-1],

    set to zero wherever the secants change sign.  A harmonic mean cannot exceed
    twice the smaller of its arguments, which is exactly the condition that makes the
    interpolant monotone on monotone data -- i.e. unable to overshoot.  That is the
    whole reason this and not a natural cubic spline: a spline bridging a gap in the
    beat record invents power at frequencies nobody breathed at.
    """
    n = len(xs)
    if n != len(ys):
        raise ValueError("pchip: xs/ys length mismatch")
    if n == 0:
        raise ValueError("pchip: no knots")
    if n == 1:
        return [ys[0]] * len(xq)

    h = []
    delta = []
    for k in range(n - 1):
        hk = xs[k + 1] - xs[k]
        if not hk > 0:
            raise ValueError("pchip: xs must be strictly increasing")
        h.append(hk)
        delta.append((ys[k + 1] - ys[k]) / hk)

    d = [0.0] * n
    if n == 2:
        d[0] = d[1] = delta[0]
    else:
        for k in range(1, n - 1):
            if delta[k - 1] * delta[k] <= 0.0:
                d[k] = 0.0
            else:
                w1 = 2.0 * h[k] + h[k - 1]
                w2 = h[k] + 2.0 * h[k - 1]
                d[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k])
        d[0] = _end_slope(h[0], h[1], delta[0], delta[1])
        d[n - 1] = _end_slope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3])

    out = []
    for x in xq:
        if x <= xs[0]:
            out.append(ys[0])
            continue
        if x >= xs[n - 1]:
            out.append(ys[n - 1])
            continue
        # bracket
        lo, hi = 0, n - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if xs[mid] <= x:
                lo = mid
            else:
                hi = mid
        k = lo
        s = x - xs[k]
        hk = h[k]
        dk = delta[k]
        c2 = (3.0 * dk - 2.0 * d[k] - d[k + 1]) / hk
        c3 = (d[k] - 2.0 * dk + d[k + 1]) / (hk * hk)
        out.append(ys[k] + s * (d[k] + s * (c2 + s * c3)))
    return out


def _end_slope(h0, h1, d0, d1):
    """One-sided three-point endpoint slope with the standard monotonicity limiter."""
    slope = ((2.0 * h0 + h1) * d0 - h0 * d1) / (h0 + h1)
    if slope * d0 <= 0.0:
        return 0.0
    if d0 * d1 <= 0.0 and abs(slope) > abs(3.0 * d0):
        return 3.0 * d0
    return slope


# --------------------------------------------------------------------------------------
# RR -> uniform time grid
# --------------------------------------------------------------------------------------
def resample_rr(t_sec, rr_ms, flags=None, fs=None):
    """Interpolate the clean beats onto a uniform grid in SECONDS OF ELAPSED TIME.

    The knot abscissae are beat times, not beat indices.  Using indices would scale
    every recovered frequency by the mean interval, so a 0.1 Hz breathing rhythm
    would be reported at 0.12 Hz at 50 bpm and 0.067 Hz at 90 bpm.
    """
    fs = fs or COHERENCE["resample_hz"]
    n = len(rr_ms)
    if flags is None:
        flags = ["ok"] * n
    knot_t = [t_sec[i] for i in range(n) if flags[i] == "ok"]
    knot_v = [rr_ms[i] for i in range(n) if flags[i] == "ok"]
    kept = len(knot_v)
    artifact_fraction = (1.0 - kept / n) if n else 1.0
    if kept < 8:
        return {"ok": False, "reason": "too few clean beats",
                "artifact_fraction": artifact_fraction}

    max_gap = 0.0
    for i in range(1, kept):
        max_gap = max(max_gap, knot_t[i] - knot_t[i - 1])

    t0 = knot_t[0]
    span = knot_t[-1] - t0
    count = int(math.floor(span * fs)) + 1
    if count < 16:
        return {"ok": False, "reason": "window too short",
                "artifact_fraction": artifact_fraction}
    grid = [t0 + i / fs for i in range(count)]
    return {
        "ok": True,
        "x": pchip(knot_t, knot_v, grid),
        "fs": fs,
        "t0": t0,
        "span_sec": span,
        "kept": kept,
        "total": n,
        "artifact_fraction": artifact_fraction,
        "max_gap_sec": max_gap,
    }


# --------------------------------------------------------------------------------------
# CSV loading, for the real-record fixture
# --------------------------------------------------------------------------------------
def load_rr_csv(path):
    """One RR interval in milliseconds per row; a non-numeric first row is a header."""
    values = []
    with open(path, newline="", encoding="utf-8") as fh:
        for row in csv.reader(fh):
            if not row:
                continue
            cell = row[0].strip()
            if not cell or cell.startswith("#"):
                continue
            try:
                values.append(float(cell))
            except ValueError:
                continue  # header line
    return values


def beat_times(rr_ms):
    """Beat i at the cumulative sum of intervals up to and including i, in seconds."""
    out = []
    acc = 0.0
    for v in rr_ms:
        acc += v
        out.append(acc / 1000.0)
    return out


# --------------------------------------------------------------------------------------
# Case dispatch
# --------------------------------------------------------------------------------------
def run_case(case):
    """Case kinds:

    dft          {re: [..], im?: [..], nfft?: int}
                 -> {re: [..], im: [..]}  full complex spectrum
    time_domain  {rr: [..], flags?: [..]}
                 -> every field of time_domain()
    psd          {x: [..], fs, window, nfft?, detrend?: bool}
                 -> band powers, Parseval check, peak, spectrum resolution
    coherence    {x: [..], fs, window, nfft?, detrend?: bool, spanSec}
                 -> coherence_from_psd fields
    pipeline     {t: [..], rr: [..], flags?: [..], fs?, window, nfft?, detrend?: bool}
                 -> resample + psd + band powers + coherence, end to end
    rr_csv       {path, from?: int, count?: int, ...as pipeline}
                 -> time_domain and pipeline on a stored record
    """
    kind = case["kind"]

    if kind == "dft":
        spec = dft(case["re"], case.get("im"), case.get("nfft"))
        return {"re": [z.real for z in spec], "im": [z.imag for z in spec]}

    if kind == "time_domain":
        return time_domain(case["rr"], case.get("flags"))

    if kind in ("psd", "coherence"):
        x = detrend_linear(case["x"]) if case.get("detrend") else list(case["x"])
        spec = periodogram(x, case["fs"], window=case["window"], nfft=case.get("nfft"))
        out = _spectrum_report(spec)
        if kind == "coherence":
            out["coherence"] = coherence_from_psd(
                spec["freq"], spec["psd"], case.get("spanSec") or case.get("span_sec")
            )
        return out

    if kind == "pipeline":
        return _pipeline(case, case["t"], case["rr"], case.get("flags"))

    if kind == "rr_csv":
        rr = load_rr_csv(case["path"])
        start = int(case.get("from", 0))
        count = int(case.get("count", len(rr)))
        rr = rr[start:start + count]
        t = beat_times(rr)
        out = _pipeline(case, t, rr, None)
        out["time_domain"] = time_domain(rr)
        out["beats"] = len(rr)
        return out

    raise ValueError("unknown case kind: %r" % (kind,))


def _spectrum_report(spec):
    bp = band_powers(spec["freq"], spec["psd"])
    peak = find_peak(spec["freq"], spec["psd"], *COHERENCE["peak_search_band"])
    return {
        "df": spec["df"],
        "nfft": spec["nfft"],
        "n": spec["n"],
        "true_resolution_hz": spec["true_resolution_hz"],
        "sum_w2": spec["sum_w2"],
        "parseval_rhs": spec["parseval_rhs"],
        "riemann_sum": spec["riemann_sum"],
        "full_band_power": band_power(spec["freq"], spec["psd"], 0.0, spec["freq"][-1]),
        "bands": bp,
        "peak": peak,
    }


def _pipeline(case, t, rr, flags):
    rs = resample_rr(t, rr, flags, case.get("fs"))
    if not rs["ok"]:
        return {"resample_ok": False, "reason": rs["reason"]}
    x = detrend_linear(rs["x"]) if case.get("detrend", True) else list(rs["x"])
    spec = periodogram(x, rs["fs"], window=case["window"], nfft=case.get("nfft"))
    out = _spectrum_report(spec)
    out["resample_ok"] = True
    out["span_sec"] = rs["span_sec"]
    out["kept"] = rs["kept"]
    out["total"] = rs["total"]
    out["artifact_fraction"] = rs["artifact_fraction"]
    out["max_gap_sec"] = rs["max_gap_sec"]
    out["mean_rr_resampled"] = sum(rs["x"]) / len(rs["x"])
    out["coherence"] = coherence_from_psd(spec["freq"], spec["psd"], rs["span_sec"])
    return out


def main(argv):
    if len(argv) > 1:
        with open(argv[1], encoding="utf-8") as fh:
            payload = json.load(fh)
    else:
        payload = json.load(sys.stdin)

    results = {}
    for case in payload.get("cases", []):
        cid = case["id"]
        try:
            results[cid] = run_case(case)
        except Exception as exc:  # surfaced to the caller, never swallowed
            results[cid] = {"error": "%s: %s" % (type(exc).__name__, exc)}

    json.dump(
        {
            "results": results,
            "meta": {
                "implementation": "independent python reference, stdlib only",
                "python": sys.version.split()[0],
                "dft": "naive O(n^2) definition sum",
            },
        },
        sys.stdout,
    )
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
