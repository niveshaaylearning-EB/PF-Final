// Basket analyser maths. Every series is [[isoDate, value], ...] ascending.
// Comparisons use month-end values so daily series (our baskets, mutual funds,
// indices) and monthly ones (PMS, from APMI) are measured on the same footing.
// Returns are fractions (0.12 = 12%).

const DAY = 86400000;
const ym = d => d.slice(0, 7);
const yearsBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / (365.25 * DAY);

export const prevMonth = m => {
  let [y, mo] = m.split('-').map(Number);
  mo -= 1; if (mo === 0) { mo = 12; y -= 1; }
  return `${y}-${String(mo).padStart(2, '0')}`;
};
export const addMonths = (m, n) => {
  let [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};

// last value of every calendar month: { '2024-03': 123.4, ... }. The latest
// month only counts if it is complete (last date in the last week of the month),
// otherwise month-to-date would be compared with full months.
export function monthEnds(series) {
  const out = {};
  for (const [d, v] of series) if (v != null && isFinite(v)) out[ym(d)] = v;
  const keys = Object.keys(out).sort();
  if (keys.length) {
    const lastDate = series[series.length - 1][0];
    const [y, m] = keys[keys.length - 1].split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (Number(lastDate.slice(8, 10)) < dim - 6) delete out[keys[keys.length - 1]];
  }
  return out;
}

// { month: return over that month } for months whose previous month-end exists
export function monthlyReturns(me) {
  const r = {};
  for (const m of Object.keys(me).sort()) {
    const p = me[prevMonth(m)];
    if (p) r[m] = me[m] / p - 1;
  }
  return r;
}

// value on or just before `iso` (series ascending)
export function valueAt(series, iso) {
  let lo = 0, hi = series.length - 1, ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid][0] <= iso) { ans = series[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

const isoMinus = (iso, months) => {
  const d = new Date(iso + 'T00:00:00Z');
  const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - months);
  const dim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, dim));
  return d.toISOString().slice(0, 10);
};

export const PERIODS = [
  { k: '1M', m: 1 }, { k: '3M', m: 3 }, { k: '6M', m: 6 }, { k: '1Y', m: 12 },
  { k: '2Y', m: 24 }, { k: '3Y', m: 36 }, { k: '5Y', m: 60 }, { k: 'SI', m: null },
];

// point-to-point trailing returns ending at `end` (default: the series' last date);
// over a year they are annualised (CAGR), the same convention APMI and AMFI use
export function trailing(series, end) {
  if (!series?.length) return {};
  const last = end ? valueAt(series, end) : series[series.length - 1];
  if (!last) return {};
  const first = series[0];
  const out = { asOf: last[0] };
  for (const { k, m } of PERIODS) {
    let start;
    if (m == null) start = first;
    else {
      const target = isoMinus(last[0], m);
      if (target < first[0]) { out[k] = null; continue; }
      start = valueAt(series, target);
      // a monthly series must have a point at (about) that month-end
      if (!start || (Date.parse(target) - Date.parse(start[0])) / DAY > 8) { out[k] = null; continue; }
    }
    const yrs = yearsBetween(start[0], last[0]);
    const tot = last[1] / start[1] - 1;
    out[k] = yrs > 1.0001 ? Math.pow(1 + tot, 1 / yrs) - 1 : tot;
  }
  return out;
}

const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const std = a => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const cov = (a, b) => { const ma = mean(a), mb = mean(b); return a.reduce((s, x, i) => s + (x - ma) * (b[i] - mb), 0) / (a.length - 1); };
const median = a => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

// drawdown path from an index path [[label, value], ...]
export function drawdowns(path) {
  let peak = -Infinity, peakAt = null, max = 0, maxAt = null, maxPeakAt = null;
  let longest = 0, runStart = null;
  const dd = path.map(([lab, v], i) => {
    if (v >= peak) {
      if (runStart != null) longest = Math.max(longest, i - runStart);
      peak = v; peakAt = lab; runStart = null;
    } else if (runStart == null) runStart = i - 1;
    const d = v / peak - 1;
    if (d < max) { max = d; maxAt = lab; maxPeakAt = peakAt; }
    return [lab, d];
  });
  const open = runStart != null ? path.length - 1 - runStart : 0;
  return { dd, max, maxAt, maxPeakAt, current: dd.length ? dd[dd.length - 1][1] : null,
    longestUnder: Math.max(longest, open), currentUnder: open };
}

// stats over aligned monthly returns r (array of fractions), rf = annual risk-free
export function riskStats(r, rf) {
  const n = r.length;
  if (n < 2) return null;
  const growth = r.reduce((g, x) => g * (1 + x), 1);
  const cagr = Math.pow(growth, 12 / n) - 1;
  const vol = std(r) * Math.sqrt(12);
  const rfm = Math.pow(1 + rf, 1 / 12) - 1;
  const down = Math.sqrt(r.reduce((s, x) => s + Math.min(0, x - rfm) ** 2, 0) / n) * Math.sqrt(12);
  const path = [['start', 1]]; let v = 1; r.forEach((x, i) => { v *= 1 + x; path.push([i, v]); });
  const d = drawdowns(path);
  const pos = r.filter(x => x > 0).length;
  const gains = r.filter(x => x > 0), losses = r.filter(x => x < 0);
  return {
    months: n, total: growth - 1, cagr, vol, downside: down,
    sharpe: vol ? (cagr - rf) / vol : null,
    sortino: down ? (cagr - rf) / down : null,
    maxDD: d.max, calmar: d.max ? cagr / Math.abs(d.max) : null,
    longestUnder: d.longestUnder,
    best: Math.max(...r), worst: Math.min(...r), avg: mean(r), median: median(r),
    positive: pos / n,
    gainLoss: gains.length && losses.length ? mean(gains) / Math.abs(mean(losses)) : null,
  };
}

// relative to a reference, over aligned monthly returns
export function relativeStats(r, b, rf) {
  const n = r.length;
  if (n < 3) return null;
  const rfm = Math.pow(1 + rf, 1 / 12) - 1;
  const varB = cov(b, b);
  const beta = varB ? cov(r, b) / varB : null;
  const sa = std(r), sb = std(b);
  const corr = sa && sb ? cov(r, b) / (sa * sb) : null;
  const alpha = beta == null ? null : (mean(r) - rfm - beta * (mean(b) - rfm)) * 12;
  const diff = r.map((x, i) => x - b[i]);
  const te = std(diff) * Math.sqrt(12);
  const g = a => Math.pow(a.reduce((s, x) => s * (1 + x), 1), 12 / a.length) - 1;
  const up = [], upB = [], dn = [], dnB = [];
  b.forEach((x, i) => { if (x > 0) { up.push(r[i]); upB.push(x); } else if (x < 0) { dn.push(r[i]); dnB.push(x); } });
  const cap = (a, c) => (a.length ? (g(a) / g(c)) : null);
  return {
    beta, alpha, corr, r2: corr == null ? null : corr * corr,
    te, ir: te ? (g(r) - g(b)) / te : null,
    upCapture: cap(up, upB), downCapture: cap(dn, dnB),
    beatRate: diff.filter(x => x > 0).length / n,
    excess: g(r) - g(b),
  };
}

// rolling returns over `win` months (annualised when win > 12), on a month-end map
export function rolling(me, months, win) {
  const out = {};
  for (const m of months) {
    const s = me[addMonths(m, -win)], e = me[m];
    if (s && e) out[m] = win > 12 ? Math.pow(e / s, 12 / win) - 1 : e / s - 1;
  }
  return out;
}

// calendar-year returns from month-ends; the first and last years may be partial
export function calendarYears(me) {
  const keys = Object.keys(me).sort();
  if (!keys.length) return {};
  const out = {};
  const y0 = Number(keys[0].slice(0, 4)), y1 = Number(keys[keys.length - 1].slice(0, 4));
  for (let y = y0; y <= y1; y++) {
    const startKey = me[`${y - 1}-12`] != null ? `${y - 1}-12` : keys.find(k => k.startsWith(String(y)));
    const endKey = [...keys].reverse().find(k => k.startsWith(String(y)));
    if (!startKey || !endKey || startKey === endKey) continue;
    out[y] = { r: me[endKey] / me[startKey] - 1, partial: startKey !== `${y - 1}-12` || endKey !== `${y}-12`,
      from: startKey, to: endKey };
  }
  return out;
}

// ₹amount invested at every month-end in `months` (first to second-last), valued at the last
export function sip(me, months, amount = 10000) {
  if (months.length < 3) return null;
  const flows = [];
  let units = 0;
  months.slice(0, -1).forEach(m => { units += amount / me[m]; flows.push([m, -amount]); });
  const last = months[months.length - 1];
  const value = units * me[last];
  flows.push([last, value]);
  const t = m => { const [y, mo] = m.split('-').map(Number); return y + (mo - 1) / 12; };
  const t0 = t(flows[0][0]);
  const npv = rate => flows.reduce((s, [m, c]) => s + c / Math.pow(1 + rate, t(m) - t0), 0);
  let lo = -0.99, hi = 10;
  for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (npv(mid) > 0) lo = mid; else hi = mid; }
  const invested = amount * (months.length - 1);
  return { invested, value, gain: value - invested, xirr: (lo + hi) / 2 };
}

export function correlation(a, b) {
  if (a.length < 3) return null;
  const sa = std(a), sb = std(b);
  return sa && sb ? cov(a, b) / (sa * sb) : null;
}

// equal-weight blend of several month-end maps, rebalanced monthly, from the
// first month all of them have
export function blend(maps) {
  const rets = maps.map(monthlyReturns);
  const common = Object.keys(rets[0]).filter(m => rets.every(r => r[m] != null)).sort();
  if (!common.length) return {};
  const out = { [prevMonth(common[0])]: 100 };
  let v = 100;
  for (const m of common) { v *= 1 + mean(rets.map(r => r[m])); out[m] = v; }
  return out;
}

// equal-weight blend of several daily series, rebalanced daily. Each one joins
// from its own first day, so the blend runs from the oldest start: on any day
// it holds equal parts of every series live that day.
export function blendDaily(seriesList) {
  const maps = seriesList.map(s => new Map(s));
  const dates = [...new Set(seriesList.flatMap(s => s.map(p => p[0])))].sort();
  if (!dates.length) return [];
  const last = maps.map(() => null);
  let v = 100; const out = [];
  for (const d of dates) {
    const rs = [];
    maps.forEach((m, i) => {
      const x = m.get(d);
      if (x == null) return;
      if (last[i] != null) rs.push(x / last[i] - 1);
      last[i] = x;
    });
    if (out.length && rs.length) v *= 1 + mean(rs);
    if (!out.length || rs.length) out.push([d, v]);
  }
  return out;
}
