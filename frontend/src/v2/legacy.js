// Runs the welcome screen and the Earth cover from the "ajay portfolio"
// dashboard (vendor/splash.js, vendor/cover.js) inside this React app.
// Those are plain scripts that expect a few global helpers (esc, pct, money,
// GET, S ...) from that app's core.js -- defined here -- and are injected once
// as classic <script>s so their top-level declarations stay global.
import splashSrc from './vendor/splash.js?raw';
import coverSrc from './vendor/cover.js?raw';
import './vendor/splash.css';
import './vendor/cover.css';
import earthDay from './vendor/earth-day.jpg?url';
import earthNight from './vendor/earth-night.jpg?url';
import earthTopo from './vendor/earth-topo.jpg?url';
import earthWater from './vendor/earth-water.jpg?url';

const PSEUDO_AUM = 1e7;   // baskets are weights, not money: weights are scaled to this so the scripts' maths work

let installed = false;
let latest = null;        // the last /api/v2/overview payload handed to the scripts

function installHelpers() {
  const w = window;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function inr(n, d = 0) {
    if (n == null || !isFinite(n)) return '—';
    const neg = n < 0; n = Math.abs(n);
    let [i, f] = n.toFixed(d).split('.');
    if (i.length > 3) { const last = i.slice(-3); let rest = i.slice(0, -3); rest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ','); i = rest + ',' + last; }
    return (neg ? '−' : '') + i + (f ? '.' + f : '');
  }
  function money(n, opt = {}) {
    if (n == null || !isFinite(n)) return '—';
    const a = Math.abs(n), s = a < 0.5 ? '' : n < 0 ? '−' : (opt.sign && n > 0 ? '+' : '');
    if (a >= 1e7) return s + '₹' + (a / 1e7).toFixed(a >= 1e9 ? 0 : a >= 1e8 ? 1 : 2) + ' Cr';
    if (a >= 1e5) return s + '₹' + (a / 1e5).toFixed(1) + ' L';
    return s + '₹' + inr(a, 0);
  }
  function pct(x, d = 1, sign = false) {
    if (x == null || !isFinite(x)) return '—';
    const v = +(x * 100).toFixed(d);
    if (v === 0) return (0).toFixed(d) + '%';
    return (v < 0 ? '−' : sign && v > 0 ? '+' : '') + Math.abs(v).toFixed(d) + '%';
  }
  const istNow = () => new Date(Date.now() + (new Date().getTimezoneOffset() + 330) * 60000);
  // ajay charts.js PAL: series colours, used by the cover when two orbits would share one
  const PAL = ['#1F3A8A', '#2E9C8F', '#B8913F', '#C2577A', '#6E59C8', '#4C8BD6', '#7A8B3A', '#D0783A', '#3F7F5F', '#9A4F96', '#5E6B7D', '#A3612F'];
  Object.assign(w, {
    palette: i => PAL[i % PAL.length],
    esc, inr, money, pct,
    spct: (x, d = 1) => pct(x, d, true),
    px: p => (p == null || !isFinite(p)) ? '—' : inr(p, p >= 1000 ? 0 : p >= 100 ? 1 : 2),
    tk: s => String(s || '').split(':').pop(),
    shortName: n => String(n || '').replace(/\b(Limited|Ltd\.?|Industries|Company|Corporation|India)\b/g, '').replace(/\(\s*\)/g, '').replace(/\s+/g, ' ').trim(),
    istNow,
    istStamp: () => { const n = istNow(); return { date: n.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }), time: n.toTimeString().slice(0, 5), hour: n.getHours() }; },
    $: (sel, root = document) => root.querySelector(sel),
    $$: (sel, root = document) => Array.from(root.querySelectorAll(sel)),
    toast: msg => window.dispatchEvent(new CustomEvent('v2-toast', { detail: msg })),
    refreshView: () => window.dispatchEvent(new Event('v2-cover-refresh')),
    S: { settings: { brand: 'Niveshaay', owner: '', splash: 'daily' }, status: { market_open: false }, view: 'fund' },
    GET: async (url) => {
      if (url === '/api/fund') return splashFund(latest);
      throw new Error('not available in v2: ' + url);
    },
    V2_EARTH: { 'earth-day.jpg': earthDay, 'earth-night.jpg': earthNight, 'earth-topo.jpg': earthTopo, 'earth-water.jpg': earthWater },
    V2_SHARE: 'of all baskets',
    // short basket names written on the orbits of the all-baskets cover
    V2_RING_LABEL: name => ({ 'Mid & Small Cap': 'Mid & Small', 'Green Energy': 'Green Energy', 'Trends Triology': 'Trilogy',
      'Trends Trilogy': 'Trilogy', 'Techstack': 'Techstack', 'Make in India': 'Make in India', 'Consumer Trends': 'Consumer',
      'IPO Basket': 'IPO' }[name] || name),
    V2_CASH_TXT: v => ((v || 0) / PSEUDO_AUM * 100).toFixed(1) + '% cash',
    V2_SPLASH_FIG: (el, f) => {
      const t = f.totals || {};
      const v = el.querySelector('.sp-fig .v'), d = el.querySelector('.sp-fig .d');
      if (t.dayPct == null) { v.textContent = '—'; d.textContent = ''; return; }
      const sign = t.dayPct > 0 ? '+' : t.dayPct < 0 ? '−' : '';
      v.innerHTML = `${sign}${Math.abs(t.dayPct * 100).toFixed(2)}<small>% ${esc(t.when || 'today')}</small>`;
      d.innerHTML = `average basket move &nbsp;·&nbsp; <span class="up">${t.up} up</span> · <span class="dn">${t.down} down</span> &nbsp;·&nbsp; <b>${t.stocks}</b> stocks in <b>${t.books}</b> baskets`;
    },
  });
}

function inject(src, name) {
  const s = document.createElement('script');
  s.textContent = `${src}\n//# sourceURL=v2-${name}.js`;
  document.head.appendChild(s);
}

export function ensureLegacy() {
  if (installed) return;
  installed = true;
  installHelpers();
  inject(splashSrc, 'splash');
  // cover.js keeps its running cover between hash-route visits; under React
  // routing every visit mounts a fresh host, so expose a way to forget it.
  inject(`${coverSrc}\nwindow.v2CoverReset = function () { COVER.sig = ''; COVER.node = null; };`, 'cover');
}

export function coverIsOff(kind = 'fund') {
  try { return localStorage.getItem(kind === 'book' ? 'pf_cover_bk' : 'pf_cover') === 'off'; } catch { return false; }
}
export function setCoverOn(kind = 'fund') {
  try { localStorage.removeItem(kind === 'book' ? 'pf_cover_bk' : 'pf_cover'); } catch { /* ignore */ }
  window.dispatchEvent(new Event('v2-cover-refresh'));
}

// ── data adapters ──────────────────────────────────────────────────────────

function splashFund(ov) {
  if (!ov) return { totals: {}, indices: [], holdings: [] };
  const t = ov.totals || {};
  return {
    totals: {
      aum: PSEUDO_AUM, dayPl: 0, dayPct: t.dayPct, stocks: t.stocks, books: t.baskets,
      up: t.up, down: t.down, priced: true, when: ov.session?.live ? 'today' : (ov.session?.label || 'today'),
    },
    indices: ov.indices || [],
    holdings: (ov.stocks || []).filter(s => !s.cash).map(s => ({
      ticker: s.code, symbol: s.code, name: s.name, sector: s.baskets.map(b => b.name).join(', '),
      wt: s.wt, value: s.wt * PSEUDO_AUM, dayPct: s.dayPct, price: s.price,
    })),
  };
}

export function coverData(ov, onlyKey) {
  const bs = (ov?.baskets || []).filter(b => !onlyKey || b.key === onlyKey);
  const n = onlyKey ? 1 : (bs.length || 1);
  const holdings = [];
  let cash = 0;
  const cashBy = [];
  bs.forEach(b => {
    b.holdings.forEach(h => {
      if (h.cash) { cash += h.wt / n; return; }
      // wt (divided by the number of baskets) only sizes the satellites; bwt is the
      // stock's real weight inside its basket -- the figure shown in the panel and tooltip
      holdings.push({ symbol: h.code, ticker: h.code, name: h.name, sector: b.name, wt: h.wt / n,
        bwt: onlyKey ? undefined : h.wt, value: (h.wt / n) * PSEUDO_AUM, dayPct: h.dayPct, nBooks: 0 });
    });
    // fund view: each basket's own cash weight (e.g. 8.0% of Trends Trilogy), not divided
    if (b.cashWt > 0) cashBy.push([b.name, (onlyKey ? b.cashWt / n : b.cashWt) * PSEUDO_AUM]);
  });
  const label = ov?.session?.live ? 'today' : (ov?.session?.label || 'today').replace(' close', '');
  return {
    kind: onlyKey ? 'book' : 'fund', id: onlyKey || '',
    title: onlyKey ? (bs[0]?.name || '') : 'Niveshaay · all baskets',
    downLabel: onlyKey ? 'Holdings' : 'Overview', share: onlyKey ? 'of the basket' : 'of all baskets', when: label,
    aum: PSEUDO_AUM, cash: cash * PSEUDO_AUM, cashBy: cashBy.sort((a, b) => b[1] - a[1]), holdings,
  };
}

// ── entry points used by the React pages ───────────────────────────────────

export function setLegacyData(ov, firstName) {
  latest = ov;
  ensureLegacy();
  window.S.settings.owner = firstName || '';
  window.S.status.market_open = !!ov?.session?.marketOpen;
}

export function showWelcome(force = false) {
  ensureLegacy();
  if (typeof window.showSplash === 'function') window.showSplash(force);
}

// `wrap` is an empty element React renders and never touches again; the cover's
// own <section> lives inside it, so cover.js may replace it freely.
export function mountEarthCover(wrap, data, kind = 'fund') {
  ensureLegacy();
  if (!wrap || typeof window.mountCover !== 'function') return;
  let host = wrap.querySelector('section.cover');
  if (!host) {
    window.v2CoverReset?.();
    host = document.createElement('section');
    host.className = 'cover';
    host.id = 'cover';
    host.dataset.kind = kind;
    wrap.appendChild(host);
  }
  host._data = data;
  window.mountCover(host, data);
}

export function stopEarthCover(wrap) {
  const box = wrap?.querySelector?.('.cv-orb');
  if (box && typeof window.coverStop === 'function') window.coverStop(box);
  window.v2CoverReset?.();
}
