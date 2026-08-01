// The resonance score, 0 to 10, as a plain arc.
//
// Deliberately one colour rather than a red/amber/green sweep. A coloured band would read as a
// readiness verdict, and this app does not have one by design (plan section 3). The arc shows
// concentration of the heart-rate spectrum at the breathing peak, nothing more.
//
// When the value is withheld — too many artifacts, too long a gap, no peak in the search band —
// the arc empties and the caller shows the reason. It never holds a stale number on screen.

import { prepare, label } from './canvas.js';
import { palette, alpha } from './palette.js';

export class ScoreGauge {
  constructor(canvas) {
    this.canvas = canvas;
    this.shown = 0;
    this.target = 0;
    this.valid = false;
    this.lastAt = null;
  }

  /** @param {number|null} score 0..10, or null when there is no valid value */
  set(score) {
    this.valid = Number.isFinite(score);
    this.target = this.valid ? Math.max(0, Math.min(10, score)) : 0;
  }

  render() {
    const p = prepare(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const c = palette();

    const now = performance.now();
    const dt = this.lastAt === null ? 0.016 : Math.min(0.4, (now - this.lastAt) / 1000);
    this.lastAt = now;
    this.shown += (this.target - this.shown) * (1 - Math.exp(-dt / 0.45));

    const cx = w / 2;
    const cy = h - 12;
    const r = Math.min(w / 2 - 12, h - 24);
    if (r <= 6) return;
    const start = Math.PI;
    const end = 2 * Math.PI;

    ctx.lineWidth = 10;
    ctx.lineCap = 'round';

    ctx.strokeStyle = alpha(c.muted, 0.18);
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, end);
    ctx.stroke();

    if (this.valid || this.shown > 0.02) {
      ctx.strokeStyle = this.valid ? c.accent : alpha(c.muted, 0.4);
      ctx.beginPath();
      ctx.arc(cx, cy, r, start, start + (end - start) * (this.shown / 10));
      ctx.stroke();
    }

    ctx.lineCap = 'butt';
    for (const v of [0, 5, 10]) {
      const a = start + (end - start) * (v / 10);
      const x = cx + Math.cos(a) * (r + 14);
      const y = cy + Math.sin(a) * (r + 14);
      label(ctx, String(v), x, y, { color: c.muted, align: v === 0 ? 'left' : v === 10 ? 'right' : 'center', size: 10 });
    }
  }
}
