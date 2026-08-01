// Frozen analysis parameters.
//
// Every number that affects a reported metric lives here and is versioned. If any of it
// changes, `ANALYSIS_VERSION` changes with it and gets written into every session row, so
// a trend spanning a parameter change is detectable instead of silently mixed. Two years
// of data compared under two different definitions of "coherence" would be worthless.

export const ANALYSIS_VERSION = 'v1';

export const COHERENCE = Object.freeze({
  windowSec: 64,          // HeartMath's published window
  updateSec: 5,           // and its published update cadence
  resampleHz: 4,          // standard for HRV spectral analysis
  windowFn: 'hann',
  nfft: 2048,             // zero padding: smooths peak location, adds no real resolution

  peakSearchBand: [0.04, 0.26],   // Hz, published: ~2.4 to ~15.6 breaths/min

  // The published spec integrates a 0.030 Hz band around the peak. At a 64 s window a Hann
  // main lobe is 2/T = 0.03125 Hz wide either side of centre, so a +/-0.015 Hz band captures
  // only the middle of the lobe and the result then depends on where the peak happens to
  // fall between bins. The integration band is therefore matched to the window's own main
  // lobe (mainLobeBins / windowSec). This is a deliberate, documented deviation: it makes the
  // index self-consistent at the cost of not being numerically identical to HeartMath's.
  peakBandMainLobeBins: 2,

  // Hard-coded, because the same peak over a different denominator bandwidth gives a
  // different score. Upper bound 0.40 Hz is the conventional end of HF; going to Nyquist
  // would let interpolation noise dominate the denominator.
  totalBand: [0.0033, 0.40],

  // Data-quality gates. Above these the coherence value is withheld rather than shown,
  // because a spline bridging a four-second hole invents low-frequency power that nobody
  // breathed. Contiguous gap length matters more than the overall percentage.
  maxArtifactFraction: 0.05,
  warnArtifactFraction: 0.03,

  // 3.5 s, not the 2.0 s first written here. At a resting heart rate around 60 an interval is
  // about a second, so a SINGLE missed beat leaves a 2 s hole -- which a 2.0 s limit gates on,
  // withholding the score for one dropped beat in 64 s. On a finger clip that would be most
  // windows, and a score that is usually absent teaches nothing. 3.5 s tolerates one or two
  // missed beats and still catches the sustained dropout the gate is actually for: a 4 s hole
  // is what a clip coming loose looks like, and that still gates.
  maxGapSec: 3.5,

  // Mapping from the raw ratio to a 0-10 display scale. Written down rather than hidden.
  //
  // Calibrated by measurement, not taste. Across signal quality from shallow chest breathing
  // to excellent technique on a quiet trace, the raw ratio spans roughly 0.5 to 160 -- more
  // than two orders of magnitude. The first value tried here was 15, which pegged everything
  // from "good" upwards at a flat 10.0 and destroyed the feedback gradient exactly where the
  // user needs it. At 150 the same conditions spread over about 0.8 to 10.
  scoreRatioAtTen: 150,

  // How far the spectral peak may sit from the pacer rate before the score stops being
  // reported as success.
  //
  // The published index measures only how CONCENTRATED the heart-rate spectrum is, not
  // whether it is concentrated at the rate you were asked to breathe. Measured consequence:
  // breathing at 15 breaths/min scored 5.3 out of 10, because 0.25 Hz is inside the search
  // band and the spectrum was perfectly happy to be concentrated there. Presenting that as a
  // resonance score would reward the user for not doing the exercise. So a paced session also
  // checks where the peak actually landed.
  onPaceToleranceBpm: 1.0
});

export const RR_QUALITY = Object.freeze({
  minMs: 300,
  maxMs: 2000,
  absToleranceMs: 60,
  qdMultiplier: 5.2,
  scaleWindow: 91,
  maxRelTolerance: 0.5
});

// Resonance frequency assessment.
//
// Stage length is 180 s, not the 120 s of the original protocol. At 4.0 breaths/min, 120 s is
// nine respiratory cycles, which gives a low-frequency spectral estimate too noisy to rank
// rates against each other -- and ranking is the entire purpose. The first 45 s of each stage
// is discarded so the estimate covers settled breathing only.
export const RF_ASSESSMENT = Object.freeze({
  rates: [6.5, 6.0, 5.5, 5.0, 4.5, 4.0],   // breaths/min, includes 4.0 per the published protocol
  stageSec: 180,
  discardLeadInSec: 45,
  restSec: 120,
  shortFormStageSec: 120,   // offered explicitly, and labelled lower-confidence in the record
  confirmationStageSec: 240,
  inhaleFraction: 0.4       // ~40:60 in:ex, as the protocol specifies; depth stays shallow
});

export const PACER = Object.freeze({
  defaultRateBpm: 6.0,
  defaultInhaleFraction: 0.4,
  minRateBpm: 3.0,
  maxRateBpm: 12.0,
  audioEnabledByDefault: false
});

export const SESSION = Object.freeze({
  // No RR packet for this long means the sensor or the finger moved. The session pauses
  // rather than accumulating a hole and reporting confident numbers over it.
  rrTimeoutSec: 3.0,
  reconnectBackoffMs: [500, 1000, 2000, 4000, 8000]
});

// ---------------------------------------------------------------------------
// Below this line: NOT analysis parameters.
//
// Nothing here changes a reported number, so none of it is covered by ANALYSIS_VERSION and
// changing any of it must not bump that version. It lives in this file only because the house
// rule is that no constant is written inline in code.
// ---------------------------------------------------------------------------

export const STORAGE = Object.freeze({
  // Above this many characters the escaped identity key is replaced by a hash of the subject.
  // Access subjects are UUID-shaped, so this is a guard against a pathological value rather
  // than something the real system reaches.
  maxIdentityKeyChars: 120
});

export const SYNC = Object.freeze({
  apiBase: '/api',

  // Exponential backoff for 5xx and network failures only. Never for 401, 403, 409 or a
  // redirect to the login page: each of those means retrying cannot help, and retrying a
  // redirect in particular hammers Cloudflare with requests that will never succeed.
  backoffBaseMs: 1000,
  backoffFactor: 2,
  backoffMaxMs: 5 * 60 * 1000,
  backoffJitterFraction: 0.2,
  maxRetries: 4,

  // Background cadence. A few sessions a day at most, so this is about eventual convergence
  // between devices rather than latency.
  pollIntervalMs: 5 * 60 * 1000,

  // A session is saved locally and only then queued, so this delay never risks the recording.
  saveDebounceMs: 1500
});
