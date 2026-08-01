// Per-breath RSA amplitude: the fastest feedback in the app, and the one to coach on.
//
// The coherence score cannot tell you that this particular breath was shallow — it lags by its
// 64 s window. This can, one breath later.

import { prepare, label, roundRect } from './canvas.js';
import { palette, alpha } from './palette.js';

const MAX_BARS = 22;

export class AmplitudeBars {
  constructor(canvas) {
    this.canvas = canvas;
  }

  /** @param {Array<{index:number, amplitude:number}>} cycles */
  render(cycles) {
    const p = prepare(this.canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const c = palette();

    const shown = cycles.slice(-MAX_BARS);
    const padBottom = 14;
    const top = 6;
    const plotH = h - padBottom - top;

    ctx.strokeStyle = c.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - padBottom + 0.5);
    ctx.lineTo(w, h - padBottom + 0.5);
    ctx.stroke();

    if (!shown.length) {
      label(ctx, 'after your first full breath', w / 2, h / 2 - 4, { color: c.muted, align: 'center', size: 12 });
      return;
    }

    const amps = shown.map((s) => s.amplitude).filter(Number.isFinite);
    const peak = Math.max(6, Math.max(...amps) * 1.15);
    const slot = w / MAX_BARS;
    const barW = Math.max(4, slot * 0.62);

    // A quiet reference line at the median of what is on screen, so a shallow breath is visible
    // as a departure rather than needing arithmetic.
    const sorted = amps.slice().sort((a, b) => a - b);
    const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    if (med > 0) {
      const y = h - padBottom - (med / peak) * plotH;
      ctx.strokeStyle = alpha(c.muted, 0.6);
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(w, y + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      label(ctx, `median ${med.toFixed(0)}`, w - 2, y - 7, { color: c.muted, align: 'right', size: 10 });
    }

    shown.forEach((s, i) => {
      if (!Number.isFinite(s.amplitude)) return;
      const x = i * slot + (slot - barW) / 2;
      const bh = Math.max(2, (s.amplitude / peak) * plotH);
      const last = i === shown.length - 1;
      ctx.fillStyle = last ? c.accent : alpha(c.accent, 0.45);
      roundRect(ctx, x, h - padBottom - bh, barW, bh, 3);
      ctx.fill();
    });

    label(ctx, `last ${shown.length} breath${shown.length === 1 ? '' : 's'}`, 0, h - 4, { color: c.muted, align: 'left', size: 10, baseline: 'alphabetic' });
  }
}
