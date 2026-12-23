import { useLayoutEffect, useRef, useState } from 'react';
import { moveColor, inkOn, spct, pct } from './fmt.js';

// Squarified treemap (Bruls et al.): tiles sized by weight, coloured by the
// day move on the original dashboard's −4% … +4% scale.
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((a, it) => a + it.size, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  let rest = items.map(it => ({ ...it, area: it.size * scale }));
  let rx = x, ry = y, rw = w, rh = h;

  const worst = (row, side) => {
    const s = row.reduce((a, r) => a + r.area, 0);
    let mx = 0, mn = Infinity;
    row.forEach(r => { mx = Math.max(mx, r.area); mn = Math.min(mn, r.area); });
    return Math.max((side * side * mx) / (s * s), (s * s) / (side * side * mn));
  };
  const lay = (row) => {
    const s = row.reduce((a, r) => a + r.area, 0);
    if (rw >= rh) {
      const cw = s / rh; let cy = ry;
      row.forEach(r => { const ch = r.area / cw; out.push({ ...r, x: rx, y: cy, w: cw, h: ch }); cy += ch; });
      rx += cw; rw -= cw;
    } else {
      const ch = s / rw; let cx = rx;
      row.forEach(r => { const cw = r.area / ch; out.push({ ...r, x: cx, y: ry, w: cw, h: ch }); cx += cw; });
      ry += ch; rh -= ch;
    }
  };

  let row = [];
  while (rest.length) {
    const side = Math.min(rw, rh);
    const next = rest[0];
    if (!row.length || worst([...row, next], side) <= worst(row, side)) { row.push(next); rest = rest.slice(1); }
    else { lay(row); row = []; }
  }
  if (row.length) lay(row);
  return out;
}

export default function Treemap({ items, height = 340, onPick, when = 'today', share = 'of all baskets' }) {
  const ref = useRef(null);
  const [W, setW] = useState(0);
  const [tip, setTip] = useState(null);

  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el); setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const data = (items || []).filter(i => i.size > 0).sort((a, b) => b.size - a.size);
  const tiles = W ? squarify(data, 0, 0, W, height) : [];

  return (
    <>
      <div className="v2-treemap" ref={ref} style={{ height }} onMouseLeave={() => setTip(null)}>
        {tiles.map(t => {
          const area = t.w * t.h;
          const sz = area < 2600 || t.w < 52 ? 'xs' : area < 7000 || t.w < 80 ? 'sm' : '';
          return (
            <div key={t.key} className={`tm ${sz}`}
              style={{ left: t.x, top: t.y, width: t.w, height: t.h, background: moveColor(t.dayPct), color: inkOn(t.dayPct) }}
              onClick={() => onPick?.(t)}
              onMouseMove={e => setTip({ x: e.clientX, y: e.clientY, t })}>
              <b>{t.label}</b>
              <span>{t.dayPct == null ? '—' : spct(t.dayPct, 2)}</span>
            </div>
          );
        })}
      </div>
      <div className="v2-tmscale">−4% <i /> +4% <span style={{ marginLeft: 'auto' }}>tile size = weight {share}</span></div>
      {tip && (
        <div className="v2-tip" style={{ left: tip.x + 14, top: tip.y - 54 }}>
          <b>{tip.t.name}</b><br />
          {tip.t.sub ? <>{tip.t.sub} · </> : null}{pct(tip.t.wt, 1)} {share}
          {tip.t.dayPct != null && <> · <span className={tip.t.dayPct >= 0 ? 'pos' : 'neg'}>{spct(tip.t.dayPct, 2)} {when}</span></>}
        </div>
      )}
    </>
  );
}
