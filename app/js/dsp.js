// Numeric primitives: FFT, monotone cubic interpolation, detrending, periodogram.
// Hand-written on purpose: the whole app has no dependencies so it still runs in five years.

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** In-place complex FFT, radix-2 Cooley-Tukey. Length must be a power of two. */
export function fftInPlace(re, im) {
  const n = re.length;
  if (n !== im.length) throw new Error('fft: re/im length mismatch');
  if (n === 0 || (n & (n - 1)) !== 0) throw new Error(`fft: length ${n} is not a power of two`);

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = -2 * Math.PI / len;
    for (let i = 0; i < n; i += len) {
      // Twiddles from cos/sin directly rather than by recurrence: at these sizes the
      // trig cost is irrelevant and recurrence accumulates phase error.
      for (let k = 0; k < half; k++) {
        const cr = Math.cos(ang * k);
        const ci = Math.sin(ang * k);
        const a = i + k;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        const ur = re[a];
        const ui = im[a];
        re[a] = ur + vr; im[a] = ui + vi;
        re[b] = ur - vr; im[b] = ui - vi;
      }
    }
  }
}

export function hannWindow(n) {
  const w = new Float64Array(n);
  if (n === 1) { w[0] = 1; return w; }
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (n - 1)));
  return w;
}

export function rectWindow(n) {
  return new Float64Array(n).fill(1);
}

export function makeWindow(kind, n) {
  if (kind === 'hann') return hannWindow(n);
  if (kind === 'rect' || kind === 'none') return rectWindow(n);
  throw new Error(`unknown window: ${kind}`);
}

/** Remove the least-squares straight line. Returns a new array. */
export function detrendLinear(x) {
  const n = x.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  if (n === 1) return out; // a single sample is entirely trend
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i; sy += x[i]; sxx += i * i; sxy += i * x[i];
  }
  const denom = n * sxx - sx * sx;
  const slope = denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / n;
  for (let i = 0; i < n; i++) out[i] = x[i] - (slope * i + intercept);
  return out;
}

export function mean(x) {
  if (x.length === 0) return NaN;
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i];
  return s / x.length;
}

/**
 * Monotone cubic Hermite interpolation (Fritsch-Carlson / PCHIP).
 *
 * Chosen over a natural cubic spline deliberately. The RR series is interpolated across
 * beats deleted as artifacts, and a natural spline overshoots across those gaps, injecting
 * power at frequencies nobody breathed at. PCHIP cannot overshoot.
 *
 * @param xs strictly increasing knot positions
 * @param ys knot values
 * @param xq query positions (any order, but sorted is fastest)
 */
export function pchip(xs, ys, xq) {
  const n = xs.length;
  if (n !== ys.length) throw new Error('pchip: xs/ys length mismatch');
  if (n === 0) throw new Error('pchip: no knots');
  const out = new Float64Array(xq.length);
  if (n === 1) { out.fill(ys[0]); return out; }

  const h = new Float64Array(n - 1);
  const delta = new Float64Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    h[k] = xs[k + 1] - xs[k];
    if (!(h[k] > 0)) throw new Error('pchip: xs must be strictly increasing');
    delta[k] = (ys[k + 1] - ys[k]) / h[k];
  }

  const d = new Float64Array(n);
  if (n === 2) {
    d[0] = d[1] = delta[0];
  } else {
    for (let k = 1; k < n - 1; k++) {
      if (delta[k - 1] * delta[k] <= 0) {
        d[k] = 0;
      } else {
        const w1 = 2 * h[k] + h[k - 1];
        const w2 = h[k] + 2 * h[k - 1];
        d[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k]);
      }
    }
    d[0] = endpointSlope(h[0], h[1], delta[0], delta[1]);
    d[n - 1] = endpointSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3]);
  }

  let seg = 0;
  for (let i = 0; i < xq.length; i++) {
    const x = xq[i];
    if (x <= xs[0]) { out[i] = ys[0]; continue; }
    if (x >= xs[n - 1]) { out[i] = ys[n - 1]; continue; }
    if (x < xs[seg] || x > xs[seg + 1]) {
      seg = binarySegment(xs, x);
    }
    const s = x - xs[seg];
    const hk = h[seg];
    const dk = delta[seg];
    // Hermite form arranged as in Fritsch & Carlson
    const c = (3 * dk - 2 * d[seg] - d[seg + 1]) / hk;
    const b = (d[seg] - 2 * dk + d[seg + 1]) / (hk * hk);
    out[i] = ys[seg] + s * (d[seg] + s * (c + s * b));
  }
  return out;
}

function endpointSlope(h0, h1, d0, d1) {
  // One-sided three-point formula with the standard monotonicity limiter.
  let slope = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
  if (slope * d0 <= 0) {
    slope = 0;
  } else if (d0 * d1 <= 0 && Math.abs(slope) > Math.abs(3 * d0)) {
    slope = 3 * d0;
  }
  return slope;
}

function binarySegment(xs, x) {
  let lo = 0, hi = xs.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * One-sided power spectral density by zero-padded periodogram.
 *
 * `nfft` only interpolates the spectrum; it does not add information. The genuine
 * resolution is fs/N and is returned as `trueResolutionHz` so callers can report it
 * honestly rather than implying the padded bin spacing is real precision.
 */
export function periodogram(x, fs, { window = 'hann', nfft = null } = {}) {
  const N = x.length;
  if (N < 4) throw new Error('periodogram: need at least 4 samples');
  const w = makeWindow(window, N);
  const M = Math.max(nextPow2(N), nfft ?? 0);
  const re = new Float64Array(M);
  const im = new Float64Array(M);
  let sumW2 = 0;
  for (let i = 0; i < N; i++) {
    re[i] = x[i] * w[i];
    sumW2 += w[i] * w[i];
  }
  fftInPlace(re, im);

  const half = M >> 1;
  const freq = new Float64Array(half + 1);
  const psd = new Float64Array(half + 1);
  const norm = 1 / (fs * sumW2);
  for (let k = 0; k <= half; k++) {
    freq[k] = k * fs / M;
    let p = (re[k] * re[k] + im[k] * im[k]) * norm;
    if (k > 0 && k < half) p *= 2; // fold negative frequencies
    psd[k] = p;
  }
  return { freq, psd, df: fs / M, trueResolutionHz: fs / N, nfft: M, n: N };
}

/** Trapezoidal integration of a PSD over [f1, f2], with interpolated endpoints. */
export function bandPower(freq, psd, f1, f2) {
  if (f2 <= f1) return 0;
  const fLo = Math.max(f1, freq[0]);
  const fHi = Math.min(f2, freq[freq.length - 1]);
  if (fHi <= fLo) return 0;

  const at = (f) => {
    if (f <= freq[0]) return psd[0];
    if (f >= freq[freq.length - 1]) return psd[psd.length - 1];
    const k = binarySegment(freq, f);
    const t = (f - freq[k]) / (freq[k + 1] - freq[k]);
    return psd[k] + t * (psd[k + 1] - psd[k]);
  };

  let total = 0;
  let prevF = fLo;
  let prevP = at(fLo);
  const startK = binarySegment(freq, fLo) + 1;
  for (let k = startK; k < freq.length && freq[k] < fHi; k++) {
    total += 0.5 * (prevP + psd[k]) * (freq[k] - prevF);
    prevF = freq[k];
    prevP = psd[k];
  }
  total += 0.5 * (prevP + at(fHi)) * (fHi - prevF);
  return total;
}

/** Largest local maximum of the PSD inside [f1, f2], refined by parabolic interpolation. */
export function findPeak(freq, psd, f1, f2) {
  let bestK = -1;
  let bestP = -Infinity;
  for (let k = 0; k < freq.length; k++) {
    if (freq[k] < f1 || freq[k] > f2) continue;
    if (psd[k] > bestP) { bestP = psd[k]; bestK = k; }
  }
  if (bestK < 0) return null;

  let peakFreq = freq[bestK];
  let peakPower = bestP;
  if (bestK > 0 && bestK < psd.length - 1) {
    const yl = psd[bestK - 1], y0 = psd[bestK], yr = psd[bestK + 1];
    const denom = yl - 2 * y0 + yr;
    if (denom !== 0) {
      const shift = 0.5 * (yl - yr) / denom;
      if (Math.abs(shift) <= 1) {
        const df = freq[bestK + 1] - freq[bestK];
        peakFreq = freq[bestK] + shift * df;
        peakPower = y0 - 0.25 * (yl - yr) * shift;
      }
    }
  }
  return { freq: peakFreq, power: peakPower, index: bestK };
}

/**
 * Complex amplitude of a signal at one frequency (windowed single-bin DFT).
 * Used for phase comparisons where an FFT bin would not land exactly on the
 * frequency of interest. Returns { re, im, amplitude, phase }.
 */
export function goertzelPhase(x, fs, f0, { window = 'hann' } = {}) {
  const N = x.length;
  const w = makeWindow(window, N);
  let re = 0, im = 0, sumW = 0;
  for (let n = 0; n < N; n++) {
    const ang = -2 * Math.PI * f0 * n / fs;
    const v = x[n] * w[n];
    re += v * Math.cos(ang);
    im += v * Math.sin(ang);
    sumW += w[n];
  }
  const scale = sumW === 0 ? 0 : 2 / sumW;
  re *= scale;
  im *= scale;
  return { re, im, amplitude: Math.hypot(re, im), phase: Math.atan2(im, re) };
}

/** Wrap an angle to (-pi, pi]. */
export function wrapAngle(a) {
  let x = a;
  while (x > Math.PI) x -= 2 * Math.PI;
  while (x <= -Math.PI) x += 2 * Math.PI;
  return x;
}

export function median(values) {
  const n = values.length;
  if (n === 0) return NaN;
  const s = Float64Array.from(values).sort();
  const mid = n >> 1;
  return n % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/** Quartile deviation (half the interquartile range), a robust scale estimate. */
export function quartileDeviation(values) {
  const n = values.length;
  if (n < 4) return NaN;
  const s = Float64Array.from(values).sort();
  return 0.5 * (quantileSorted(s, 0.75) - quantileSorted(s, 0.25));
}

export function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return NaN;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}
