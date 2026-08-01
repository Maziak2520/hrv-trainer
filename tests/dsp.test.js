// Analytic golden vectors for app/js/dsp.js.
//
// Every expected value in this file comes from a closed form -- a hand-evaluated DFT, or
// Parseval's theorem, or the definition of the trapezoid rule -- never from running the
// code and recording what it said, and never from app/js/sim.js.
//
// The single most important test here is `Parseval`. Window normalisation and the
// one-sided factor of two are the two errors most likely to be silently wrong in a
// hand-written periodogram (docs/plan.md section 5 names both), they are invisible in a
// plot, and Parseval catches them together.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  nextPow2, fftInPlace, hannWindow, rectWindow, makeWindow, detrendLinear, mean,
  pchip, periodogram, bandPower, findPeak, goertzelPhase, wrapAngle, median,
  quartileDeviation, quantileSorted
} from '../app/js/dsp.js';
import { onBinCosine, noiseSeries, relDiff, trapz } from './helpers/signals.js';

const closeTo = (actual, expected, tol, msg) => {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${msg ?? ''} expected ${expected}, got ${actual} (|diff| ${Math.abs(actual - expected)} > ${tol})`
  );
};
const relClose = (actual, expected, relTol, msg) => {
  const d = relDiff(actual, expected);
  assert.ok(d <= relTol, `${msg ?? ''} expected ${expected}, got ${actual} (rel ${d} > ${relTol})`);
};

// ======================================================================================
// FFT against hand-evaluated closed forms
// ======================================================================================

test('nextPow2', () => {
  assert.equal(nextPow2(1), 1);
  assert.equal(nextPow2(2), 2);
  assert.equal(nextPow2(3), 4);
  assert.equal(nextPow2(256), 256);
  assert.equal(nextPow2(257), 512);
});

test('fft of a unit impulse at n=0 is a flat spectrum of exactly 1', () => {
  // X[k] = sum_n d[n] exp(-2pi i k n/N) = exp(0) = 1 for every k.
  const n = 8;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re[0] = 1;
  fftInPlace(re, im);
  for (let k = 0; k < n; k++) {
    closeTo(re[k], 1, 1e-15, `re[${k}]`);
    closeTo(im[k], 0, 1e-15, `im[${k}]`);
  }
});

test('fft of a shifted impulse is a pure unit-modulus phase ramp', () => {
  // d[n - n0] transforms to exp(-2pi i k n0/N): modulus 1 everywhere, phase linear in k.
  const n = 16;
  const n0 = 3;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re[n0] = 1;
  fftInPlace(re, im);
  for (let k = 0; k < n; k++) {
    const ang = (-2 * Math.PI * k * n0) / n;
    closeTo(re[k], Math.cos(ang), 1e-14, `re[${k}]`);
    closeTo(im[k], Math.sin(ang), 1e-14, `im[${k}]`);
  }
});

test('fft of DC puts all power in bin 0 and exactly zero elsewhere', () => {
  const n = 32;
  const re = new Float64Array(n).fill(2.5);
  const im = new Float64Array(n);
  fftInPlace(re, im);
  closeTo(re[0], 2.5 * n, 1e-12, 'X[0]');
  closeTo(im[0], 0, 1e-12, 'X[0] imaginary part');
  for (let k = 1; k < n; k++) {
    closeTo(re[k], 0, 1e-12, `re[${k}]`);
    closeTo(im[k], 0, 1e-12, `im[${k}]`);
  }
});

test('fft of an on-bin cosine is the exact two-sided pair N*A/2 at +/-k0', () => {
  // A cos(2pi k0 n/N) = (A/2)(e^{+i} + e^{-i}), so X[k0] = X[N-k0] = N*A/2, real,
  // and every other bin is exactly zero.
  const n = 64;
  const k0 = 5;
  const A = 3;
  const re = Float64Array.from(onBinCosine(n, k0, A));
  const im = new Float64Array(n);
  fftInPlace(re, im);
  const expect = (n * A) / 2;
  for (let k = 0; k < n; k++) {
    const wantRe = k === k0 || k === n - k0 ? expect : 0;
    closeTo(re[k], wantRe, 1e-11, `re[${k}]`);
    closeTo(im[k], 0, 1e-11, `im[${k}]`);
  }
});

test('fft of an on-bin sine is the exact conjugate imaginary pair -/+ i*N*A/2', () => {
  // A sin(2pi k0 n/N) = (A/2i)(e^{+i} - e^{-i}) so X[k0] = -i N A/2, X[N-k0] = +i N A/2.
  const n = 32;
  const k0 = 3;
  const A = 2;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = A * Math.sin((2 * Math.PI * k0 * i) / n);
  fftInPlace(re, im);
  const mag = (n * A) / 2;
  for (let k = 0; k < n; k++) {
    closeTo(re[k], 0, 1e-11, `re[${k}]`);
    const wantIm = k === k0 ? -mag : k === n - k0 ? mag : 0;
    closeTo(im[k], wantIm, 1e-11, `im[${k}]`);
  }
});

test('fft rejects non-power-of-two and mismatched lengths', () => {
  assert.throws(() => fftInPlace(new Float64Array(6), new Float64Array(6)), /power of two/);
  assert.throws(() => fftInPlace(new Float64Array(8), new Float64Array(4)), /length mismatch/);
});

// ======================================================================================
// Windows
// ======================================================================================

test('hann window is symmetric, zero at both ends, and 1 at the centre', () => {
  const n = 9;
  const w = hannWindow(n);
  closeTo(w[0], 0, 1e-15);
  closeTo(w[n - 1], 0, 1e-15);
  closeTo(w[(n - 1) / 2], 1, 1e-15);
  for (let i = 0; i < n; i++) closeTo(w[i], w[n - 1 - i], 1e-15, `symmetry at ${i}`);
});

test('rect window is all ones and makeWindow dispatches', () => {
  assert.deepEqual(Array.from(rectWindow(4)), [1, 1, 1, 1]);
  assert.deepEqual(Array.from(makeWindow('none', 3)), [1, 1, 1]);
  assert.equal(makeWindow('hann', 8)[0], 0);
  assert.throws(() => makeWindow('blackman', 8), /unknown window/);
});

// ======================================================================================
// Parseval -- THE test
// ======================================================================================

test("Parseval: integrated one-sided PSD equals the windowed mean square, exactly", () => {
  // For any window w, the sum-of-squares normalisation used by a density estimate makes
  //
  //     df * sum_{k=0}^{M/2} S[k]  ==  sum_n w[n]^2 x[n]^2 / sum_n w[n]^2
  //
  // an exact identity (the one-sided doubling of the interior bins is precisely what
  // reassembles the full two-sided sum). If the window normalisation is wrong, the two
  // sides differ by a constant factor. If the factor of 2 is missing, or wrongly applied
  // to bin 0 or to Nyquist, they differ by a little under 2x. Neither is visible in a plot.
  const fs = 4;
  const x = noiseSeries(300, 11);

  for (const window of ['rect', 'hann']) {
    const w = makeWindow(window, x.length);
    let num = 0;
    let den = 0;
    for (let i = 0; i < x.length; i++) {
      num += w[i] * w[i] * x[i] * x[i];
      den += w[i] * w[i];
    }
    const expected = num / den;

    for (const nfft of [null, 1024, 4096]) {
      const { psd, df } = periodogram(x, fs, { window, nfft });
      let riemann = 0;
      for (let k = 0; k < psd.length; k++) riemann += psd[k];
      riemann *= df;
      relClose(riemann, expected, 1e-12, `window=${window} nfft=${nfft}`);
    }
  }
});

test('Parseval with a rectangular window reduces to the plain mean square of the data', () => {
  const fs = 4;
  const x = noiseSeries(256, 3);
  let ss = 0;
  for (let i = 0; i < x.length; i++) ss += x[i] * x[i];
  const meanSquare = ss / x.length;

  const { psd, df } = periodogram(x, fs, { window: 'rect' });
  let riemann = 0;
  for (let k = 0; k < psd.length; k++) riemann += psd[k];
  relClose(riemann * df, meanSquare, 1e-12, 'rect-window Parseval');
});

test('the one-sided factor of 2 is applied to interior bins and not to DC or Nyquist', () => {
  // Direct closed-form check of a single bin. For a rectangular window and an on-bin
  // cosine of amplitude A over N samples, |X[k0]| = N*A/2, so
  //   S[k0] = 2 * (N A / 2)^2 / (fs * N) = A^2 N / (2 fs).
  const n = 256;
  const fs = 4;
  const k0 = 16;
  const A = 3;
  const { freq, psd } = periodogram(onBinCosine(n, k0, A), fs, { window: 'rect' });
  closeTo(freq[k0], (k0 * fs) / n, 1e-15, 'bin frequency');
  relClose(psd[k0], (A * A * n) / (2 * fs), 1e-12, `S[${k0}]`);

  // DC must not be doubled: a constant signal of value c has |X[0]| = N c, so
  //   S[0] = (N c)^2 / (fs N) = c^2 N / fs, with NO factor of 2.
  const c = 1.5;
  const flat = new Float64Array(n).fill(c);
  const dc = periodogram(flat, fs, { window: 'rect' });
  relClose(dc.psd[0], (c * c * n) / fs, 1e-12, 'S[0] must not carry the factor of 2');

  // Nyquist must not be doubled either: x[n] = (-1)^n * a gives |X[N/2]| = N a.
  const a = 0.75;
  const alt = new Float64Array(n);
  for (let i = 0; i < n; i++) alt[i] = (i % 2 === 0 ? 1 : -1) * a;
  const ny = periodogram(alt, fs, { window: 'rect' });
  relClose(ny.psd[ny.psd.length - 1], (a * a * n) / fs, 1e-12, 'S[Nyquist] must not be doubled');
});

test('a sinusoid of amplitude A on a bin integrates to exactly A^2/2, padded or not', () => {
  // Total power of A*cos is A^2/2 by inspection of its mean square. With a rectangular
  // window and an integer number of cycles the spectrum has exactly one non-zero
  // one-sided bin, DC and Nyquist are both exactly zero, and the trapezoid rule over the
  // whole band is therefore exact.
  //
  // Zero padding interpolates the spectrum. It cannot create or destroy power, so the
  // integral must not budge -- if it does, `nfft` is being treated as if it added
  // information, and every band power in the app is scaled by a padding-dependent factor.
  const n = 256;
  const fs = 4;
  const k0 = 40;
  const A = 2.5;
  const x = onBinCosine(n, k0, A);
  const expected = (A * A) / 2;

  const results = [];
  for (const nfft of [null, 512, 1024, 2048, 8192]) {
    const { freq, psd } = periodogram(x, fs, { window: 'rect', nfft });
    const total = bandPower(freq, psd, 0, fs / 2);
    relClose(total, expected, 1e-10, `integrated power at nfft=${nfft}`);
    results.push(total);
  }
  // And identical to each other, not merely each close to the target.
  for (const r of results) relClose(r, results[0], 1e-12, 'padding changed the integral');
});

test('zero padding leaves integrated power alone for a Hann window too', () => {
  // Hann leaks across bins, so the single-bin argument above does not apply and the
  // integral is not A^2/2. What must still hold is that padding does not change it.
  const n = 300;
  const fs = 4;
  const x = onBinCosine(n, 37, 2.5, 0.4);
  const totals = [null, 1024, 2048, 8192].map((nfft) => {
    const { freq, psd } = periodogram(x, fs, { window: 'hann', nfft });
    return bandPower(freq, psd, 0, fs / 2);
  });
  for (const t of totals) relClose(t, totals[0], 1e-9, 'padding changed the Hann integral');
});

test('periodogram reports the true resolution, not the padded bin spacing', () => {
  const n = 257;
  const fs = 4;
  const spec = periodogram(noiseSeries(n, 5), fs, { window: 'hann', nfft: 2048 });
  assert.equal(spec.nfft, 2048);
  assert.equal(spec.n, n);
  closeTo(spec.df, fs / 2048, 1e-18, 'padded bin spacing');
  closeTo(spec.trueResolutionHz, fs / n, 1e-18, 'genuine resolution');
  assert.ok(spec.trueResolutionHz > spec.df * 4, 'padding must not be sold as resolution');
});

test('periodogram refuses a window it cannot estimate from', () => {
  assert.throws(() => periodogram([1, 2, 3], 4), /at least 4 samples/);
});

// ======================================================================================
// bandPower
// ======================================================================================

test('bandPower on a flat PSD is height times width', () => {
  const freq = Float64Array.from({ length: 11 }, (_, k) => k * 0.1);
  const psd = new Float64Array(11).fill(2);
  relClose(bandPower(freq, psd, 0.2, 0.7), 2 * 0.5, 1e-15, 'on-bin edges');
  // Off-bin edges: the endpoints are interpolated, so a flat PSD still gives height*width.
  relClose(bandPower(freq, psd, 0.23, 0.71), 2 * 0.48, 1e-15, 'off-bin edges');
  // Clamped to the available range, not extrapolated.
  relClose(bandPower(freq, psd, -1, 5), 2 * 1.0, 1e-15, 'clamped to [0, 1]');
  assert.equal(bandPower(freq, psd, 0.5, 0.5), 0, 'empty band');
  assert.equal(bandPower(freq, psd, 0.7, 0.2), 0, 'inverted band');
});

test('bandPower on a linear ramp matches the analytic integral', () => {
  // psd(f) = f, so the integral over [a,b] is (b^2 - a^2)/2 exactly -- the trapezoid rule
  // is exact for a linear integrand, so this must be exact and not merely close.
  const freq = Float64Array.from({ length: 101 }, (_, k) => k * 0.01);
  const psd = Float64Array.from(freq);
  for (const [a, b] of [[0, 1], [0.1, 0.9], [0.135, 0.885], [0.0033, 0.4]]) {
    relClose(bandPower(freq, psd, a, b), (b * b - a * a) / 2, 1e-12, `[${a},${b}]`);
  }
});

test('bandPower agrees with an independent trapezoid over the same nodes', () => {
  const spec = periodogram(noiseSeries(400, 21), 4, { window: 'hann', nfft: 2048 });
  const whole = trapz(Array.from(spec.freq), Array.from(spec.psd));
  relClose(bandPower(spec.freq, spec.psd, 0, 2), whole, 1e-12, 'full band');
});

test('adjacent bands partition their union with no double counting', () => {
  const spec = periodogram(noiseSeries(400, 22), 4, { window: 'hann', nfft: 2048 });
  const a = bandPower(spec.freq, spec.psd, 0.04, 0.15);
  const b = bandPower(spec.freq, spec.psd, 0.15, 0.40);
  const both = bandPower(spec.freq, spec.psd, 0.04, 0.40);
  relClose(a + b, both, 1e-12, 'LF + HF must equal LF..HF');
});

// ======================================================================================
// findPeak
// ======================================================================================

test('findPeak parabolic refinement is exact on a parabola', () => {
  // Three samples of a parabola determine it, so the refined vertex must be exact.
  const df = 0.01;
  const trueK = 12.4;
  const freq = Float64Array.from({ length: 30 }, (_, k) => k * df);
  const psd = Float64Array.from({ length: 30 }, (_, k) => 400 - (k - trueK) ** 2);
  const peak = findPeak(freq, psd, 0.045, 0.205);
  assert.equal(peak.index, 12, 'nearest bin');
  closeTo(peak.freq, trueK * df, 1e-14, 'refined peak frequency');
  closeTo(peak.power, 400, 1e-11, 'refined peak height');
});

test('findPeak refinement beats the nearest bin on an off-bin spectral peak', () => {
  // A genuinely off-bin peak: a smooth lobe centred at 0.1137 Hz sampled every 0.01 Hz.
  const df = 0.01;
  const f0 = 0.1137;
  const freq = Float64Array.from({ length: 40 }, (_, k) => k * df);
  const psd = Float64Array.from(freq, (f) => Math.exp(-(((f - f0) / 0.025) ** 2)));
  const peak = findPeak(freq, psd, 0.02, 0.3);
  const nearestBinErr = Math.abs(freq[peak.index] - f0);
  const refinedErr = Math.abs(peak.freq - f0);
  assert.ok(
    refinedErr < nearestBinErr * 0.5,
    `refinement (err ${refinedErr}) should beat nearest bin (err ${nearestBinErr}) by 2x`
  );
  assert.ok(refinedErr < 0.3 * df, `refined error ${refinedErr} should be well under a bin`);
});

test('findPeak returns null when the band contains no samples', () => {
  const freq = Float64Array.from({ length: 5 }, (_, k) => k * 0.1);
  const psd = new Float64Array(5).fill(1);
  assert.equal(findPeak(freq, psd, 0.55, 0.6), null);
});

test('findPeak recovers the frequency of a real on-bin sinusoid to machine precision', () => {
  const n = 512;
  const fs = 4;
  const k0 = 20;
  const spec = periodogram(onBinCosine(n, k0, 1), fs, { window: 'hann' });
  const peak = findPeak(spec.freq, spec.psd, 0.05, 0.3);
  closeTo(peak.freq, (k0 * fs) / n, 1e-9, 'on-bin peak location');
});

// ======================================================================================
// PCHIP
// ======================================================================================

test('pchip reproduces knot values exactly at the knots', () => {
  const xs = [0, 0.7, 1.9, 3.3, 4.0, 7.5];
  const ys = [900, 1010, 980, 1105, 1090, 940];
  const out = pchip(xs, ys, xs);
  for (let i = 0; i < xs.length; i++) closeTo(out[i], ys[i], 1e-12, `knot ${i}`);
});

test('pchip is exact for linear data, at knots and between them', () => {
  const xs = [0, 1, 2, 3, 4, 9, 10];
  const ys = xs.map((x) => 3 + 2.5 * x);
  const xq = [];
  for (let x = 0; x <= 10; x += 0.05) xq.push(x);
  const out = pchip(xs, ys, xq);
  for (let i = 0; i < xq.length; i++) {
    closeTo(out[i], 3 + 2.5 * xq[i], 1e-11, `linear at x=${xq[i]}`);
  }
});

test('pchip holds constant data flat -- no ringing', () => {
  const xs = [0, 1, 2, 8, 9, 10];
  const ys = [1000, 1000, 1000, 1000, 1000, 1000];
  const xq = [];
  for (let x = 0; x <= 10; x += 0.02) xq.push(x);
  for (const v of pchip(xs, ys, xq)) closeTo(v, 1000, 1e-12, 'flat data');
});

test('pchip does NOT overshoot across a wide gap -- the reason it was chosen over a spline', () => {
  // The RR series is interpolated across deleted beats, and a natural cubic
  // spline overshoots across such a gap, injecting power at frequencies nobody breathed.
  // Here is a monotone RR-like series with a six-second hole in the middle of it.
  const xs = [0, 1, 2, 3, 9, 10, 11, 12];
  const ys = [900, 905, 910, 915, 1100, 1105, 1110, 1115];
  const xq = [];
  for (let x = 0; x <= 12; x += 0.01) xq.push(x);
  const out = pchip(xs, ys, xq);

  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  for (let i = 0; i < xq.length; i++) {
    assert.ok(
      out[i] >= lo - 1e-9 && out[i] <= hi + 1e-9,
      `global overshoot at x=${xq[i]}: ${out[i]} outside [${lo}, ${hi}]`
    );
  }
  // Tighter: inside the gap the interpolant must stay between the two bracketing knots.
  for (let i = 0; i < xq.length; i++) {
    if (xq[i] < 3 || xq[i] > 9) continue;
    assert.ok(
      out[i] >= 915 - 1e-9 && out[i] <= 1100 + 1e-9,
      `overshoot inside the gap at x=${xq[i]}: ${out[i]} outside [915, 1100]`
    );
  }
  // And it must be monotone there, since the data is.
  for (let i = 1; i < xq.length; i++) {
    assert.ok(out[i] >= out[i - 1] - 1e-9, `non-monotone at x=${xq[i]}`);
  }
});

test('pchip does not overshoot a local extremum', () => {
  // A single-sample bump. A cubic spline rings either side of it; pchip sets the slope to
  // zero wherever the secants change sign, so 1 is the maximum attainable value.
  const xs = [0, 1, 2, 3, 4, 5];
  const ys = [0, 0, 1, 0, 0, 0];
  const xq = [];
  for (let x = 0; x <= 5; x += 0.005) xq.push(x);
  const out = pchip(xs, ys, xq);
  let max = -Infinity;
  let min = Infinity;
  for (const v of out) {
    if (v > max) max = v;
    if (v < min) min = v;
  }
  closeTo(max, 1, 1e-9, 'peak must not be exceeded');
  closeTo(min, 0, 1e-9, 'must not dip below the data');
});

test('pchip clamps outside the knot range rather than extrapolating', () => {
  const xs = [1, 2, 3];
  const ys = [10, 20, 30];
  const out = pchip(xs, ys, [-5, 0.5, 3.5, 100]);
  assert.deepEqual(Array.from(out), [10, 10, 30, 30]);
});

test('pchip handles the two-knot case as a straight line', () => {
  const out = pchip([0, 2], [5, 9], [0, 0.5, 1, 1.5, 2]);
  assert.deepEqual(Array.from(out), [5, 6, 7, 8, 9]);
});

test('pchip validates its inputs', () => {
  assert.throws(() => pchip([0, 1], [0], [0]), /length mismatch/);
  assert.throws(() => pchip([], [], [0]), /no knots/);
  assert.throws(() => pchip([0, 0, 1], [1, 2, 3], [0.5]), /strictly increasing/);
  assert.throws(() => pchip([2, 1], [1, 2], [1.5]), /strictly increasing/);
});

test('pchip does not depend on the order the queries arrive in', () => {
  const xs = [0, 1, 2, 3, 8, 9];
  const ys = [900, 950, 930, 1000, 980, 1010];
  const forward = [];
  for (let x = 0; x <= 9; x += 0.1) forward.push(Number(x.toFixed(6)));
  const shuffled = [...forward].reverse();
  const a = pchip(xs, ys, forward);
  const b = pchip(xs, ys, shuffled);
  for (let i = 0; i < forward.length; i++) {
    closeTo(a[i], b[forward.length - 1 - i], 1e-12, `query order at ${forward[i]}`);
  }
});

// ======================================================================================
// detrendLinear, mean
// ======================================================================================

test('detrendLinear removes an exact ramp to zero', () => {
  const n = 64;
  const x = Float64Array.from({ length: n }, (_, i) => 7 - 0.25 * i);
  const out = detrendLinear(x);
  for (let i = 0; i < n; i++) closeTo(out[i], 0, 1e-11, `ramp residual at ${i}`);
});

test('detrendLinear removes an added offset and ramp exactly, leaving the rest alone', () => {
  // The property that actually holds, and the one the spectral path relies on: the
  // detrended output is invariant to adding any straight line to the input. Note this is
  // NOT the same as "the sinusoid survives untouched" -- an on-bin cosine is orthogonal to
  // a constant but not to the index ramp, so the least-squares fit does absorb a little of
  // it. That residual is bounded below; it is a property of least squares, not a bug.
  const n = 256;
  const sine = onBinCosine(n, 8, 5);
  const bare = detrendLinear(sine);
  const withTrend = detrendLinear(Float64Array.from(sine, (v, i) => v + 100 + 0.4 * i));
  for (let i = 0; i < n; i++) closeTo(withTrend[i], bare[i], 1e-11, `trend invariance at ${i}`);

  // And the amount of the sinusoid that the fit absorbs is small -- under 2% of amplitude
  // for 8 whole cycles in 256 samples -- so detrending is not quietly eating the signal.
  let worst = 0;
  for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(bare[i] - sine[i]));
  assert.ok(worst < 0.02 * 5, `detrend distorted the sinusoid by ${worst}, more than 2% of A=5`);
});

test('detrendLinear output has zero mean and zero correlation with the index', () => {
  const x = noiseSeries(200, 9);
  const out = detrendLinear(x);
  let s = 0;
  let si = 0;
  for (let i = 0; i < out.length; i++) {
    s += out[i];
    si += i * out[i];
  }
  closeTo(s / out.length, 0, 1e-12, 'residual mean');
  // With zero mean, sum(i*r) = 0 is exactly the normal equation for the slope.
  closeTo(si / out.length ** 2, 0, 1e-12, 'residual/index correlation');
});

test('detrendLinear handles degenerate lengths without producing NaN', () => {
  assert.equal(detrendLinear([]).length, 0);
  assert.deepEqual(Array.from(detrendLinear([5])), [0]);
  assert.deepEqual(Array.from(detrendLinear([3, 7])), [0, 0]);
});

test('mean', () => {
  closeTo(mean([1, 2, 3, 4]), 2.5, 1e-15);
  assert.ok(Number.isNaN(mean([])));
});

// ======================================================================================
// goertzelPhase, wrapAngle
// ======================================================================================

test('goertzelPhase recovers amplitude and phase of a pure tone', () => {
  const fs = 4;
  const n = 256;
  const f0 = 0.3125; // = 20 * fs / n, exactly on a bin
  const A = 7;
  const ph = 0.9;
  const x = Float64Array.from({ length: n }, (_, i) => A * Math.cos(2 * Math.PI * f0 * (i / fs) + ph));
  const g = goertzelPhase(x, fs, f0, { window: 'hann' });
  relClose(g.amplitude, A, 2e-3, 'amplitude');
  closeTo(wrapAngle(g.phase - ph), 0, 2e-3, 'phase');
  // The complex parts must be consistent with the reported polar form.
  relClose(Math.hypot(g.re, g.im), g.amplitude, 1e-15, 'modulus');
});

test('goertzelPhase phase advances by the right amount for a shifted tone', () => {
  const fs = 4;
  const n = 512;
  const f0 = 0.25;
  const make = (ph) => Float64Array.from({ length: n }, (_, i) => Math.cos(2 * Math.PI * f0 * (i / fs) + ph));
  const a = goertzelPhase(make(0), fs, f0);
  const b = goertzelPhase(make(1.2), fs, f0);
  closeTo(wrapAngle(b.phase - a.phase), 1.2, 5e-3, 'phase difference');
});

test('wrapAngle maps onto (-pi, pi]', () => {
  closeTo(wrapAngle(0), 0, 0);
  closeTo(wrapAngle(Math.PI), Math.PI, 1e-15);
  closeTo(wrapAngle(-Math.PI), Math.PI, 1e-15);
  closeTo(wrapAngle(3 * Math.PI), Math.PI, 1e-14);
  closeTo(wrapAngle(2 * Math.PI + 0.5), 0.5, 1e-14);
  closeTo(wrapAngle(-2 * Math.PI - 0.5), -0.5, 1e-14);
  for (const a of [-20, -7.1, -0.3, 0.3, 7.1, 20, 100]) {
    const w = wrapAngle(a);
    assert.ok(w > -Math.PI - 1e-12 && w <= Math.PI + 1e-12, `wrapAngle(${a}) = ${w}`);
    closeTo(Math.cos(w), Math.cos(a), 1e-12, `cos preserved for ${a}`);
    closeTo(Math.sin(w), Math.sin(a), 1e-12, `sin preserved for ${a}`);
  }
});

// ======================================================================================
// Robust statistics
// ======================================================================================

test('median sorts numerically, not lexicographically', () => {
  // The classic Array.prototype.sort() trap: [10, 9, 100] sorted as strings gives 10.
  assert.equal(median([10, 9, 100]), 10);
  assert.equal(median([9, 10, 100, 1000]), 55);
  assert.equal(median([1000, 900, 90, 9]), 495);
  assert.equal(median([5]), 5);
  assert.ok(Number.isNaN(median([])));
});

test('median does not mutate its input', () => {
  const v = [3, 1, 2];
  median(v);
  assert.deepEqual(v, [3, 1, 2]);
});

test('quantileSorted interpolates linearly between order statistics', () => {
  const s = [0, 10, 20, 30, 40];
  closeTo(quantileSorted(s, 0), 0, 1e-15);
  closeTo(quantileSorted(s, 1), 40, 1e-15);
  closeTo(quantileSorted(s, 0.5), 20, 1e-15);
  // pos = (n-1)*q = 4*0.25 = 1 exactly
  closeTo(quantileSorted(s, 0.25), 10, 1e-15);
  // pos = 4*0.3 = 1.2 -> 10 + 0.2*(20-10)
  closeTo(quantileSorted(s, 0.3), 12, 1e-14);
});

test('quartileDeviation is half the interquartile range', () => {
  // [0,10,20,30,40]: Q1 = 10, Q3 = 30, so QD = 10.
  closeTo(quartileDeviation([40, 0, 20, 10, 30]), 10, 1e-14);
  assert.ok(Number.isNaN(quartileDeviation([1, 2, 3])), 'needs at least 4 points');
});

test('quartileDeviation is unmoved by extreme outliers, unlike a standard deviation', () => {
  const clean = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const dirty = [...clean.slice(0, 10), 100000];
  relClose(quartileDeviation(dirty), quartileDeviation(clean), 0.35, 'robustness');
});
