// "Market flow" -- the holdings of every Niveshaay basket, ranked by today's move and
// flowing into a treemap by sector / industry / basket. Layout and motion ported from
// pharma-market-flow.html; every number here is real (GET /api/v2/flow).
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import { API_BASE } from '../config.js';
import { createFlow } from './flowEngine.js';
import { pct, spct, px, cls, inr, fmtDate } from './fmt.js';

const REFRESH_MS = 120_000;
const MODES = [
  { id: 'industry', label: 'Industry', plural: 'Industries', tip: "NSE's industry (e.g. Industrial Products, Pharmaceuticals & Biotechnology)" },
  { id: 'sector', label: 'Sector', plural: 'Sectors', tip: "NSE's sector (e.g. Capital Goods, Healthcare)" },
  { id: 'basket', label: 'Basket', plural: 'Baskets', tip: 'Each Niveshaay basket; a stock held in several baskets appears in each' },
];
const FLAT = 0.0005;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const crore = v => (v == null ? '—' : v >= 1000 ? `₹${inr(v / 1000, 1)}k Cr` : `₹${inr(v, 0)} Cr`);
const big = v => (v == null ? '—' : v >= 1e7 ? (v / 1e7).toFixed(2) + ' Cr' : v >= 1e5 ? (v / 1e5).toFixed(2) + ' L' : inr(v, 0));
// where today's price sits between the 52-week low and high (0 = at the low, 1 = at the high)
const rangePos = s => (s.hi52 && s.lo52 && s.price && s.hi52 > s.lo52 ? Math.max(0, Math.min(1, (s.price - s.lo52) / (s.hi52 - s.lo52))) : null);

function groupOf(s, mode) {
  if (mode === 'sector') return [s.sector || s.macro || 'Not classified yet'];
  if (mode === 'industry') return [s.industry || 'Not classified yet'];
  return s.baskets.map(b => b.name);
}

function tipHtml(s, rank, n) {
  const c = s.dayPct == null ? 'var(--ink3)' : s.dayPct > FLAT ? 'var(--pos)' : s.dayPct < -FLAT ? 'var(--neg)' : 'var(--ink3)';
  const path = [s.sector, s.industry, s.basic].filter(Boolean).map(esc).join(' › ');
  const bs = s.baskets.map(b => `<div class="kv"><span>${esc(b.name)}</span><b>${pct(b.wt, 1)}</b><span class="${cls(b.sinceBuy)}">${b.sinceBuy == null ? '' : spct(b.sinceBuy, 1) + ' since buy'}</span></div>`).join('');
  const rp = rangePos(s);
  return `<div class="tn"><b>${esc(s.code)}</b> ${esc(s.name)}</div>
    ${path ? `<div class="tk">${path}</div>` : ''}
    <div class="tr"><span>₹${px(s.price)}</span><b style="color:${c}">${spct(s.dayPct, 2)}</b><span class="mut">rank ${rank} / ${n}</span></div>
    <div class="tr mut">Mkt cap ${crore(s.mcapCr)} · P/E ${s.pe ?? '—'} · Delivery ${s.deliv == null ? '—' : s.deliv.toFixed(0) + '%'}</div>
    ${rp != null ? `<div class="tr mut">52-wk ₹${px(s.lo52)} – ₹${px(s.hi52)} · ${Math.round(rp * 100)}% of range</div>` : ''}
    <div class="tb">${bs}</div><div class="hint">Click to pin and see the full card below</div>`;
}

export default function V2Flow() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [mode, setMode] = useState(() => localStorage.getItem('nia_v2_flow_mode') || 'industry');
  const [q, setQ] = useState('');
  const [pinned, setPinned] = useState(null);
  const stageRef = useRef(null), engRef = useRef(null), qRef = useRef(null);

  // data: every 2 min, and every 20 s while the sector details are still being fetched
  useEffect(() => {
    let alive = true, t = 0;
    const load = () => axios.get(`${API_BASE}/v2/flow`).then(r => {
      if (!alive) return;
      setD(r.data); setErr(null);
      t = setTimeout(load, r.data.infoMissing && r.data.infoRefreshing ? 20_000 : REFRESH_MS);
    }).catch(e => { if (alive) { setErr(e.response?.data?.detail || 'Could not load the market flow.'); t = setTimeout(load, 30_000); } });
    load();
    return () => { alive = false; clearTimeout(t); };
  }, []);

  const stocks = useMemo(() => (d?.stocks || []), [d]);
  const bySym = useMemo(() => Object.fromEntries(stocks.map(s => [s.code, s])), [stocks]);

  const groups = useMemo(() => {
    const g = new Map();
    stocks.forEach(s => {
      groupOf(s, mode).forEach(name => {
        if (!g.has(name)) g.set(name, { id: name, name, members: [] });
        const size = mode === 'basket' ? (s.baskets.find(b => b.name === name)?.wt || 0) / (d?.baskets?.length || 1) : s.wt;
        g.get(name).members.push({ sym: s.code, size: Math.max(size, 1e-4) });
      });
    });
    return [...g.values()];
  }, [stocks, mode, d]);

  // the stage
  useEffect(() => {
    if (!stageRef.current) return undefined;
    const eng = createFlow(stageRef.current, { onPin: syms => setPinned(syms), tipHtml });
    engRef.current = eng;
    return () => { eng.destroy(); engRef.current = null; };
  }, [!!d]); // eslint-disable-line react-hooks/exhaustive-deps

  const groupKey = groups.map(g => g.id + ':' + g.members.length).join('|');
  const lastKey = useRef('');
  useEffect(() => {
    const eng = engRef.current;
    if (!eng || !stocks.length) return;
    const rows = stocks.map(s => ({ sym: s.code, chg: (s.dayPct || 0) * 100, price: s.price, raw: s,
      find: [s.name, s.sector, s.industry, s.basic, ...s.baskets.map(b => b.name)].join(' ').toUpperCase() }));
    const rebuild = lastKey.current !== groupKey;
    lastKey.current = groupKey;
    eng.setData(rows, groups, { rebuild });
  }, [stocks, groups, groupKey]);

  useEffect(() => { engRef.current?.search(q); }, [q, d]);
  useEffect(() => { localStorage.setItem('nia_v2_flow_mode', mode); }, [mode]);
  useEffect(() => {
    const on = e => {
      if (e.key === '/' && document.activeElement !== qRef.current && !/input|textarea/i.test(document.activeElement?.tagName || '')) { e.preventDefault(); qRef.current?.focus(); }
      if (e.key === 'Escape') { setQ(''); setPinned(null); engRef.current?.clear(); qRef.current?.blur(); }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  const stats = useMemo(() => {
    const priced = stocks.filter(s => s.dayPct != null);
    const adv = priced.filter(s => s.dayPct > FLAT).length, dec = priced.filter(s => s.dayPct < -FLAT).length;
    const avg = priced.length ? priced.reduce((a, s) => a + s.dayPct, 0) / priced.length : null;
    const wsum = priced.reduce((a, s) => a + s.wt, 0) || 1;
    const wavg = priced.length ? priced.reduce((a, s) => a + s.wt * s.dayPct, 0) / wsum : null;
    return { n: stocks.length, adv, dec, unc: priced.length - adv - dec, ad: dec ? adv / dec : adv, avg, wavg };
  }, [stocks]);

  const table = useMemo(() => groups.map(g => {
    const ms = g.members.map(m => ({ ...m, s: bySym[m.sym] })).filter(m => m.s);
    const w = ms.reduce((a, m) => a + m.size, 0) || 1;
    const pr = ms.filter(m => m.s.dayPct != null);
    const sorted = [...pr].sort((a, b) => b.s.dayPct - a.s.dayPct);
    return {
      name: g.name, n: ms.length, wt: ms.reduce((a, m) => a + m.size, 0),
      move: pr.length ? pr.reduce((a, m) => a + m.size * m.s.dayPct, 0) / (pr.reduce((a, m) => a + m.size, 0) || 1) : null,
      up: pr.filter(m => m.s.dayPct > FLAT).length, down: pr.filter(m => m.s.dayPct < -FLAT).length,
      best: sorted[0]?.s, worst: sorted.length > 1 ? sorted[sorted.length - 1].s : null, syms: ms.map(m => m.sym), w,
    };
  }).sort((a, b) => b.wt - a.wt), [groups, bySym]);
  const totW = table.reduce((a, r) => a + r.wt, 0) || 1;

  const card = pinned && pinned.length === 1 ? bySym[pinned[0]] : null;
  const pinGroup = syms => { engRef.current?.pin(syms); setPinned(syms); };

  if (err && !d) return <div className="v2-panel"><p className="v2-note">{err}</p></div>;

  return (
    <div className="v2-flowpage">
      <div className="fl-head">
        <div className="brand"><span className="dot" />Market flow <small>our holdings only · {stats.n} stocks in {d?.baskets?.length ?? '…'} baskets</small></div>
        <input ref={qRef} className="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search stock, sector, basket   ( / )" autoComplete="off" />
        <div className="modes" role="tablist">
          {MODES.map(m => <button key={m.id} className={mode === m.id ? 'on' : ''} title={m.tip} onClick={() => { setMode(m.id); setPinned(null); engRef.current?.clear(); }}>{m.label}</button>)}
        </div>
        <div className="stats">
          <span className="stat" title="Holdings up more than 0.05% today">Advancing<b className="pos">{stats.adv}</b></span>
          <span className="stat" title="Holdings down more than 0.05% today">Declining<b className="neg">{stats.dec}</b></span>
          <span className="stat" title="Within ±0.05%">Unchanged<b>{stats.unc}</b></span>
          <span className="stat" title="Advancing ÷ declining">A/D<b>{stats.ad.toFixed(2)}</b></span>
          <span className="stat" title="Simple average of the holdings' moves">Avg<b className={cls(stats.avg)}>{spct(stats.avg, 2)}</b></span>
          <span className="stat" title="Average basket move (same figure as the home page)">Baskets<b className={cls(d?.totals?.dayPct)}>{spct(d?.totals?.dayPct, 2)}</b></span>
          <span className="stat">{d ? (d.session.live ? (d.session.marketOpen ? 'Live' : 'Today, provisional') : d.session.label) : '…'}</span>
        </div>
      </div>

      {!d ? <div className="v2-skel" style={{ height: 620 }} /> : <div className="fl-stage" ref={stageRef} />}

      <div className="fl-foot">
        <span className="lg"><i style={{ background: 'var(--pos)' }} />Advancing</span>
        <span className="lg"><i style={{ background: 'var(--neg)' }} />Declining</span>
        <span className="lg"><i style={{ background: 'var(--ink3)' }} />Flat</span>
        <span>Box size = weight across all baskets{mode === 'basket' ? ' (each basket the same size)' : ''} · Hover = trace · Click = pin · Esc = clear</span>
        {d?.infoMissing > 0 && <span className="warnc">{d.infoRefreshing ? `Fetching sector details for ${d.infoMissing} stocks…` : `${d.infoMissing} stocks have no sector yet`}</span>}
      </div>

      {card ? <StockCard s={card} nseDate={d?.nseDate} live={d?.session?.live} onClose={() => { setPinned(null); engRef.current?.clear(); }} />
        : <p className="v2-note" style={{ margin: '12px 2px' }}>Click any stock (in the lists, the lines or the boxes) to pin it and see its full card here.</p>}

      <div className="v2-panel">
        <h2>{MODES.find(m => m.id === mode).plural} <span className="r">today · click a row to highlight it</span></h2>
        <div className="v2-tw">
          <table className="v2t">
            <thead><tr>
              <th>{MODES.find(m => m.id === mode).label}</th><th className="n">Stocks</th><th className="n" title="Share of the combined weight of all baskets">Weight</th>
              <th className="n" title="Weight-averaged move of its stocks">Today's move</th><th className="n">Up / down</th><th>Best today</th><th>Weakest today</th>
            </tr></thead>
            <tbody>
              {table.map(r => (
                <tr key={r.name} className="clk" onClick={() => pinGroup(r.syms)}>
                  <td style={{ fontWeight: 500 }}>{r.name}</td>
                  <td className="n">{r.n}</td>
                  <td className="n">{pct(r.wt / totW, 1)}</td>
                  <td className={`n ${cls(r.move)}`}>{spct(r.move, 2)}</td>
                  <td className="n"><span className="pos">{r.up}</span> / <span className="neg">{r.down}</span></td>
                  <td>{r.best ? <><b>{r.best.code}</b> <span className={cls(r.best.dayPct)}>{spct(r.best.dayPct, 2)}</span></> : '—'}</td>
                  <td>{r.worst ? <><b>{r.worst.code}</b> <span className={cls(r.worst.dayPct)}>{spct(r.worst.dayPct, 2)}</span></> : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="v2-note">
          Moves and prices: {d?.session?.live ? 'live prices vs the last NSE close' : `NSE closing prices (${d?.session?.label})`}, the same figures as the home page.
          Sector / industry: NSE's industry classification, as published on each stock's screener.in page; refreshed daily.
          Open, high, low, volume and delivery are from NSE's bhavcopy for {fmtDate(d?.nseDate)}.
        </p>
      </div>
    </div>
  );
}

function StockCard({ s, nseDate, live, onClose }) {
  const n = s.nse || {};
  const rp = rangePos(s);
  return (
    <div className="v2-panel fl-card">
      <div className="hd">
        <div>
          <div className="nm">{s.name} <span className="tk">{s.code}</span></div>
          <div className="path">{[s.macro, s.sector, s.industry, s.basic].filter(Boolean).join(' › ') || 'Sector not fetched yet'}</div>
        </div>
        <div className="px">₹{px(s.price)} <span className={cls(s.dayPct)}>{spct(s.dayPct, 2)}</span></div>
        <button className="x" onClick={onClose} title="Close (Esc)">×</button>
      </div>
      <div className="grid">
        <div className="blk">
          <h4>In our baskets</h4>
          <table className="v2t sm"><thead><tr><th>Basket</th><th className="n">Weight</th><th className="n">Buy price</th><th className="n">Return since buy</th></tr></thead>
            <tbody>{s.baskets.map(b => (
              <tr key={b.key}><td><Link to={`/v2/basket/${b.key}?hl=${encodeURIComponent(s.code)}`}>{b.name}</Link></td>
                <td className="n">{pct(b.wt, 1)}</td><td className="n">{b.buyPrice ? '₹' + px(b.buyPrice) : '—'}</td>
                <td className={`n ${cls(b.sinceBuy)}`}>{spct(b.sinceBuy, 1)}</td></tr>
            ))}</tbody></table>
        </div>
        <div className="blk">
          <h4>NSE session · {fmtDate(nseDate)}{live ? ' (last close; today is live)' : ''}</h4>
          <dl>
            <dt>Prev close</dt><dd>₹{px(n.prev)}</dd><dt>Open</dt><dd>₹{px(n.open)}</dd>
            <dt>High</dt><dd>₹{px(n.high)}</dd><dt>Low</dt><dd>₹{px(n.low)}</dd>
            <dt>Close</dt><dd>₹{px(n.close)}</dd><dt>Avg traded price</dt><dd>₹{px(n.avg)}</dd>
            <dt>Volume (shares)</dt><dd>{big(n.vol)}</dd><dt>Turnover</dt><dd>{n.turnoverLacs == null ? '—' : '₹' + big(n.turnoverLacs * 1e5)}</dd>
            <dt>Trades</dt><dd>{big(n.trades)}</dd><dt title="Share of traded volume taken for delivery">Delivery</dt><dd>{n.deliv == null ? '—' : `${n.deliv.toFixed(1)}% (${big(n.delivQty)} sh)`}</dd>
          </dl>
        </div>
        <div className="blk">
          <h4>Valuation & quality <small>screener.in</small></h4>
          <dl>
            <dt>Market cap</dt><dd>{crore(s.mcapCr)}</dd><dt>P/E</dt><dd>{s.pe ?? '—'}</dd>
            <dt>ROCE</dt><dd>{s.roce == null ? '—' : s.roce + '%'}</dd><dt>ROE</dt><dd>{s.roe == null ? '—' : s.roe + '%'}</dd>
            <dt>Dividend yield</dt><dd>{s.divYield == null ? '—' : s.divYield + '%'}</dd>
            <dt>52-week range</dt><dd>₹{px(s.lo52)} – ₹{px(s.hi52)}</dd>
          </dl>
          {rp != null && <div className="rng" title={`${Math.round(rp * 100)}% of the way from the 52-week low to the high`}><i style={{ left: `${rp * 100}%` }} /><span>{Math.round(rp * 100)}% of 52-wk range</span></div>}
        </div>
      </div>
    </div>
  );
}
