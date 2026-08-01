# Test fixtures — real RR interval records

These are **real human beat records**, not synthetic. They exist because every other input
in `tests/` is either an analytic construction or a hand-built byte array, and a pipeline can
be right on all of those and still fall over on the messiness of a real record. Plan section 5
item 4 calls for one.

## Provenance

| File | Source record | Subject | Beats | Span | Mean RR |
|---|---|---|---|---|---|
| `physionet-rrihs-000-nightrest.csv` | `000.txt`, offset 42750 | 53 y male | 291 | 300.9 s | 1034 ms (HR 58) |
| `physionet-rrihs-006-awake.csv` | `006.txt`, offset 26250 | 32 y male | 405 | 300.6 s | 742 ms (HR 81) |

Both are five-minute excerpts, chosen by scanning each 24-hour Holter record for the
300-second window with the smallest maximum beat-to-beat jump whose every interval fell inside
400–1400 ms — i.e. the most obviously artifact-free stretch, so that a failure in a test using
them points at the analysis code and not at the data. Values are integer milliseconds exactly
as published; nothing was smoothed, filtered or rescaled. The offsets are recorded above so any
reader can reproduce the excerpt from the source file.

Two subjects at deliberately different heart rates (58 and 81 bpm) — the same reason the
frequency-axis test in `spectral.test.js` sweeps mean heart rate. A pipeline that resampled by
beat index instead of elapsed time would put these two subjects' respiratory peaks in visibly
different places.

**Dataset:** RR interval time series from healthy subjects, version 1.0.0.
Irurzun, I. M., Garavaglia, L., Defeo, M. M., & Thomas Mailland, J. (2021). PhysioNet.
<https://doi.org/10.13026/51yd-d219> · <https://physionet.org/content/rr-interval-healthy-subjects/1.0.0/>

Also cite the accompanying paper: Garavaglia, L., Gulich, D., Defeo, M. M., Thomas Mailland, J.,
& Irurzun, I. M., *The Effect of Age on the Heart Rate Variability of Healthy Subjects*, PLOS ONE.

**Licence:** Creative Commons Attribution 4.0 International (CC BY 4.0). Redistribution of
excerpts is permitted with attribution, which is what this file is. Access policy on PhysioNet:
open — "anyone can access the files, as long as they conform to the terms of the specified
licence."

Recorded from 24 h three-channel Holter (DMS300 / Galix, 128 Hz write-out), beats auto-detected
then reviewed and corrected by two cardiologists. Stated RR determination error about 8 ms.

## Two caveats that matter for what may be asserted on these files

1. **The publishers removed artifact segments by concatenation.** Their usage notes are explicit:
   where an artifact was cut, the intervals either side were simply joined, so the series is not
   guaranteed contiguous in time. A splice is indistinguishable from a genuine abrupt change, so
   these records must not be used to test *artifact detection* — a detector could flag a splice
   and be right to. `tests/real-data.test.js` uses them only for plausibility of the metrics and
   for stability of the frequency axis. The excerpt selection above (smallest maximum jump) makes
   a splice inside these particular windows unlikely, but "unlikely" is not "none".
2. **These are ECG-derived intervals; the app's own sensor is a finger PPG.** Absolute RMSSD from
   the two is not interchangeable (plan section 2). So these records validate the *arithmetic*,
   never the sensor, and no number derived from them is a reference value for the user's own
   readings.

## What is still missing

- **A record from the CorSense itself.** Nothing here exercises the actual sensor's noise, its
  PPG pulse-transit-time artifact at the breathing frequency (plan section 2), or its packet
  cadence. Add a raw `data/rr/<session_id>.csv` from a real session once one exists, along with
  the parallel Elite HRV app reading of the same session as a cross-check on absolute numbers.
- **A record with a known, deliberate breathing rate.** These are free-breathing Holter
  segments, so the respiratory peak location is unknown and can only be checked for
  plausibility, not correctness. A five-minute session paced at a metronome-verified
  5.5 breaths/min would turn the respiratory-rate estimator's test from "plausible" into
  "correct". That is the single most valuable fixture still absent.
- **A record containing genuine ectopy or atrial fibrillation.** The artifact classifier is
  currently tested only against injected, synthetic defects of known shape. Plan section 7 makes
  the irregularity trend a first-class clinical signal, and it is validated on nothing real.
  PhysioNet's `afdb` and `nsrdb` carry beat annotations that would serve; both need the WFDB
  annotation format read, which is why they are not here yet.
