// Number formatting for the v2 look -- Indian grouping, "−" minus, fractions in (0.012 = 1.2%).

export function inr(n, d = 0) {
  if (n == null || !isFinite(n)) return '—';
  const neg = n < 0; n = Math.abs(n);
  let [i, f] = n.toFixed(d).split('.');
  if (i.length > 3) { const last = i.slice(-3); let rest = i.slice(0, -3); rest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ','); i = rest + ',' + last; }
  return (neg ? '−' : '') + i + (f ? '.' + f : '');
}

export function pct(x, d = 1, sign = false) {
  if (x == null || !isFinite(x)) return '—';
  const v = +(x * 100).toFixed(d);
  if (v === 0) return (0).toFixed(d) + '%';
  return (v < 0 ? '−' : sign && v > 0 ? '+' : '') + Math.abs(v).toFixed(d) + '%';
}
export const spct = (x, d = 1) => pct(x, d, true);
export const px = p => (p == null || !isFinite(p)) ? '—' : inr(p, p >= 1000 ? 0 : p >= 100 ? 1 : 2);
export const cls = x => x == null ? '' : x > 0.00005 ? 'pos' : x < -0.00005 ? 'neg' : '';

export const shortName = n => String(n || '')
  .replace(/\b(Limited|Ltd\.?|Industries|Company|Corporation)\b/g, '')
  .replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim();

// Treemap colour for a day move: −4% … +4% across the same five stops the
// original dashboard uses, blended in linear RGB.
const STOPS = [[-0.04, [0xB4, 0x37, 0x2E]], [-0.02, [0xD8, 0x8A, 0x80]], [0, [0xC9, 0xCC, 0xD3]], [0.02, [0x7E, 0xBD, 0x98]], [0.04, [0x1F, 0x7A, 0x4A]]];
export function moveColor(x) {
  if (x == null || !isFinite(x)) return '#C9CCD3';
  const v = Math.max(-0.04, Math.min(0.04, x));
  for (let i = 0; i < STOPS.length - 1; i++) {
    const [a, ca] = STOPS[i], [b, cb] = STOPS[i + 1];
    if (v <= b) {
      const t = (v - a) / (b - a);
      const c = ca.map((c0, k) => Math.round(c0 + (cb[k] - c0) * t));
      return `rgb(${c.join(',')})`;
    }
  }
  return 'rgb(31,122,74)';
}
export const inkOn = x => (x != null && Math.abs(x) >= 0.012 ? '#fff' : '#1D1D1F');

export function istClock() {
  const n = new Date(Date.now() + (new Date().getTimezoneOffset() + 330) * 60000);
  return {
    date: n.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }),
    time: n.toTimeString().slice(0, 5),
  };
}

export const fmtDate = iso => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '—';
