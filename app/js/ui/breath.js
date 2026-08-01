// The breathing guide.
//
// One expanding and contracting form, driven straight from `pacer.state(now).target`: 0 fully
// exhaled, 1 fully inhaled. Nothing here decides timing — the pacer owns that, from a fixed
// start instant, so a dropped animation frame changes what is drawn and never what is measured.

import { prepare } from './canvas.js';
import { palette, alpha } from './palette.js';

export class BreathGuide {
  constructor(canvas) {
    this.canvas = canvas;
    this.shown = 0;
    this.lastAt = null;
  }

  /**
   * @param {{target:number, cyclePosition:number, running:boolean, stage:string}} state
   */
  render({ target = 0, cyclePosition = 0, running = true } = {}) {
    const p = prepare(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const c = palette();

    // Time-based smoothing, so the form is equally calm at 60 and at 120 Hz. The pacer target is
    // already smooth; this only takes the edge off resumes and rate changes.
    const now = performance.now();
    const dt = this.lastAt === null ? 0.016 : Math.min(0.25, (now - this.lastAt) / 1000);
    this.lastAt = now;
    const k = 1 - Math.exp(-dt / 0.09);
    this.shown += (target - this.shown) * k;
    const v = Math.max(0, Math.min(1, this.shown));

    const cx = w / 2;
    const cy = h / 2;
    const rMax = Math.min(w, h) * 0.42;
    const rMin = rMax * 0.32;
    const r = rMin + (rMax - rMin) * v;

    const accent = running ? c.accent : c.muted;

    // Outer track: the extent of a full breath, so the form has something to fill.
    ctx.strokeStyle = alpha(c.line, running ? 1 : 0.6);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, rMax, 0, Math.PI * 2);
    ctx.stroke();

    // Where we are within this breath, once round the track per cycle.
    if (running) {
      ctx.strokeStyle = alpha(accent, 0.55);
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(cx, cy, rMax, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, Math.min(1, cyclePosition)));
      ctx.stroke();
      ctx.lineCap = 'butt';
    }

    // Soft halo, strongest at full inhale.
    const glow = ctx.createRadialGradient(cx, cy, r * 0.6, cx, cy, r * 1.5);
    glow.addColorStop(0, alpha(accent, 0.20 * (0.35 + 0.65 * v)));
    glow.addColorStop(1, alpha(accent, 0));
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.5, 0, Math.PI * 2);
    ctx.fill();

    // The form itself.
    ctx.fillStyle = alpha(accent, 0.16);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = alpha(accent, 0.9);
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}
