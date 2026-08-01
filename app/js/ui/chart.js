// A small hand-written line chart. No chart library: this has to keep working untouched for
// years, and the whole requirement is a few dozen lines of canvas.

import { prepare, label, niceTicks } from './canvas.js';
import { palette, alpha } from './palette.js';

/**
 * @param {HTMLCanvasElement} canvas
 * @param {{
 *   series: Array<{points: Array<[number, number]>, color: string, axis?: 'left'|'right',
 *                  kind?: 'line'|'points'|'both'|'bars', dashed?: boolean, width?: number}>,
 *   leftLabel?: string, rightLabel?: string,
 *   leftDomain?: [number, number], rightDomain?: [number, number],
 *   formatX?: (x:number)=>string, formatLeft?: (v:number)=>string, formatRight?: (v:number)=>string,
 *   empty?: string
 * }} spec
 */
export function drawChart(canvas, spec) {
  const p = prepare(canvas);
  if (!p) return;
  const { ctx, w, h } = p;
  const c = palette();

  const hasRight = spec.series.some((s) => s.axis === 'right' && s.points.length);
  const pad = { left: 46, right: hasRight ? 46 : 12, top: 14, bottom: 26 };
  const x0 = pad.left;
  const x1 = w - pad.right;
  const y0 = pad.top;
  const y1 = h - pad.bottom;
  if (x1 <= x0 + 20 || y1 <= y0 + 20) return;

  const all = spec.series.flatMap((s) => s.points);
  if (!all.length) {
    label(ctx, spec.empty ?? 'no data yet', w / 2, h / 2, { color: c.muted, align: 'center', size: 13 });
    return;
  }

  let xmin = Math.min(...all.map((pt) => pt[0]));
  let xmax = Math.max(...all.map((pt) => pt[0]));
  if (xmax === xmin) { xmin -= 43200000; xmax += 43200000; }
  const padX = (xmax - xmin) * 0.03;
  xmin -= padX; xmax += padX;

  const domainFor = (axis, given) => {
    if (given) return given;
    const vals = spec.series.filter((s) => (s.axis ?? 'left') === axis).flatMap((s) => s.points.map((pt) => pt[1]));
    if (!vals.length) return [0, 1];
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (hi === lo) { lo -= 1; hi += 1; }
    const m = (hi - lo) * 0.12;
    return [lo - m, hi + m];
  };
  const left = domainFor('left', spec.leftDomain);
  const right = hasRight ? domainFor('right', spec.rightDomain) : [0, 1];

  const xOf = (x) => x0 + ((x - xmin) / (xmax - xmin)) * (x1 - x0);
  const yOf = (v, axis) => {
    const d = axis === 'right' ? right : left;
    return y1 - ((v - d[0]) / (d[1] - d[0])) * (y1 - y0);
  };

  // grid and left axis
  ctx.lineWidth = 1;
  for (const v of niceTicks(left[0], left[1], 4)) {
    const y = Math.round(yOf(v, 'left')) + 0.5;
    if (y < y0 - 1 || y > y1 + 1) continue;
    ctx.strokeStyle = c.grid;
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
    label(ctx, (spec.formatLeft ?? defaultFormat)(v), x0 - 6, y, { color: c.muted, align: 'right', size: 11 });
  }
  if (hasRight) {
    for (const v of niceTicks(right[0], right[1], 4)) {
      const y = Math.round(yOf(v, 'right')) + 0.5;
      if (y < y0 - 1 || y > y1 + 1) continue;
      label(ctx, (spec.formatRight ?? defaultFormat)(v), x1 + 6, y, { color: c.muted, align: 'left', size: 11 });
    }
  }

  ctx.strokeStyle = c.line;
  ctx.beginPath();
  ctx.moveTo(x0, y1 + 0.5);
  ctx.lineTo(x1, y1 + 0.5);
  ctx.stroke();

  // x axis labels
  const nX = Math.max(2, Math.min(5, Math.floor((x1 - x0) / 90)));
  for (let i = 0; i <= nX; i++) {
    const x = xmin + ((xmax - xmin) * i) / nX;
    label(ctx, (spec.formatX ?? ((v) => String(Math.round(v))))(x), xOf(x), y1 + 8, {
      color: c.muted, align: i === 0 ? 'left' : i === nX ? 'right' : 'center', size: 11, baseline: 'top'
    });
  }

  // Axis captions sit against the canvas edges, not against the plot: at 10 px they are wider
  // than the tick gutter and would otherwise be clipped.
  if (spec.leftLabel) label(ctx, spec.leftLabel, 0, y0 - 4, { color: c.muted, align: 'left', size: 10, baseline: 'alphabetic' });
  if (spec.rightLabel && hasRight) label(ctx, spec.rightLabel, w, y0 - 4, { color: c.muted, align: 'right', size: 10, baseline: 'alphabetic' });

  // series
  for (const s of spec.series) {
    if (!s.points.length) continue;
    const axis = s.axis ?? 'left';
    const kind = s.kind ?? 'both';
    const pts = s.points.slice().sort((a, b) => a[0] - b[0]);

    if (kind === 'bars') {
      const bw = Math.max(2, Math.min(14, (x1 - x0) / (pts.length * 1.6)));
      ctx.fillStyle = alpha(s.color, 0.7);
      for (const [x, v] of pts) {
        const y = yOf(v, axis);
        ctx.fillRect(xOf(x) - bw / 2, y, bw, Math.max(1, y1 - y));
      }
      continue;
    }

    if (kind === 'line' || kind === 'both') {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width ?? 2;
      ctx.lineJoin = 'round';
      if (s.dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      pts.forEach(([x, v], i) => {
        const px = xOf(x);
        const py = yOf(v, axis);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (kind === 'points' || kind === 'both') {
      ctx.fillStyle = s.color;
      for (const [x, v] of pts) {
        ctx.beginPath();
        ctx.arc(xOf(x), yOf(v, axis), pts.length > 120 ? 1.5 : 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

function defaultFormat(v) {
  const a = Math.abs(v);
  if (a >= 100) return String(Math.round(v));
  if (a >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

export function formatDateTick(ms) {
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
