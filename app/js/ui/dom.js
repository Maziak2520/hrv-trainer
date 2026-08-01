// Minimal DOM helpers. No framework: the whole UI is a few hundred lines of element building,
// and a dependency here would be the thing that stops this app running in five years.

/**
 * Build an element.
 *
 * Text is always set through textContent — nothing in this app ever writes markup from data,
 * so there is no path from a session note into the DOM as HTML.
 */
export function el(tag, props = null, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k === 'style') node.setAttribute('style', v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
  }
  appendAll(node, children);
  return node;
}

function appendAll(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) appendAll(node, child);
    else if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** Set textContent only when it changed. Called every animation frame, so it matters. */
export function setText(node, text) {
  const s = text === null || text === undefined ? '' : String(text);
  if (node.textContent !== s) node.textContent = s;
}

export function show(node, visible) {
  if (node.hidden === !visible) return;
  node.hidden = !visible;
}

/** mm:ss */
export function fmtClock(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A number with a fixed number of decimals, or an em dash when there is nothing to show. */
export function fmt(value, dp = 1) {
  const n = typeof value === 'number' ? value : Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(n)) return '—';
  return n.toFixed(dp);
}

export function num(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : NaN;
}

export function metric(label, valueText, unit = null, extraClass = '') {
  const value = el('div', { class: 'metric-value tnum' }, String(valueText), unit ? el('span', { class: 'unit', text: unit }) : null);
  return {
    node: el('div', { class: `cell ${extraClass}` }, el('div', { class: 'metric-label', text: label }), value),
    value
  };
}

export function fmtDateTime(isoLocal) {
  if (!isoLocal) return '';
  return String(isoLocal).replace('T', ' ').slice(0, 16);
}

export function fmtDuration(sec) {
  const n = num(sec);
  if (!Number.isFinite(n)) return '—';
  const m = Math.round(n / 60);
  return m >= 1 ? `${m} min` : `${Math.round(n)} s`;
}

let toastTimer = null;
export function toast(message, ms = 5000) {
  const node = document.getElementById('toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, ms);
}
