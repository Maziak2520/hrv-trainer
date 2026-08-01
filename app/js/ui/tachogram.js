// The live heart-rate wave. This is the biofeedback.
//
// Instantaneous heart rate (60000/rr) at each beat, scrolling over roughly the last minute, with
// the pacer target drawn faintly behind it. Seeing the heart wave rise and fall with the breath
// is the entire point of the sensor: a metronome alone cannot show it.
//
// Beats the classifier did not pass are drawn as marks and the line is broken across them. It
// never bridges a flagged beat, because a line drawn straight through a missed beat is a picture
// of a smooth wave that did not happen.

import { prepare, label, niceTicks } from './canvas.js';
import { palette, alpha } from './palette.js';
import { OK } from '../rr.js';

const PAD = { left: 42, right: 10, top: 20, bottom: 28 };

export class Tachogram {
  constructor(canvas) {
    this.canvas = canvas;
    this.yMin = null;
    this.yMax = null;
  }

  /**
   * @param {{
   *   beats: {t:ArrayLike<number>, rr:ArrayLike<number>, flags:string[]},
   *   tEnd: number,             // beat-clock time of the last beat, seconds
   *   elapsedNow: number,       // session elapsed seconds, the right edge of the plot
   *   windowSec: number,
   *   breath: Array<{e:number, target:number}>|null,
   *   paused: boolean
   * }} view
   */
  render({ beats, tEnd = 0, elapsedNow = 0, windowSec = 60, breath = null, paused = false }) {
    const p = prepare(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const c = palette();

    const x0 = PAD.left;
    const x1 = w - PAD.right;
    const y0 = PAD.top;
    const y1 = h - PAD.bottom;
    if (x1 <= x0 + 10 || y1 <= y0 + 10) return;

    const tRight = Math.max(elapsedNow, windowSec * 0.25);
    const tLeft = tRight - windowSec;
    const xOf = (tSec) => x0 + ((tSec - tLeft) / (tRight - tLeft)) * (x1 - x0);

    // Beat clock and session clock share a scale but not an origin (the beat clock is the sum of
    // the intervals actually received). Anchor at the right-hand edge so the two never drift apart
    // on screen.
    const offset = tEnd > 0 ? elapsedNow - tEnd : 0;

    // --- vertical range, eased so the axis does not jump on every new beat -------------
    const hrs = [];
    for (let i = 0; i < beats.rr.length; i++) {
      if (beats.flags[i] !== OK) continue;
      const tt = beats.t[i] + offset;
      if (tt < tLeft) continue;
      hrs.push(60000 / beats.rr[i]);
    }
    let lo, hi;
    if (hrs.length >= 2) {
      lo = Math.min(...hrs);
      hi = Math.max(...hrs);
      const span = Math.max(10, hi - lo);
      const mid = (hi + lo) / 2;
      lo = mid - span * 0.62;
      hi = mid + span * 0.62;
    } else {
      lo = 55; hi = 75;
    }
    if (this.yMin === null) { this.yMin = lo; this.yMax = hi; }
    else {
      this.yMin += (lo - this.yMin) * 0.06;
      this.yMax += (hi - this.yMax) * 0.06;
    }
    const yOf = (hr) => y1 - ((hr - this.yMin) / (this.yMax - this.yMin)) * (y1 - y0);

    // --- the breath, behind everything ------------------------------------------------
    if (breath && breath.length > 1) {
      ctx.beginPath();
      ctx.moveTo(xOf(Math.max(tLeft, breath[0].e)), y1);
      let any = false;
      for (const s of breath) {
        if (s.e < tLeft - 1) continue;
        ctx.lineTo(xOf(s.e), y1 - Math.max(0, Math.min(1, s.target)) * (y1 - y0) * 0.94);
        any = true;
      }
      if (any) {
        ctx.lineTo(xOf(breath[breath.length - 1].e), y1);
        ctx.closePath();
        ctx.fillStyle = alpha(c.accent, 0.10);
        ctx.fill();
      }
    }

    // --- grid -------------------------------------------------------------------------
    ctx.strokeStyle = c.grid;
    ctx.lineWidth = 1;
    for (const v of niceTicks(this.yMin, this.yMax, 4)) {
      const y = Math.round(yOf(v)) + 0.5;
      if (y < y0 || y > y1) continue;
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(x1, y);
      ctx.stroke();
      label(ctx, String(Math.round(v)), x0 - 6, y, { color: c.muted, align: 'right', size: 11 });
    }
    ctx.strokeStyle = c.line;
    ctx.beginPath();
    ctx.moveTo(x0, y1 + 0.5);
    ctx.lineTo(x1, y1 + 0.5);
    ctx.stroke();

    label(ctx, 'beats/min', 0, y0 - 8, { color: c.muted, align: 'left', size: 10, baseline: 'alphabetic' });
    label(ctx, `last ${Math.round(windowSec)} s`, x1, y1 + 12, { color: c.muted, align: 'right', size: 11, baseline: 'top' });
    if (breath && breath.length > 1) {
      label(ctx, 'shaded: the breath you were asked for', x0 + 2, y1 + 12, { color: c.muted, align: 'left', size: 11, baseline: 'top' });
    }

    // --- the wave ---------------------------------------------------------------------
    ctx.strokeStyle = paused ? alpha(c.muted, 0.8) : c.text;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let drawing = false;
    const marks = [];
    for (let i = 0; i < beats.rr.length; i++) {
      const tt = beats.t[i] + offset;
      if (tt < tLeft) continue;
      const x = xOf(tt);
      if (beats.flags[i] !== OK) {
        marks.push({ x, flag: beats.flags[i] });
        drawing = false;
        continue;
      }
      const y = yOf(60000 / beats.rr[i]);
      if (!drawing) { ctx.moveTo(x, y); drawing = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Flagged beats: shown, never silently smoothed over.
    for (const m of marks) {
      ctx.strokeStyle = alpha(c.bad, 0.85);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(m.x, y0 + 2);
      ctx.lineTo(m.x, y1 - 2);
      ctx.stroke();
      ctx.fillStyle = c.bad;
      ctx.beginPath();
      ctx.arc(m.x, y0 + 6, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (marks.length) {
      label(ctx, `${marks.length} beat${marks.length === 1 ? '' : 's'} not usable`, x1, y0 + 6, { color: c.bad, align: 'right', size: 11 });
    }

    if (beats.rr.length < 2) {
      label(ctx, 'waiting for beats', (x0 + x1) / 2, (y0 + y1) / 2, { color: c.muted, align: 'center', size: 13 });
    }
  }
}
