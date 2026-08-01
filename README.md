# hrv-trainer

Coherent-breathing biofeedback in the browser, from any Bluetooth heart rate sensor that reports RR
intervals. Paces slow breathing, shows your heart-rate wave beat by beat as you follow it, and keeps
an honest longitudinal record.

No build step. No runtime dependencies in the browser. One dependency on the server (`jose`).

> **Not a medical device.** Not diagnostic, not evaluated by anyone, and deliberately incapable of
> telling you whether you are well. Read [Safety](#safety) before using it, and a doctor before that
> if you have any cardiac, vascular or respiratory condition.

## What coherent breathing is

Breathing at roughly 5–6 breaths per minute drives the cardiovascular control loops near their own
resonance — the baroreflex loop delay of about five seconds, central respiratory gating of vagal
outflow, and respiratory effects on venous return all line up at that rate. Heart rate then swings
up on the in-breath and down on the out-breath in a large, smooth wave.

The rate that works best is individual, somewhere between about 4 and 7 breaths per minute. And
**amplitude matters more than rate**: two people breathing at the same correct rate can differ
several-fold in how much heart-rate swing they actually produce. That gap is what a sensor closes
and a metronome app cannot.

What the evidence supports, stated carefully: slow paced breathing reliably raises HRV **while you
are doing it**, within minutes, every time. Whether daily practice raises *resting* HRV weeks later
is a much weaker claim — reported effects are variable and often null, and the widely quoted figures
mostly come from measurements taken during the breathing itself. This app is built around the acute
effect, which is real, and is honest about the other.

## Running it

```bash
npm run serve                 # python3 -m http.server 8123 --directory app
```

Then <http://localhost:8123> in **Chrome or Edge**. Safari and Firefox do not implement Web
Bluetooth and will not on iOS. `file://` will not work — Web Bluetooth needs a secure context, and
`localhost` counts as one.

No sensor? Turn on **Simulate** and everything works on synthetic beats, labelled as such
everywhere it appears.

```bash
npm test                      # 234 tests, browser half
cd server && npm test         # 78 tests, server half
```

The multi-user server is optional. The app is fully functional standalone; the server only adds
sync between devices.

## Sensors

Anything implementing the standard BLE **Heart Rate Service** (`0x180D`) with RR intervals: Polar
H10, Polar Verity Sense, Elite HRV CorSense, most chest straps.

`app/js/ble.js` handles one quirk worth knowing about: CorSense puts a device status code in the
**Energy Expended** field. Misread the flags byte and that value is consumed as an RR interval —
one garbage interval in *every* packet, which looks like stable data and permanently inflates RMSSD.
The parser is a pure function with byte-level tests for exactly this reason.

## What is in here

| | |
|---|---|
| `app/js/dsp.js` | FFT, monotone cubic (PCHIP) interpolation, detrending, periodogram, band power |
| `app/js/rr.js` | Beat clock, adaptive artifact classification |
| `app/js/hrv.js` | RMSSD, SDNN, per-breath RSA amplitude, baseline statistics with a detection floor |
| `app/js/spectral.js` | Resample → PSD, HRV bands, respiratory rate from the beats |
| `app/js/coherence.js` | The published coherence index, with its bands actually written down |
| `app/js/pacer.js` | Drift-free breathing pacer, WebAudio cues scheduled ahead |
| `app/js/ble.js` | BLE Heart Rate Service client |
| `server/src/auth.js` | Cloudflare Access JWT verification, done properly |
| `scripts/verify-provenance.mjs` | Prove a recording came off a real sensor |
| `tests/reference/reference.py` | Independent implementation used as ground truth |

## Five things it does differently

**The artifact detector is not a median filter.** Resonance breathing produces a genuine 200 ms
peak-to-trough swing in RR at 0.1 Hz, so consecutive intervals legitimately differ a great deal. A
deviation-from-local-median test reads that healthy oscillation as a wall of artifacts — it punishes
you for succeeding at the exercise. This uses an adaptive second-difference test with a threshold
from the local quartile deviation, so a real ectopic is an outlier *relative to the ongoing
respiratory swing*. There is a test asserting a clean, strongly-oscillating series yields a
near-zero artifact rate.

**Flag, never invent.** A beat that cannot be trusted is labelled and excluded, and
successive-difference pairs spanning a flagged beat are dropped — differencing across a hole
manufactures a large difference out of nothing, which is the classic way to inflate RMSSD. The
spectral path *does* interpolate, because it needs an even series, so it is labelled
`repairedForSpectral` and gated on both the artifact fraction and the longest contiguous gap. One
four-second hole is worse than scattered single beats at the same percentage, and only the gap test
catches it.

**The simulator is never the test oracle.** `sim.js` exists to drive the UI without hardware and is
explicitly not evidence: it shares an author, and therefore any misunderstanding, with the
analyser. Feed a broken pipeline a synthetic sine and you get a clean peak in the wrong place and a
passing test. Ground truth is analytic expectation (Parseval, closed-form sinusoid power), an
independent Python implementation computing a naive DFT from the definitions, a proof that the
recovered peak does not move with mean heart rate, and real records from PhysioNet.

**There is no phase coaching, deliberately.** Telling someone to breathe faster or slower from the
phase of their heart rhythm is the obvious feature and it is not implementable here. The app knows
the pace it *asked for*, not what was actually breathed, so a phase angle against the pacer is only
a phase angle against respiration if the user complied — the very thing that cannot be verified
without a respiration belt. Worse, the sign convention depends on whether respiration is referenced
to lung volume or airflow, which differ by a quarter cycle; get it backwards and you confidently
coach someone *away* from resonance. What is shown instead is phase-locking value: how consistent
the relationship is, which needs no sign convention.

**Respiratory rate is recorded alongside every resting reading, and this is not optional.** Someone
who practises slow breathing daily breathes more slowly at rest within weeks, and slower resting
breathing raises RMSSD directly and mechanically with no change in autonomic health. Without that
covariate, the training quietly corrupts its own outcome measure and produces a convincing upward
curve that means nothing. The app also computes, from your own day-to-day variance, the smallest
change the record could actually detect — usually 20–30%, not 10% — and says so rather than letting
a noisy uptick look like progress.

## Provenance

`scripts/verify-provenance.mjs` proves a recording came off a real sensor, without trusting any
label in the file. The BLE Heart Rate Measurement characteristic carries each RR interval as a
`uint16` in units of **1/1024 second**, so anything that genuinely arrived in a Bluetooth packet is
an exact multiple of 0.9765625 ms. Synthetic intervals built from a mean plus noise land on that
grid essentially never.

```
$ node scripts/verify-provenance.mjs data/rr/<session>.csv
TRANSPORT
  beats                          182
  off the 1/1024 s BLE grid      0 of 182
  verdict                        came through a Bluetooth Heart Rate packet
```

Because of this, the exported CSV keeps full precision and an `rr_ticks` column. An earlier version
rounded to two decimals and silently destroyed the evidence.

## Multi-user, optionally

`server/` is a small Node server behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/):
four routes, SQLite via `node:sqlite`, and one dependency. See `server/config/family.example.json`.

Three things in it that are easy to get wrong:

- **`server/src/auth.js`** pins the algorithm to RS256. The Access JWKS is **public**, so a verifier
  that reads `alg` from the token header can be defeated by signing `HS256` using the published RSA
  public key as the HMAC secret — no private key needed. It also handles `aud`-as-array with exact
  comparison, fails closed on JWKS failure, and rejects Cloudflare **service tokens**, which arrive
  with an *empty* `sub` and would otherwise collapse every machine caller into one shared account.
- **An expired Access session does not return 401.** It returns a redirect to the login page, and
  naive code stores the resulting HTML as if it were data. The sync client checks `redirected`, the
  content type, *and* a 2xx carrying non-JSON.
- **Isolation is enforced below the route.** Every statement touching user data carries `sub = ?`
  and lives inside a scoped handle, so a route cannot forget it. Session ids are timestamped and
  therefore enumerable, which makes `GET /api/sessions/:id/beats` a textbook IDOR; there is a test
  that reads the source and fails if any query is unscoped.

Sync is append-only, with no delete in either direction: a device whose browser storage was evicted
must not be able to propagate that emptiness.

## Safety

Slow breathing at rest is low-risk for most people. Two things matter anyway:

**Slow, not big.** A long, quiet breath, shallower than feels natural. Over-breathing is the one
real failure mode: too deep blows off carbon dioxide and produces light-headedness or tingling. Stop
if that happens.

**Deliberately excluded, not merely gated:** breath holds, CO2-tolerance work, hyperventilation
cycles, forced exhalation against resistance, and cold or heat exposure. All produce large pressure
swings or sympathetic surges, and the evidence they raise HRV is weak in any case.

The **orthostatic test** and **post-exercise recovery** are the two protocols most worth clearing
with a doctor first. Standing up carries a fall risk if you are anticoagulated or prone to
dizziness, and a non-selective beta-blocker makes the orthostatic result uninterpretable because it
blunts the reflex being measured.

**And there is no readiness score, on purpose.** A daily green light gets read as "I am fine"
regardless of the disclaimer beside it. You get numbers, trends, and an honest statement of how
small a change the record can detect.

## Honest expectations

Ranked by likely effect on resting HRV, this app is fourth:

1. **Sleep** — regularity and duration
2. **Alcohol** — the fastest reversible suppressor of overnight HRV
3. **Zone 2 aerobic volume** — the largest proven effect here, by some distance
4. **Resonance breathing** — fastest to show up, easiest to control, smallest lasting effect

Resting HRV is also strongly set by age and genetics. The only comparison worth making is against
your own trend, never a population percentile.

## Licence

MIT. Test fixtures under `tests/fixtures/` are excerpts from PhysioNet's *RR interval time series
from healthy subjects* (Irurzun et al. 2021, DOI 10.13026/51yd-d219), CC BY 4.0 — see
`tests/fixtures/README.md`.
