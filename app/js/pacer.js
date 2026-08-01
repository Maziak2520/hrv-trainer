// Breathing pacer.
//
// Timing comes from performance.now() against a fixed start instant, never from setInterval
// and never accumulated frame-by-frame. Both of those drift, and a pacer that drifts is not a
// 5.5 breaths/min pacer -- it is an unknown-rate pacer, which makes every frequency-domain
// number computed against it wrong. Querying phase is a pure function of elapsed time, so a
// stuttering or throttled animation frame changes what is drawn and never what is measured.

import { PACER } from './config.js';

/** Smooth 0->1 ramp with zero velocity at both ends, so turnarounds feel natural. */
function raisedCosine(u) {
  return 0.5 * (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, u))));
}

export class Pacer {
  /**
   * @param {{rateBpm?:number, inhaleFraction?:number, holdAfterInhale?:number, holdAfterExhale?:number}} opts
   */
  constructor(opts = {}) {
    this.rateBpm = opts.rateBpm ?? PACER.defaultRateBpm;
    this.inhaleFraction = opts.inhaleFraction ?? PACER.defaultInhaleFraction;
    this.holdAfterInhale = opts.holdAfterInhale ?? 0;   // fraction of the cycle
    this.holdAfterExhale = opts.holdAfterExhale ?? 0;
    this.startedAt = null;      // performance.now() at cycle phase 0
    this.pausedElapsed = 0;     // seconds of cycle time completed before the current pause
    this.running = false;
  }

  get cycleSec() { return 60 / this.rateBpm; }

  start(now) {
    this.startedAt = now - this.pausedElapsed * 1000;
    this.running = true;
  }

  pause(now) {
    if (!this.running) return;
    this.pausedElapsed = this.elapsedSec(now);
    this.running = false;
  }

  reset() {
    this.startedAt = null;
    this.pausedElapsed = 0;
    this.running = false;
  }

  /**
   * Change rate without a discontinuity in phase.
   *
   * Naively reassigning the rate would jump the pacer mid-breath. The start instant is shifted
   * so the current position within the cycle is preserved, which matters during the resonance
   * assessment where rate changes between stages.
   */
  setRate(rateBpm, now) {
    // Both the whole-cycle COUNT and the position within the current cycle have to survive.
    // Keeping only the position rebased elapsed time to less than one cycle, which reset
    // cycleIndex to 0 -- and since the recorder emits a completed breath only when that index
    // rises, per-breath amplitude went silent for a whole stage after every rate change. That
    // is every stage of the resonance assessment, i.e. exactly when it matters most.
    const elapsed = this.elapsedSec(now);
    const cycles = this.cycleSec > 0 ? elapsed / this.cycleSec : 0;
    const whole = Math.floor(cycles);
    const pos = cycles - whole;

    this.rateBpm = rateBpm;
    const rebased = (whole + pos) * this.cycleSec;
    if (this.running) this.startedAt = now - rebased * 1000;
    else this.pausedElapsed = rebased;
  }

  elapsedSec(now) {
    if (this.startedAt === null) return this.pausedElapsed;
    if (!this.running) return this.pausedElapsed;
    return (now - this.startedAt) / 1000;
  }

  /** Position within the current breath, 0 at the start of inhale, wrapping at 1. */
  cyclePosition(now) {
    const e = this.elapsedSec(now);
    const c = this.cycleSec;
    return ((e % c) + c) % c / c;
  }

  cycleIndex(now) {
    return Math.floor(this.elapsedSec(now) / this.cycleSec);
  }

  /** Phase in radians, 0 at the start of inhale. What gets recorded alongside each beat. */
  phase(now) {
    return 2 * Math.PI * this.cyclePosition(now);
  }

  /**
   * Current instruction and target.
   *
   * `target` is a normalised lung-volume-like quantity in 0..1 that the visual follows:
   * 0 fully exhaled, 1 fully inhaled.
   */
  state(now) {
    const pos = this.cyclePosition(now);
    const inh = this.inhaleFraction;
    const h1 = this.holdAfterInhale;
    const h2 = this.holdAfterExhale;
    const exh = Math.max(0.05, 1 - inh - h1 - h2);

    let stage, u, target;
    if (pos < inh) {
      stage = 'inhale';
      u = pos / inh;
      target = raisedCosine(u);
    } else if (pos < inh + h1) {
      stage = 'hold-in';
      u = (pos - inh) / h1;
      target = 1;
    } else if (pos < inh + h1 + exh) {
      stage = 'exhale';
      u = (pos - inh - h1) / exh;
      target = 1 - raisedCosine(u);
    } else {
      stage = 'hold-out';
      u = (pos - inh - h1 - exh) / Math.max(1e-9, h2);
      target = 0;
    }

    const secondsLeftInStage = (() => {
      const c = this.cycleSec;
      if (stage === 'inhale') return (inh - pos) * c;
      if (stage === 'hold-in') return (inh + h1 - pos) * c;
      if (stage === 'exhale') return (inh + h1 + exh - pos) * c;
      return (1 - pos) * c;
    })();

    return {
      stage,
      stageProgress: u,
      target,
      cyclePosition: pos,
      phase: 2 * Math.PI * pos,
      cycleIndex: this.cycleIndex(now),
      secondsLeftInStage,
      rateBpm: this.rateBpm,
      inhaleSec: inh * this.cycleSec,
      exhaleSec: exh * this.cycleSec
    };
  }

  /**
   * Breath cycle spans, in session-elapsed seconds, over [fromSec, toSec).
   * Used to slice the beat record per breath for RSA amplitude.
   */
  cycleBoundaries(fromSec, toSec) {
    const c = this.cycleSec;
    const out = [];
    let k = Math.floor(fromSec / c);
    while (k * c < toSec) {
      const start = k * c;
      const end = start + c;
      if (end > fromSec) out.push({ start, end, index: k });
      k++;
    }
    return out;
  }
}

/**
 * Audio cues on the WebAudio clock.
 *
 * Tones are scheduled ahead of time against `AudioContext.currentTime` rather than fired from
 * an animation frame, so they stay steady even when the frame rate does not. A cue that
 * arrives late is worse than no cue: the user follows the sound.
 */
export class PacerAudio {
  constructor({ lookaheadSec = 0.25 } = {}) {
    this.ctx = null;
    this.lookaheadSec = lookaheadSec;
    this.enabled = false;
    this._scheduledUpTo = -1;
    this.volume = 0.15;
  }

  async enable() {
    if (!this.ctx) {
      const Ctx = window.AudioContext ?? window.webkitAudioContext;
      if (!Ctx) return false;
      this.ctx = new Ctx();
    }
    await this.ctx.resume();
    this.enabled = true;
    return true;
  }

  disable() {
    this.enabled = false;
  }

  /**
   * Schedule any cues falling inside the lookahead window. Call once per animation frame;
   * it is idempotent and will not double-schedule a cycle.
   */
  schedule(pacer, now) {
    if (!this.enabled || !this.ctx || !pacer.running) return;
    const c = pacer.cycleSec;
    const elapsed = pacer.elapsedSec(now);
    const horizon = elapsed + this.lookaheadSec;

    // Cue boundaries as absolute session times: inhale start and exhale start of each cycle.
    let k = Math.floor(elapsed / c);
    for (let i = 0; i < 3; i++, k++) {
      const inhaleAt = k * c;
      const exhaleAt = k * c + (pacer.inhaleFraction + pacer.holdAfterInhale) * c;
      for (const [at, freq] of [[inhaleAt, 528], [exhaleAt, 396]]) {
        if (at <= this._scheduledUpTo || at < elapsed - 0.05 || at > horizon) continue;
        this._tone(freq, this.ctx.currentTime + (at - elapsed));
        this._scheduledUpTo = at;
      }
    }
  }

  _tone(freq, when) {
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    // Short, soft, with a fade so there is no click at either end.
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(this.volume, when + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.30);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(when);
    osc.stop(when + 0.32);
  }

  reset() {
    this._scheduledUpTo = -1;
  }
}
