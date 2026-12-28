import { useEffect, useMemo, useRef, useState } from 'react';
import { usePeriods, useSide } from './useOverview.js';
import { spct } from './fmt.js';

// "Launch order" on the Overview's Earth cover, in place of the cover's own
// "Orbits, by basket" legend: each basket's satellite lifts off the globe in
// turn, best performer first, and docks in a ranked list at the bottom left.
// The original legend stays in the page, invisible: its satellite pictures are
// reused here, and hover/click on a row are passed on to it, so the orbit still
// lights up and its stock list still opens. Sits beside the cover (never inside
// cover.js's own section, which that script may rebuild) and follows its size;
// hidden while the cover is a strip or on narrow screens.

const METRICS = [
  { k: 'day', label: 'Today' },
  { k: 'm1', label: '1M' },
  { k: 'm3', label: '3M' },
  { k: 'm6', label: '6M' },
  { k: 'y1', label: '1Y' },
  { k: 'max', label: 'Since inception' },
];
const WHEN = { m1: 'last month', m3: 'last 3 months', m6: 'last 6 months', y1: 'last year', max: 'since inception' };
// always opens on PaRRVA verified, since inception; a tab or period picked is not remembered
const OLD_KEYS = ['v2_launch_metric', 'v2_launch_metric2', 'v2_launch_source'];
// PaRRVA-verified figures (percent) come from the report uploaded on the Comparison page, keyed by period;
// the verified tab offers only the periods that file actually has
const VERIFIED_PERIOD = { m1: '1M', m3: '3M', m6: '6M', y1: '1Y', max: 'SI' };
const GAP = 0.85;      // seconds between launches
const FLIGHT = 1.7;    // seconds per flight
const START_DELAY = 0.6;   // after the cover has finished drawing

const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const bez = (a, b, c, d, t) => {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
};

function legendRow(section, name) {
  if (!section) return null;
  for (const row of section.querySelectorAll('.cv-leg .lr')) {
    if ((row.querySelector('span')?.textContent || '').trim() === name) return row;
  }
  return null;
}
const legendIcon = (section, name) => legendRow(section, name)?.querySelector('canvas') || null;

export default function LaunchOrder({ ov, wrapRef }) {
  const periods = usePeriods();
  const r6 = useSide('ret6M', '/basket-period-returns?period=6M');
  const r12 = useSide('ret1Y', '/basket-period-returns?period=1Y');
  const [metric, setMetric] = useState('max');
  const verified = useSide('parrva', '/v2/parrva-returns');
  const [srcPick, setSrcPick] = useState(() => {
    try { OLD_KEYS.forEach(k => localStorage.removeItem(k)); } catch { /* ignore */ }
    return null;
  });
  const r3 = useSide('ret3M', '/basket-period-returns?period=3M');
  const hasVerified = !!verified && Object.keys(verified.returns || {}).length > 0;
  const source = srcPick || (hasVerified ? 'parrva' : 'live');
  // periods present in the verified file (no "Today" there); since inception always offered
  const verifiedKeys = useMemo(() => {
    const have = new Set(Object.values(verified?.returns || {}).flatMap(o => Object.keys(o || {})));
    return METRICS.map(m => m.k).filter(k => k === 'max' || (k !== 'day' && have.has(VERIFIED_PERIOD[k])));
  }, [verified]);
  const shown = source === 'parrva' ? METRICS.filter(m => verifiedKeys.includes(m.k)) : METRICS;
  const period = shown.some(m => m.k === metric) ? metric : 'max';
  const [cashTxt, setCashTxt] = useState('');
  const [box, setBox] = useState(null);        // the cover section's box inside the host
  const [docked, setDocked] = useState(0);     // how many satellites have docked in the current run
  const still = useMemo(() => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches, []);
  const [run, setRun] = useState(0);           // bump to replay
  const overlay = useRef(null);
  const canvas = useRef(null);
  const rowRefs = useRef([]);
  const iconRefs = useRef([]);
  const cashIcon = useRef(null);
  const lastOrder = useRef('');

  const ranked = useMemo(() => {
    const net = (src, k) => { const v = src?.[k]?.net; return v == null ? null : v / 100; };
    const src = { m1: periods.m1, m3: r3, m6: r6, y1: r12, max: periods.max }[period];
    const ver = k => { const v = verified?.returns?.[k]?.[VERIFIED_PERIOD[period]]; return v == null || v === '' ? null : Number(v) / 100; };
    const val = b => (source === 'parrva' ? ver(b.key) : period === 'day' ? b.dayPct : net(src, b.key));
    return (ov?.baskets || [])
      .map(b => ({ key: b.key, name: b.name, v: val(b) }))
      .filter(b => b.v != null && isFinite(b.v))
      .sort((a, b) => b.v - a.v);
  }, [ov, period, source, verified, periods.m1, periods.max, r3, r6, r12]);

  const when = period === 'day'
    ? (ov?.session?.live ? 'today' : (ov?.session?.label || 'today').replace(' close', ''))
    : WHEN[period];
  const footer = source === 'parrva'
    ? `PaRRVA verified · ${period === 'max' && verified?.inception ? `since ${verified.inception}` : WHEN[period]}`
      + `${verified?.asOf ? ` · as of ${verified.asOf}` : ''} · all baskets shown`
    : `not PaRRVA verified · ${when}`;

  // follow the cover section (it can be replaced, resized, or folded into a strip)
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return undefined;
    let sec = null, ro = null, mo = null;
    const measure = () => {
      const s = wrap.querySelector('section.cover');
      if (s !== sec) {
        ro?.disconnect(); mo?.disconnect();
        sec = s;
        if (sec) {
          ro = new ResizeObserver(measure); ro.observe(sec);
          mo = new MutationObserver(measure); mo.observe(sec, { attributes: true, attributeFilter: ['class'] });
        }
      }
      if (!sec) { setBox(null); return; }
      setBox({ top: sec.offsetTop, left: sec.offsetLeft, w: sec.offsetWidth, h: sec.offsetHeight,
        strip: sec.classList.contains('strip') });
    };
    const wo = new MutationObserver(measure);
    wo.observe(wrap, { childList: true });
    measure();
    window.addEventListener('resize', measure);
    return () => { wo.disconnect(); ro?.disconnect(); mo?.disconnect(); window.removeEventListener('resize', measure); };
  }, [wrapRef]);

  const visible = !!box && !box.strip && box.w >= 760;

  // replay when the order itself changes (not on every 2-minute price refresh)
  const order = ranked.map(r => r.key).join('|');
  useEffect(() => {
    if (order && order !== lastOrder.current) { lastOrder.current = order; setRun(x => x + 1); }
  }, [order]);

  // copy each orbit's satellite from the cover's legend into the board rows
  useEffect(() => {
    if (!visible) return undefined;
    let tries = 0, id = 0;
    const paint = () => {
      const sec = wrapRef.current?.querySelector('section.cover');
      let done = 0;
      ranked.forEach((r, i) => {
        const dst = iconRefs.current[i], src = legendIcon(sec, r.name);
        if (!dst) return;
        const g = dst.getContext('2d');
        g.clearRect(0, 0, dst.width, dst.height);
        if (src) { g.drawImage(src, 0, 0, dst.width, dst.height); done++; }
      });
      const cashRow = legendRow(sec, 'Cash'), cdst = cashIcon.current;
      if (cashRow && cdst) {
        const q = cdst.getContext('2d'); q.clearRect(0, 0, cdst.width, cdst.height);
        q.drawImage(cashRow.querySelector('canvas'), 0, 0, cdst.width, cdst.height);
        setCashTxt((cashRow.querySelector('b')?.textContent || '').trim());
      }
      if ((done < ranked.length || !cashRow) && tries++ < 30) id = setTimeout(paint, 350);
    };
    id = setTimeout(paint, 0);
    return () => clearTimeout(id);
  }, [visible, ranked, wrapRef, run]);

  // the launches
  useEffect(() => {
    if (!visible) return undefined;
    const cv = canvas.current, host = overlay.current;
    if (!cv || !host) return undefined;
    if (still) return undefined;
    let raf = 0, wait = 0, cancelled = false;
    // wait for the cover itself: globe loaded and its legend (the satellite pictures) drawn
    const ready = () => {
      const s = wrapRef.current?.querySelector('section.cover');
      return !!s && !!s.querySelector('.cv-leg .lr canvas') && !s.querySelector('.cv-wait');
    };
    const start = () => {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = box.w, H = box.h;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + 'px'; cv.style.height = H + 'px';
    const g = cv.getContext('2d');
    const sec = wrapRef.current?.querySelector('section.cover');
    const cx = W / 2, cy = H / 2, RE = H * 0.2;
    const hostRect = host.getBoundingClientRect();
    const flights = ranked.map((r, i) => {
      const row = rowRefs.current[i];
      const rr = row?.querySelector('canvas')?.getBoundingClientRect();
      const tx = rr ? rr.left - hostRect.left + rr.width / 2 : 60;
      const ty = rr ? rr.top - hostRect.top + rr.height / 2 : H - 260 + i * 24;
      // lift off the top of the globe (slightly fanned so the trails don't overlap),
      // climb, then swing down to the list at the bottom left
      const a = -Math.PI / 2 - 0.3 + i * 0.07;
      const sx = cx + Math.cos(a) * RE * 0.96, sy = cy + Math.sin(a) * RE * 0.96;
      return { sx, sy, c1x: sx - 20, c1y: sy - H * 0.3, c2x: tx + 220, c2y: ty - H * 0.12, tx, ty,
        t0: START_DELAY + i * GAP, icon: legendIcon(sec, r.name), trail: [], done: false };
    });
    const t0 = performance.now();
    let count = 0;
    const draw = now => {
      const t = (now - t0) / 1000;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      let active = false;
      flights.forEach(f => {
        const p = (t - f.t0) / FLIGHT;
        if (p < 0) { active = true; return; }
        if (p >= 1) {
          if (!f.done) { f.done = true; f.doneAt = t; count++; setDocked(count); }
          const k = (t - f.doneAt) / 0.7;                 // docking ring
          if (k < 1) {
            active = true;
            g.strokeStyle = `rgba(231,201,139,${0.75 * (1 - k)})`; g.lineWidth = 1.5;
            g.beginPath(); g.arc(f.tx, f.ty, 8 + 22 * k, 0, Math.PI * 2); g.stroke();
          }
          if (f.trail.length) { f.trail.shift(); active = true; }
        } else {
          active = true;
          const e = ease(p);
          const x = bez(f.sx, f.c1x, f.c2x, f.tx, e), y = bez(f.sy, f.c1y, f.c2y, f.ty, e);
          f.trail.push([x, y]); if (f.trail.length > 26) f.trail.shift();
          f.x = x; f.y = y;
        }
        // exhaust trail
        for (let j = 1; j < f.trail.length; j++) {
          const q = j / f.trail.length;
          g.strokeStyle = `rgba(255,${170 + 60 * q | 0},${90 + 80 * q | 0},${0.55 * q})`;
          g.lineWidth = 0.6 + 2.6 * q;
          g.beginPath(); g.moveTo(...f.trail[j - 1]); g.lineTo(...f.trail[j]); g.stroke();
        }
        if (p >= 0 && p < 1) {
          const glow = g.createRadialGradient(f.x, f.y, 0, f.x, f.y, 14);
          glow.addColorStop(0, 'rgba(255,214,150,.55)'); glow.addColorStop(1, 'rgba(255,214,150,0)');
          g.fillStyle = glow; g.beginPath(); g.arc(f.x, f.y, 14, 0, Math.PI * 2); g.fill();
          if (f.icon) g.drawImage(f.icon, f.x - 17, f.y - 11, 34, 22);
          else { g.fillStyle = '#E7C98B'; g.beginPath(); g.arc(f.x, f.y, 3.5, 0, Math.PI * 2); g.fill(); }
        }
      });
      if (active) raf = requestAnimationFrame(draw);
      else g.clearRect(0, 0, W, H);
    };
    raf = requestAnimationFrame(draw);
    };
    const poll = n => {
      if (cancelled) return;
      if (ready() || n > 240) start();
      else wait = setTimeout(() => poll(n + 1), 250);
    };
    wait = setTimeout(() => { setDocked(0); poll(0); }, 0);
    return () => { cancelled = true; clearTimeout(wait); cancelAnimationFrame(raf); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, run, box?.w, box?.h]);

  if (!box) return null;
  const landed = still ? ranked.length : docked;
  // hover lights the orbit and click opens its stock list, exactly as the cover's own legend did
  const proxy = (e, kind) => {
    const el = e.target.closest?.('[data-leg]');
    if (!el) return;
    const row = legendRow(wrapRef.current?.querySelector('section.cover'), el.dataset.leg);
    if (!row) return;
    if (kind === 'click') { e.stopPropagation(); row.click(); }
    else row.dispatchEvent(new PointerEvent(kind));
  };
  const pickSource = k => setSrcPick(k);
  const pick = k => setMetric(k);

  return (
    <div className="v2-launch" ref={overlay} hidden={!visible}
      style={{ top: box.top, left: box.left, width: box.w, height: box.h }}>
      <canvas ref={canvas} className="v2-launch-cv" />
      <div className="v2-launch-board" onClick={e => proxy(e, 'click')}
        onPointerOver={e => proxy(e, 'pointerenter')} onPointerOut={e => proxy(e, 'pointerleave')}>
        <div className="lh">
          <span>Orbits, best first</span>
          <button title="Launch again" onClick={() => setRun(x => x + 1)}>↻</button>
        </div>
        <div className="ls">
          {[['parrva', 'PaRRVA verified'], ['live', 'Non-PaRRVA verified']].map(([k, label]) => (
            <button key={k} className={source === k ? 'on' : ''} onClick={() => { pickSource(k); setRun(x => x + 1); }}>{label}</button>
          ))}
        </div>
        <div className="lm">
          {shown.map(m => (
            <button key={m.k} className={period === m.k ? 'on' : ''} onClick={() => { pick(m.k); setRun(x => x + 1); }}>{m.label}</button>
          ))}
        </div>
        {ranked.map((r, i) => (
          <div key={r.key} ref={el => { rowRefs.current[i] = el; }}
            className={`lr${i < landed ? ' in' : ''}${i === 0 ? ' top' : ''}`}
            data-leg={r.name} title={`${r.name}: click for its stocks`}>
            <em>{i + 1}</em>
            <canvas ref={el => { iconRefs.current[i] = el; }} width={62} height={40} />
            <span>{r.name}</span>
            <b className={r.v > 0.00005 ? 'up' : r.v < -0.00005 ? 'dn' : ''}>{spct(r.v, period === 'day' || source === 'parrva' ? 2 : 1)}</b>
          </div>
        ))}
        {ranked.length === 0 && <div className="lw">{source === 'parrva'
          ? (verified ? `No PaRRVA-verified ${WHEN[period]} figures added yet.` : 'Loading…')
          : 'Loading returns…'}</div>}
        <div className="lr cash in" data-leg="Cash" title="Cash">
          <em />
          <canvas ref={cashIcon} width={62} height={40} />
          <span>Cash</span>
          <b>{cashTxt}</b>
        </div>
        <div className="lf">{footer}</div>
      </div>
    </div>
  );
}
