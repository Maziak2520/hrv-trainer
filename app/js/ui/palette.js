// Canvas drawing colours, read from the CSS custom properties so light and dark mode are
// defined in exactly one place (css/app.css) and the hand-written canvases follow along.

const NAMES = ['bg', 'surface', 'surface-2', 'text', 'muted', 'line', 'grid', 'accent', 'accent-soft', 'warm', 'good', 'warn', 'bad'];

let cache = null;

function read() {
  const cs = getComputedStyle(document.documentElement);
  const out = {};
  for (const n of NAMES) out[n] = (cs.getPropertyValue(`--${n}`) || '').trim() || '#888888';
  return out;
}

export function palette() {
  if (!cache) cache = read();
  return cache;
}

/** Same colour at a given opacity. Values in app.css are hex, which keeps this simple. */
export function alpha(color, a) {
  const hex = String(color).trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const h = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${a})`;
}

if (typeof window !== 'undefined' && window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { cache = null; });
}
