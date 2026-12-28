import { useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Microscope, Search, X, Download, Loader2 } from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid,
  ScatterChart, Scatter, ZAxis, ReferenceLine, LabelList,
} from 'recharts';
import * as XLSX from 'xlsx';
import { API_BASE } from '../config.js';
import {
  monthEnds, monthlyReturns, trailing, PERIODS, riskStats, relativeStats, rolling, calendarYears,
  sip, correlation, blendDaily, drawdowns, prevMonth,
} from '../analyser/metrics.js';

// Research → Basket analyser: any of our baskets (alone or combined) against any
// mutual fund, PMS strategy or index, on every measure the public data allows.

const COLORS = ['#E7C98B', '#60a5fa', '#f472b6', '#34d399', '#f59e0b', '#a78bfa', '#22d3ee', '#fb7185', '#84cc16', '#e879f9', '#94a3b8', '#fdba74'];
const WINDOWS = [{ k: 12, label: '1Y' }, { k: 36, label: '3Y' }, { k: 60, label: '5Y' }, { k: 0, label: 'Max common' }];
const SUGGEST = [
  { id: 'pms:317', name: 'GLC Growth Fund', sub: 'Green Lantern · PMS' },
  { id: 'mf:118778', name: 'Nippon India Small Cap', sub: 'Mutual fund' },
  { id: 'mf:120828', name: 'Quant Small Cap', sub: 'Mutual fund' },
  { id: 'mf:125497', name: 'SBI Small Cap', sub: 'Mutual fund' },
  { id: 'mf:122639', name: 'Parag Parikh Flexi Cap', sub: 'Mutual fund' },
  { id: 'mf:120716', name: 'UTI Nifty 50 Index', sub: 'Nifty 50 proxy' },
];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pct = (x, d = 1, sign = true) => (x == null || !isFinite(x) ? '–' : `${sign && x > 0 ? '+' : ''}${(x * 100).toFixed(d)}%`);
const num = (x, d = 2) => (x == null || !isFinite(x) ? '–' : x.toFixed(d));
const inr = x => (x == null || !isFinite(x) ? '–' : `₹${Math.round(x).toLocaleString('en-IN')}`);
const tone = x => (x == null || !isFinite(x) ? undefined : x > 0 ? 'var(--positive)' : x < 0 ? 'var(--negative)' : undefined);
const monLabel = m => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;

const card = { padding: '18px 20px', marginBottom: '18px' };
const th = { padding: '8px 10px', textAlign: 'right', fontWeight: 600, fontSize: '0.78rem', color: 'var(--text-muted)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--panel-border)' };
const td = { padding: '7px 10px', textAlign: 'right', fontSize: '0.84rem', whiteSpace: 'nowrap', borderBottom: '1px solid var(--panel-border)' };
const tdName = { ...td, textAlign: 'left', fontWeight: 600, position: 'sticky', left: 0, background: 'var(--select-option-bg, var(--panel-bg))' };
const chip = on => ({
  padding: '6px 12px', borderRadius: 999, fontSize: '0.8rem', cursor: 'pointer',
  border: `1px solid ${on ? 'var(--primary)' : 'var(--panel-border)'}`,
  background: on ? 'var(--primary-glow)' : 'transparent', color: 'var(--text-main)',
});

function Section({ title, note, children, right }) {
  return (
    <div className="glass-panel" style={card}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
        <h3 style={{ margin: 0, fontSize: '1.02rem' }}>{title}</h3>
        {note && <span style={{ color: 'var(--text-muted)', fontSize: '0.78rem' }}>{note}</span>}
        <div style={{ marginLeft: 'auto' }}>{right}</div>
      </div>
      {children}
    </div>
  );
}

function Table({ head, rows }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%' }}>
        <thead><tr>{head.map((h, i) => <th key={i} style={i === 0 ? { ...th, textAlign: 'left' } : th}>{h}</th>)}</tr></thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}

const Name = ({ e }) => (
  <td style={tdName}>
    <span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 9, background: e.color, marginRight: 8 }} />
    {e.name}
    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 400, marginLeft: 17 }}>{e.type}</div>
  </td>
);

export default function BasketAnalyser() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [universe, setUniverse] = useState(null);
  const [items, setItems] = useState({});           // id -> item | {error} | {loading}
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('all');
  const [results, setResults] = useState(null);
  const [win, setWin] = useState(0);
  const [rf, setRf] = useState(6.5);
  const [refId, setRefId] = useState('');
  const [combine, setCombine] = useState(false);
  const [showBench, setShowBench] = useState(true);
  const [trailMode, setTrailMode] = useState('own');
  const [heatId, setHeatId] = useState('');
  const [ports, setPorts] = useState({});           // portfolio id -> holdings & sectors | {available:false}
  const [pairA, setPairA] = useState('');
  const [pairB, setPairB] = useState('');
  const [closeFor, setCloseFor] = useState('');
  const [closest, setClosest] = useState({});       // closest id -> result

  const sel = useMemo(() => (params.get('ids') || 'nb:Mid_Small_Cap').split(',').filter(Boolean), [params]);

  const load = id => {
    setItems(m => (m[id] ? m : { ...m, [id]: { loading: true } }));
    axios.get(`${API_BASE}/analyser/item`, { params: { id } })
      .then(r => setItems(m => ({ ...m, [id]: r.data })))
      .catch(e => setItems(m => ({ ...m, [id]: { error: e.response?.data?.detail || e.message } })));
  };

  useEffect(() => {
    axios.get(`${API_BASE}/analyser/universe`).then(r => setUniverse(r.data)).catch(() => setUniverse({ baskets: [], indices: [] }));
  }, []);

  // fetch whatever is selected but not loaded yet (also covers a shared link)
  useEffect(() => {
    const missing = sel.filter(id => !items[id]);
    if (!missing.length) return undefined;
    const t = setTimeout(() => missing.forEach(load), 0);
    return () => clearTimeout(t);
  }, [sel, items]);

  useEffect(() => {
    if (q.trim().length < 2) return undefined;
    const t = setTimeout(() => {
      axios.get(`${API_BASE}/analyser/search`, { params: { q, kind } })
        .then(r => setResults(r.data.results || []))
        .catch(() => setResults([]));
    }, 280);
    return () => clearTimeout(t);
  }, [q, kind]);

  const setSel = ids => setParams(p => { const n = new URLSearchParams(p); n.set('ids', ids.join(',')); return n; }, { replace: true });
  const toggle = id => setSel(sel.includes(id) ? sel.filter(x => x !== id) : [...sel, id]);
  const add = id => { if (!sel.includes(id)) setSel([...sel, id]); setQ(''); setResults(null); };
  const allBaskets = (universe?.baskets || []).map(b => b.id);

  // ── entities shown (selected, plus a combined basket and PMS benchmarks) ──
  const entities = useMemo(() => {
    const out = [];
    const ok = sel.map(id => items[id]).filter(it => it && it.series?.length);
    const ours = ok.filter(it => it.type === 'Niveshaay basket');
    if (combine && ours.length > 1) {
      const series = blendDaily(ours.map(it => it.series));
      out.push({ id: 'combined', pid: `grp:${ours.map(o => o.id.slice(3)).join('+')}`,
        name: `Niveshaay combined (${ours.length} baskets)`, type: 'Equal weight, each basket from its launch',
        freq: 'D', series, meta: { Includes: ours.map(o => `${o.name} (from ${o.series[0][0]})`).join(', '), From: series[0]?.[0],
          Data: 'Equal parts of every selected basket live that day, rebalanced daily; a basket joins on its launch day' } });
    }
    ok.forEach(it => {
      if (combine && ours.length > 1 && it.type === 'Niveshaay basket') return;
      out.push(it);
      if (showBench && it.type === 'PMS' && it.benchmark?.series?.length) {
        out.push({ id: `${it.id}:bench`, name: `${it.benchmark.name || 'Benchmark'} (${it.name}'s benchmark)`, type: 'PMS benchmark (APMI)',
          freq: 'M', series: it.benchmark.series, published: it.benchmark.published, asOf: it.asOf, meta: { Data: 'As reported to APMI with the strategy' } });
      }
    });
    return out.map((e, i) => ({
      ...e, color: COLORS[i % COLORS.length], me: monthEnds(e.series),
      pid: e.pid || (/^(nb|mf|pms):[^:]+$/.test(e.id) ? e.id : null),   // holdings / closest lookups
    }));
  }, [sel, items, combine, showBench]);

  // holdings and sectors for everything that has them (PMS answer "not published")
  useEffect(() => {
    const missing = [...new Set(entities.map(e => e.pid).filter(p => p && !ports[p]))];
    if (!missing.length) return undefined;
    const t = setTimeout(() => {
      setPorts(m => ({ ...m, ...Object.fromEntries(missing.map(p => [p, { loading: true }])) }));
      missing.forEach(p => axios.get(`${API_BASE}/analyser/portfolio`, { params: { id: p } })
        .then(r => setPorts(m => ({ ...m, [p]: r.data })))
        .catch(e => setPorts(m => ({ ...m, [p]: { available: false, reason: e.response?.data?.detail || e.message } }))));
    }, 0);
    return () => clearTimeout(t);
  }, [entities, ports]);

  const closeEnt = entities.find(e => e.id === closeFor && e.pid) || entities.find(e => e.pid);
  const closeId = closeEnt?.pid;
  // closest funds/strategies; the two indexes build in the background the first time, so poll until ready
  useEffect(() => {
    if (!closeId) return undefined;
    let t = 0, stop = false;
    const go = () => axios.get(`${API_BASE}/analyser/closest`, { params: { id: closeId } })
      .then(r => {
        if (stop) return;
        setClosest(m => ({ ...m, [closeId]: r.data }));
        const s = r.data.status || {};
        if (s.mf?.busy || s.pms?.busy) t = setTimeout(go, 8000);
      })
      .catch(e => { if (!stop) setClosest(m => ({ ...m, [closeId]: { error: e.response?.data?.detail || e.message } })); });
    t = setTimeout(go, 0);
    return () => { stop = true; clearTimeout(t); };
  }, [closeId]);

  const ref = entities.find(e => e.id === refId) || entities[0];

  // ── the common monthly window ──
  const calc = useMemo(() => {
    if (!entities.length) return null;
    const rets = entities.map(e => monthlyReturns(e.me));
    let common = Object.keys(rets[0]).filter(m => rets.every(r => r[m] != null)).sort();
    if (win && common.length > win) common = common.slice(-win);
    const aligned = rets.map(r => common.map(m => r[m]));
    const rfx = Number(rf) / 100 || 0;
    const ri = Math.max(0, entities.indexOf(ref));
    const stats = aligned.map(a => riskStats(a, rfx));
    const rel = aligned.map(a => relativeStats(a, aligned[ri], rfx));
    const startM = common.length ? prevMonth(common[0]) : null;
    const endM = common[common.length - 1];
    const months = startM ? [startM, ...common] : [];
    return { common, aligned, stats, rel, startM, endM, months, ri, rfx, rets };
  }, [entities, win, rf, ref]);

  // growth of ₹10 lakh and drawdowns over the window
  const charts = useMemo(() => {
    if (!calc?.common.length) return null;
    const allDaily = entities.every(e => e.freq === 'D');
    let rows;
    if (allDaily) {
      const startIso = `${calc.startM}-31`, endIso = `${calc.endM}-31`;
      const dates = [...new Set(entities.flatMap(e => e.series.filter(p => p[0] > startIso && p[0] <= endIso).map(p => p[0])))].sort();
      const step = Math.max(1, Math.ceil(dates.length / 700));
      const pick = dates.filter((_, i) => i % step === 0 || i === dates.length - 1);
      const base = entities.map(e => {
        const b = [...e.series].reverse().find(p => p[0] <= startIso && p[0].slice(0, 7) <= calc.startM);
        return b ? b[1] : e.series[0][1];
      });
      const idx = entities.map(() => 0);
      const last = entities.map((_, i) => base[i]);
      rows = pick.map(d => {
        const row = { x: d };
        entities.forEach((e, i) => {
          while (idx[i] < e.series.length && e.series[idx[i]][0] <= d) { last[i] = e.series[idx[i]][1]; idx[i]++; }
          row[e.id] = (last[i] / base[i]) * 1e6;
        });
        return row;
      });
      rows.unshift({ x: calc.startM, ...Object.fromEntries(entities.map(e => [e.id, 1e6])) });
    } else {
      rows = calc.months.map(m => ({ x: m, ...Object.fromEntries(entities.map(e => [e.id, (e.me[m] / e.me[calc.startM]) * 1e6])) }));
    }
    const dd = rows.map(r => ({ x: r.x }));
    entities.forEach(e => {
      const d = drawdowns(rows.map(r => [r.x, r[e.id]])).dd;
      d.forEach(([, v], i) => { dd[i][e.id] = v; });
    });
    const roll = win => {
      const all = [...new Set(entities.flatMap(e => Object.keys(e.me)))].sort();
      const per = entities.map(e => rolling(e.me, all, win));
      const data = all.filter(m => per.some(p => p[m] != null)).map(m => ({ x: m, ...Object.fromEntries(entities.map((e, i) => [e.id, per[i][m]])) }));
      const both = all.filter(m => per.every(p => p[m] != null));
      const st = entities.map((e, i) => {
        const v = both.map(m => per[i][m]);
        if (!v.length) return null;
        const s = [...v].sort((a, b) => a - b);
        return { n: v.length, avg: v.reduce((a, b) => a + b, 0) / v.length, med: s[Math.floor(s.length / 2)], min: s[0], max: s[s.length - 1],
          pos: v.filter(x => x > 0).length / v.length, beat: both.filter(m => per[i][m] > per[calc.ri][m]).length / v.length };
      });
      return { data, st, n: both.length };
    };
    return { rows, dd, allDaily, r12: roll(12), r36: roll(36) };
  }, [entities, calc]);

  const corr = useMemo(() => (calc ? calc.aligned.map(a => calc.aligned.map(b => correlation(a, b))) : []), [calc]);
  const sips = useMemo(() => (calc ? entities.map(e => sip(e.me, calc.months)) : []), [entities, calc]);
  const years = useMemo(() => entities.map(e => calendarYears(e.me)), [entities]);
  const allYears = [...new Set(years.flatMap(y => Object.keys(y)))].sort().reverse();
  const heat = entities.find(e => e.id === heatId) || entities[0];

  const trail = entities.map(e => {
    if (trailMode === 'same' && calc?.endM) {
      const end = `${calc.endM}-31`;
      return trailing(e.series.filter(p => p[0].slice(0, 7) <= calc.endM), end);
    }
    if (e.published && (e.type === 'PMS' || e.type === 'PMS benchmark (APMI)')) {
      return { ...trailing(e.series), ...Object.fromEntries(Object.entries(e.published).map(([k, v]) => [k, v == null ? null : v / 100])), asOf: e.asOf, published: true };
    }
    return trailing(e.series);
  });

  const metaKeys = [...new Set(entities.flatMap(e => Object.keys(e.meta || {})))];

  const exportXlsx = () => {
    const wb = XLSX.utils.book_new();
    const sheet = (name, aoa) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
    const P = x => (x == null || !isFinite(x) ? '' : +(x * 100).toFixed(2));
    sheet('Trailing returns %', [['Name', 'Type', 'As of', ...PERIODS.map(p => p.k)], ...entities.map((e, i) => [e.name, e.type, trail[i].asOf, ...PERIODS.map(p => P(trail[i][p.k]))])]);
    if (calc) {
      sheet('Risk', [['Name', 'Months', 'CAGR %', 'Volatility %', 'Max drawdown %', 'Sharpe', 'Sortino', 'Calmar', 'Best month %', 'Worst month %', 'Positive months %'],
        ...entities.map((e, i) => { const s = calc.stats[i] || {}; return [e.name, s.months, P(s.cagr), P(s.vol), P(s.maxDD), s.sharpe, s.sortino, s.calmar, P(s.best), P(s.worst), P(s.positive)]; })]);
      sheet(`vs ${ref?.name || 'ref'}`.slice(0, 31).replace(/[\\/?*[\]:]/g, ''), [['Name', 'Beta', 'Alpha %', 'Correlation', 'Tracking error %', 'Information ratio', 'Up capture %', 'Down capture %', 'Months beating %'],
        ...entities.map((e, i) => { const r = calc.rel[i] || {}; return [e.name, r.beta, P(r.alpha), r.corr, P(r.te), r.ir, P(r.upCapture), P(r.downCapture), P(r.beatRate)]; })]);
      sheet('Monthly returns %', [['Month', ...entities.map(e => e.name)], ...calc.common.map((m, j) => [m, ...calc.aligned.map(a => P(a[j]))])]);
    }
    sheet('Calendar years %', [['Year', ...entities.map(e => e.name)], ...allYears.map(y => [y, ...years.map(yy => P(yy[y]?.r))])]);
    sheet('Details', [['Field', ...entities.map(e => e.name)], ...metaKeys.map(k => [k, ...entities.map(e => e.meta?.[k] ?? '')])]);
    XLSX.writeFile(wb, `Basket analyser ${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const loading = sel.filter(id => items[id]?.loading);
  const errors = sel.filter(id => items[id]?.error);
  const tip = { contentStyle: { background: 'var(--tooltip-bg)', border: '1px solid var(--panel-border)', borderRadius: 8, fontSize: 12 }, labelStyle: { color: 'var(--text-muted)' } };
  const axis = { stroke: 'var(--text-muted)', fontSize: 11 };
  const lines = (fmt, dot = false) => entities.map(e => (
    <Line key={e.id} type="monotone" dataKey={e.id} name={e.name} stroke={e.color} dot={dot} strokeWidth={1.8} connectNulls isAnimationActive={false}
      strokeDasharray={e.id.endsWith(':bench') ? '5 4' : undefined} />
  ));
  const xFmt = x => (x?.length === 7 ? monLabel(x) : x ? `${MONTHS[Number(x.slice(5, 7)) - 1]} ${x.slice(2, 4)}` : '');

  return (
    <div className="animate-slide-up">
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 18 }}>
        <button className="btn btn-secondary" onClick={() => navigate('/')} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <ArrowLeft size={16} /> Back
        </button>
        <div>
          <h2 style={{ marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}><Microscope color="var(--primary)" /> Basket analyser</h2>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', margin: 0 }}>
            Our baskets, alone or combined, against any mutual fund, PMS strategy or index, from public data
          </p>
        </div>
        {entities.length > 0 && (
          <button className="btn btn-secondary" onClick={exportXlsx} style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
            <Download size={15} /> Excel
          </button>
        )}
      </div>

      {/* ── picker ── */}
      <div className="glass-panel" style={card}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
          <b style={{ fontSize: '0.82rem', marginRight: 4 }}>Our baskets</b>
          {(universe?.baskets || []).map(b => <button key={b.id} style={chip(sel.includes(b.id))} onClick={() => toggle(b.id)}>{b.name}</button>)}
          <button style={chip(false)} onClick={() => setSel([...new Set([...sel, ...allBaskets])])}>All</button>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem', marginLeft: 8 }}>
            <input type="checkbox" checked={combine} onChange={e => setCombine(e.target.checked)} /> Combine selected baskets into one
          </label>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
          <b style={{ fontSize: '0.82rem', marginRight: 4 }}>Index</b>
          {(universe?.indices || []).map(b => <button key={b.id} style={chip(sel.includes(b.id))} onClick={() => toggle(b.id)}>{b.name}</button>)}
          <b style={{ fontSize: '0.82rem', margin: '0 4px 0 12px' }}>Quick add</b>
          {SUGGEST.map(s => <button key={s.id} style={chip(sel.includes(s.id))} onClick={() => toggle(s.id)} title={s.sub}>{s.name}</button>)}
        </div>
        <div style={{ position: 'relative' }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, border: '1px solid var(--panel-border)', borderRadius: 10, padding: '8px 12px', background: 'var(--input-bg)' }}>
              <Search size={15} color="var(--text-muted)" />
              <input value={q} onChange={e => { setQ(e.target.value); if (e.target.value.trim().length < 2) setResults(null); }}
                placeholder="Search any mutual fund (38,000+ schemes) or PMS strategy (1,200+), e.g. green lantern, quant small cap"
                style={{ flex: 1, background: 'transparent', border: 'none', outline: 'none', color: 'var(--text-main)', fontSize: '0.88rem' }} />
            </div>
            {[['all', 'All'], ['mf', 'Mutual funds'], ['pms', 'PMS']].map(([k, l]) => (
              <button key={k} style={chip(kind === k)} onClick={() => setKind(k)}>{l}</button>
            ))}
          </div>
          {results && q.trim().length >= 2 && (
            <div className="glass-panel" style={{ position: 'absolute', zIndex: 20, left: 0, right: 0, top: 'calc(100% + 6px)', maxHeight: 340, overflow: 'auto', padding: 6, background: 'var(--select-bg)' }}>
              {results.length === 0 && <div style={{ padding: 10, color: 'var(--text-muted)', fontSize: '0.84rem' }}>No match.</div>}
              {results.map(r => (
                <div key={r.id} onClick={() => add(r.id)} style={{ padding: '8px 10px', borderRadius: 8, cursor: 'pointer', display: 'flex', gap: 10, alignItems: 'baseline' }}
                  onMouseEnter={e => { e.currentTarget.style.background = 'var(--hover-overlay)'; }} onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}>
                  <span style={{ fontSize: '0.68rem', padding: '2px 6px', borderRadius: 6, border: '1px solid var(--panel-border)', color: 'var(--text-muted)' }}>{r.type}</span>
                  <span style={{ fontSize: '0.86rem' }}>{r.name}</span>
                  <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{r.sub}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        {sel.length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            {sel.map(id => {
              const it = items[id];
              return (
                <span key={id} style={{ ...chip(true), display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'default' }}>
                  {it?.loading && <Loader2 size={13} className="spin" />}
                  {it?.name || id}{it?.error ? ' (failed)' : ''}
                  <X size={13} style={{ cursor: 'pointer' }} onClick={() => toggle(id)} />
                </span>
              );
            })}
          </div>
        )}
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center', marginTop: 14, fontSize: '0.8rem' }}>
          <span>Period {WINDOWS.map(w => <button key={w.k} style={{ ...chip(win === w.k), marginLeft: 6 }} onClick={() => setWin(w.k)}>{w.label}</button>)}</span>
          <label>Compare against{' '}
            <select value={ref?.id || ''} onChange={e => setRefId(e.target.value)} style={{ marginLeft: 6 }}>
              {entities.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </label>
          <label>Risk-free rate <input type="number" step="0.25" value={rf} onChange={e => setRf(e.target.value)} style={{ width: 90, marginLeft: 6 }} /> %</label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={showBench} onChange={e => setShowBench(e.target.checked)} /> Show each PMS's own benchmark
          </label>
        </div>
        {loading.length > 0 && <div style={{ marginTop: 10, fontSize: '0.8rem', color: 'var(--text-muted)' }}>Fetching {loading.length} from the public source… (a PMS's monthly history takes a few seconds the first time)</div>}
        {errors.map(id => <div key={id} style={{ marginTop: 8, fontSize: '0.8rem', color: 'var(--negative)' }}>{id}: {items[id].error}</div>)}
        {universe?.aif && <div style={{ marginTop: 10, fontSize: '0.76rem', color: 'var(--text-muted)' }}>AIFs: {universe.aif}</div>}
      </div>

      {entities.length === 0 && <div className="glass-panel" style={{ ...card, color: 'var(--text-muted)' }}>Pick at least one basket, fund or strategy.</div>}

      {entities.length > 0 && calc && (
        <>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0 4px 12px' }}>
            {calc.common.length
              ? <>Common period: <b style={{ color: 'var(--text-main)' }}>{monLabel(calc.startM)} → {monLabel(calc.endM)}</b> ({calc.common.length} months, month-end figures). Everything below except trailing returns and calendar years uses this period, so every row is measured over the same months.</>
              : 'These have no months in common yet, so only each one\'s own figures are shown.'}
          </div>

          {/* trailing returns */}
          <Section title="Trailing returns" note="over 1 year annualised (CAGR)"
            right={<span>{[['own', 'Each as of its latest'], ['same', 'All as of the same month-end']].map(([k, l]) => <button key={k} style={{ ...chip(trailMode === k), marginLeft: 6 }} onClick={() => setTrailMode(k)}>{l}</button>)}</span>}>
            <Table head={['', 'As of', ...PERIODS.map(p => (p.k === 'SI' ? 'Since inception' : p.k))]}
              rows={entities.map((e, i) => (
                <tr key={e.id}><Name e={e} />
                  <td style={{ ...td, color: 'var(--text-muted)' }}>{trail[i].asOf}{trail[i].published ? ' · APMI' : ''}</td>
                  {PERIODS.map(p => <td key={p.k} style={{ ...td, color: tone(trail[i][p.k]) }}>{pct(trail[i][p.k])}</td>)}
                </tr>
              ))} />
            <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '10px 0 0' }}>
              PMS figures are APMI's (time-weighted, after fees and expenses). Mutual funds are after the scheme's expenses. Our baskets are the model portfolio index, before any fees.
              Since inception counts from each one's own start, so those aren't over the same years.
            </p>
          </Section>

          {calc.common.length > 0 && charts && (
            <>
              <Section title="Growth of ₹10 lakh" note={charts.allDaily ? 'daily' : 'month-end (a PMS only reports monthly)'}>
                <ResponsiveContainer width="100%" height={340}>
                  <LineChart data={charts.rows} margin={{ top: 6, right: 16, left: 6, bottom: 0 }}>
                    <CartesianGrid stroke="var(--panel-border)" vertical={false} />
                    <XAxis dataKey="x" tickFormatter={xFmt} {...axis} minTickGap={40} />
                    <YAxis tickFormatter={v => `₹${(v / 1e5).toFixed(0)}L`} {...axis} width={58} domain={['auto', 'auto']} />
                    <Tooltip {...tip} formatter={v => inr(v)} labelFormatter={xFmt} />
                    <Legend wrapperStyle={{ fontSize: 12 }} />
                    {lines()}
                  </LineChart>
                </ResponsiveContainer>
              </Section>

              <Section title="Return and risk" note={`${calc.common.length} months · risk-free ${num(calc.rfx * 100, 2)}%`}>
                <Table head={['', 'Total return', 'CAGR', 'Volatility', 'Downside dev.', 'Max drawdown', 'Longest under water', 'Sharpe', 'Sortino', 'Calmar', 'Best month', 'Worst month', 'Avg month', 'Positive months', 'Avg gain / avg loss']}
                  rows={entities.map((e, i) => { const s = calc.stats[i]; return s && (
                    <tr key={e.id}><Name e={e} />
                      <td style={{ ...td, color: tone(s.total) }}>{pct(s.total)}</td>
                      <td style={{ ...td, color: tone(s.cagr), fontWeight: 600 }}>{pct(s.cagr)}</td>
                      <td style={td}>{pct(s.vol, 1, false)}</td>
                      <td style={td}>{pct(s.downside, 1, false)}</td>
                      <td style={{ ...td, color: 'var(--negative)' }}>{pct(s.maxDD)}</td>
                      <td style={td}>{s.longestUnder} mo</td>
                      <td style={td}>{num(s.sharpe)}</td>
                      <td style={td}>{num(s.sortino)}</td>
                      <td style={td}>{num(s.calmar)}</td>
                      <td style={{ ...td, color: tone(s.best) }}>{pct(s.best)}</td>
                      <td style={{ ...td, color: tone(s.worst) }}>{pct(s.worst)}</td>
                      <td style={{ ...td, color: tone(s.avg) }}>{pct(s.avg, 2)}</td>
                      <td style={td}>{pct(s.positive, 0, false)}</td>
                      <td style={td}>{num(s.gainLoss)}</td>
                    </tr>); })} />
                <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '10px 0 0' }}>
                  From month-end figures so every row is on the same footing (a daily max drawdown would be deeper).
                  Sharpe = (CAGR − risk-free) ÷ volatility; Sortino uses downside deviation; Calmar = CAGR ÷ max drawdown.
                </p>
              </Section>

              <Section title={`Against ${ref?.name}`} note="pick another in “Compare against” above">
                <Table head={['', 'Excess CAGR', 'Beta', 'Alpha (yearly)', 'Correlation', 'R²', 'Tracking error', 'Information ratio', 'Up capture', 'Down capture', 'Months beating it']}
                  rows={entities.map((e, i) => { const r = calc.rel[i]; return r && (
                    <tr key={e.id}><Name e={e} />
                      <td style={{ ...td, color: tone(r.excess), fontWeight: 600 }}>{pct(r.excess)}</td>
                      <td style={td}>{num(r.beta)}</td>
                      <td style={{ ...td, color: tone(r.alpha) }}>{pct(r.alpha)}</td>
                      <td style={td}>{num(r.corr)}</td>
                      <td style={td}>{num(r.r2)}</td>
                      <td style={td}>{pct(r.te, 1, false)}</td>
                      <td style={td}>{num(r.ir)}</td>
                      <td style={td}>{pct(r.upCapture, 0, false)}</td>
                      <td style={td}>{pct(r.downCapture, 0, false)}</td>
                      <td style={td}>{pct(r.beatRate, 0, false)}</td>
                    </tr>); })} />
                <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '10px 0 0' }}>
                  Up capture: how much of its rising months it caught (over 100% = rose more). Down capture: how much of its falling months (under 100% = fell less).
                </p>
              </Section>

              <Section title="Drawdowns" note="fall from the previous peak">
                <ResponsiveContainer width="100%" height={260}>
                  <LineChart data={charts.dd} margin={{ top: 6, right: 16, left: 6, bottom: 0 }}>
                    <CartesianGrid stroke="var(--panel-border)" vertical={false} />
                    <XAxis dataKey="x" tickFormatter={xFmt} {...axis} minTickGap={40} />
                    <YAxis tickFormatter={v => `${(v * 100).toFixed(0)}%`} {...axis} width={48} />
                    <Tooltip {...tip} formatter={v => pct(v)} labelFormatter={xFmt} />
                    <ReferenceLine y={0} stroke="var(--panel-border)" />
                    {lines()}
                  </LineChart>
                </ResponsiveContainer>
              </Section>

              <Section title="Risk vs return" note="CAGR against volatility over the common period; up and to the left is better">
                <ResponsiveContainer width="100%" height={300}>
                  <ScatterChart margin={{ top: 26, right: 40, left: 6, bottom: 10 }}>
                    <CartesianGrid stroke="var(--panel-border)" />
                    <XAxis type="number" dataKey="vol" name="Volatility" tickFormatter={v => `${(v * 100).toFixed(0)}%`} {...axis} domain={['auto', 'auto']} />
                    <YAxis type="number" dataKey="cagr" name="CAGR" tickFormatter={v => `${(v * 100).toFixed(0)}%`} {...axis} domain={['auto', 'auto']} width={48} />
                    <ZAxis range={[90, 90]} />
                    <Tooltip {...tip} formatter={(v, n) => [pct(v), n]} />
                    {entities.map((e, i) => calc.stats[i] && (
                      <Scatter key={e.id} name={e.name} data={[{ vol: calc.stats[i].vol, cagr: calc.stats[i].cagr, n: e.name }]} fill={e.color}>
                        <LabelList dataKey="n" content={({ x, y, value }) => (
                          <text x={x} y={y - 9} textAnchor="middle" fontSize={11} fill="var(--text-muted)">
                            {value.length > 26 ? `${value.slice(0, 25)}…` : value}
                          </text>
                        )} />
                      </Scatter>
                    ))}
                  </ScatterChart>
                </ResponsiveContainer>
              </Section>

              {[['r12', '1-year rolling returns', 12], ['r36', '3-year rolling returns (annualised)', 36]].map(([k, title, w]) => charts[k].data.length > 0 && (
                <Section key={k} title={title} note={`every ${w}-month stretch, month by month, over each one's full history`}>
                  <ResponsiveContainer width="100%" height={260}>
                    <LineChart data={charts[k].data} margin={{ top: 6, right: 16, left: 6, bottom: 0 }}>
                      <CartesianGrid stroke="var(--panel-border)" vertical={false} />
                      <XAxis dataKey="x" tickFormatter={xFmt} {...axis} minTickGap={40} />
                      <YAxis tickFormatter={v => `${(v * 100).toFixed(0)}%`} {...axis} width={48} />
                      <Tooltip {...tip} formatter={v => pct(v)} labelFormatter={xFmt} />
                      <ReferenceLine y={0} stroke="var(--panel-border)" />
                      {lines()}
                    </LineChart>
                  </ResponsiveContainer>
                  {charts[k].n > 0 && (
                    <Table head={['', 'Average', 'Median', 'Worst', 'Best', 'Positive', `Beat ${ref?.name}`]}
                      rows={entities.map((e, i) => { const s = charts[k].st[i]; return s && (
                        <tr key={e.id}><Name e={e} />
                          <td style={{ ...td, color: tone(s.avg) }}>{pct(s.avg)}</td><td style={{ ...td, color: tone(s.med) }}>{pct(s.med)}</td>
                          <td style={{ ...td, color: tone(s.min) }}>{pct(s.min)}</td><td style={{ ...td, color: tone(s.max) }}>{pct(s.max)}</td>
                          <td style={td}>{pct(s.pos, 0, false)}</td><td style={td}>{pct(s.beat, 0, false)}</td>
                        </tr>); })} />
                  )}
                  {charts[k].n > 0 && <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '8px 0 0' }}>Table: the {charts[k].n} stretches they all have.</p>}
                </Section>
              ))}

              <Section title="Monthly SIP of ₹10,000" note={`invested every month-end from ${monLabel(calc.startM)}, valued at ${monLabel(calc.endM)}`}>
                <Table head={['', 'Invested', 'Value now', 'Gain', 'XIRR']}
                  rows={entities.map((e, i) => { const s = sips[i]; return s && (
                    <tr key={e.id}><Name e={e} />
                      <td style={td}>{inr(s.invested)}</td><td style={td}>{inr(s.value)}</td>
                      <td style={{ ...td, color: tone(s.gain) }}>{inr(s.gain)}</td>
                      <td style={{ ...td, color: tone(s.xirr), fontWeight: 600 }}>{pct(s.xirr)}</td>
                    </tr>); })} />
              </Section>

              {entities.length > 1 && (
                <Section title="Correlation of monthly returns" note="1 = move together, 0 = unrelated; low correlation diversifies">
                  <Table head={['', ...entities.map(e => e.name)]}
                    rows={entities.map((e, i) => (
                      <tr key={e.id}><Name e={e} />
                        {corr[i].map((c, j) => (
                          <td key={j} style={{ ...td, textAlign: 'center', background: c == null ? undefined : `rgba(99,102,241,${Math.max(0, c) * 0.45})` }}>{num(c)}</td>
                        ))}
                      </tr>
                    ))} />
                </Section>
              )}
            </>
          )}

          {(() => {
            const withP = entities.filter(e => e.pid && ports[e.pid]?.available);
            const without = entities.filter(e => !withP.includes(e));
            const reason = e => (e.pid ? ports[e.pid]?.reason || (ports[e.pid]?.loading ? 'loading…' : '') : e.type === 'Index' ? 'index: constituents not compared' : 'benchmark: no holdings');
            if (!withP.length && !without.length) return null;
            const eq = e => {
              const m = {};
              ports[e.pid].holdings.forEach(h => { if (h.kind === 'Equity') m[h.key] = (m[h.key] || 0) + h.pct; });
              return m;
            };
            const ov = (a, b) => { const A = eq(a), B = eq(b); return Object.keys(A).reduce((s, k) => s + (B[k] ? Math.min(A[k], B[k]) : 0), 0); };
            const sectors = [...new Set(withP.flatMap(e => Object.keys(ports[e.pid].sectors)))]
              .sort((x, y) => Math.max(...withP.map(e => ports[e.pid].sectors[y] || 0)) - Math.max(...withP.map(e => ports[e.pid].sectors[x] || 0)));
            const A = withP.find(e => e.id === pairA) || withP[0];
            const B = withP.find(e => e.id === pairB && e !== A) || withP.find(e => e !== A);
            let common = [], onlyA = 0, onlyB = 0;
            if (A && B) {
              const ha = {}, hb = {};
              ports[A.pid].holdings.filter(h => h.kind === 'Equity').forEach(h => { ha[h.key] = h; });
              ports[B.pid].holdings.filter(h => h.kind === 'Equity').forEach(h => { hb[h.key] = h; });
              common = Object.keys(ha).filter(k => hb[k]).map(k => ({ name: ha[k].name, sector: ha[k].sector, a: ha[k].pct, b: hb[k].pct }))
                .sort((x, y) => Math.min(y.a, y.b) - Math.min(x.a, x.b));
              onlyA = Object.keys(ha).filter(k => !hb[k]).length; onlyB = Object.keys(hb).filter(k => !ha[k]).length;
            }
            return (
              <>
                <Section title="Sector mix" note="% of each portfolio · one sector scheme for all (our stocks mapped from NSE's classification)">
                  {withP.length > 0 && (
                    <Table head={['Sector', ...withP.map(e => e.name)]}
                      rows={sectors.map(sct => (
                        <tr key={sct}>
                          <td style={{ ...td, textAlign: 'left' }}>{sct}</td>
                          {withP.map(e => { const v = ports[e.pid].sectors[sct] || 0; return (
                            <td key={e.id} style={{ ...td, minWidth: 120 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-end' }}>
                                <div style={{ width: 70, height: 6, borderRadius: 3, background: 'var(--hover-overlay)' }}>
                                  <div style={{ width: `${Math.min(100, v * 1.4)}%`, height: '100%', borderRadius: 3, background: e.color }} />
                                </div>
                                {v ? `${v.toFixed(1)}%` : '–'}
                              </div>
                            </td>); })}
                        </tr>
                      ))} />
                  )}
                  {without.length > 0 && (
                    <p style={{ fontSize: '0.76rem', color: 'var(--text-muted)', margin: '10px 0 0' }}>
                      Not available: {without.map(e => `${e.name} (${reason(e)})`).join(' · ')}.
                      {without.some(e => e.id.startsWith('pms:')) && ' For a PMS, see “Closest to …” below: it finds the funds and strategies nearest to it by stated objective.'}
                    </p>
                  )}
                  {withP.length > 0 && <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '6px 0 0' }}>
                    As of: {withP.map(e => `${e.name} ${ports[e.pid].asOf}`).join(' · ')}</p>}
                </Section>

                {withP.length > 1 && (
                  <Section title="Holdings overlap" note="share of the portfolio held in common: the smaller of the two weights, summed over shared stocks">
                    <Table head={['', ...withP.map(e => e.name)]}
                      rows={withP.map(a => (
                        <tr key={a.id}><Name e={a} />
                          {withP.map(b => { const v = a === b ? null : ov(a, b); return (
                            <td key={b.id} style={{ ...td, textAlign: 'center', background: v == null ? undefined : `rgba(231,201,139,${Math.min(0.5, v / 100)})` }}>
                              {v == null ? '—' : `${v.toFixed(1)}%`}</td>); })}
                        </tr>
                      ))} />
                    {A && B && (
                      <>
                        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', margin: '16px 0 8px', fontSize: '0.82rem' }}>
                          Stocks in common:
                          <select value={A.id} onChange={e => setPairA(e.target.value)}>{withP.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
                          and
                          <select value={B.id} onChange={e => setPairB(e.target.value)}>{withP.filter(e => e !== A).map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
                          <span style={{ color: 'var(--text-muted)' }}>{common.length} shared · {onlyA} only in {A.name} · {onlyB} only in {B.name} · overlap {ov(A, B).toFixed(1)}%</span>
                        </div>
                        {common.length > 0 ? (
                          <Table head={['Stock', 'Sector', A.name, B.name]}
                            rows={common.map(c => (
                              <tr key={c.name}>
                                <td style={{ ...td, textAlign: 'left' }}>{c.name}</td>
                                <td style={{ ...td, textAlign: 'left', color: 'var(--text-muted)' }}>{c.sector}</td>
                                <td style={td}>{c.a.toFixed(2)}%</td><td style={td}>{c.b.toFixed(2)}%</td>
                              </tr>
                            ))} />
                        ) : <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No stock in common.</div>}
                      </>
                    )}
                  </Section>
                )}

                {withP.length > 0 && (
                  <Section title="Top 10 holdings">
                    <Table head={['#', ...withP.map(e => e.name)]}
                      rows={Array.from({ length: 10 }, (_, i) => (
                        <tr key={i}>
                          <td style={{ ...td, textAlign: 'left', color: 'var(--text-muted)' }}>{i + 1}</td>
                          {withP.map(e => { const h = ports[e.pid].holdings.filter(x => x.kind === 'Equity')[i]; return (
                            <td key={e.id} style={{ ...td, textAlign: 'left' }}>{h ? <>{h.name} <span style={{ color: 'var(--text-muted)' }}>{h.pct.toFixed(1)}%</span></> : ''}</td>); })}
                        </tr>
                      ))} />
                  </Section>
                )}
              </>
            );
          })()}

          {closeEnt && (() => {
            const c = closest[closeId];
            const st = c?.status;
            const building = st && (st.mf?.busy || st.pms?.busy);
            const addBtn = id => (sel.includes(id)
              ? <span style={{ color: 'var(--text-muted)', fontSize: '0.76rem' }}>added</span>
              : <button style={chip(false)} onClick={() => add(id)}>+ Add</button>);
            const cr = r => (r.aum ? `₹${Math.round(r.aum).toLocaleString('en-IN')} Cr` : '');
            return (
              <Section title={`Closest to ${closeEnt.name}`} right={
                <select value={closeEnt.id} onChange={e => setCloseFor(e.target.value)}>
                  {entities.filter(e => e.pid).map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
                </select>}>
                {!c && <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Looking…</div>}
                {c?.error && <div style={{ fontSize: '0.82rem', color: 'var(--negative)' }}>{c.error}</div>}
                {building && (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: 10 }}>
                    Building the search indexes (first time only, then refreshed monthly):
                    {st.mf?.busy && ` funds ${st.mf.done}/${st.mf.total || '…'}`}{st.pms?.busy && ` · PMS descriptions ${st.pms.done}/${st.pms.total || '…'}`}. Results fill in as they finish.
                  </div>
                )}
                {c?.mf?.length > 0 && (
                  <>
                    <h4 style={{ margin: '4px 0 6px', fontSize: '0.88rem' }}>
                      Mutual funds {c.mf[0].by === 'holdings' ? '· by holdings overlap' : '· by stated objective (no holdings to compare)'}
                    </h4>
                    <Table head={c.mf[0].by === 'holdings' ? ['Fund', 'Category', 'AUM', 'Overlap', 'Shared stocks', 'Biggest shared', ''] : ['Fund', 'Category', 'AUM', 'Similarity', '']}
                      rows={c.mf.map(r => (
                        <tr key={r.id}>
                          <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', minWidth: 220 }}>{r.name}<div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{r.house}</div></td>
                          <td style={{ ...td, textAlign: 'left' }}>{r.sub}</td>
                          <td style={td}>{cr(r)}</td>
                          {r.by === 'holdings' ? (
                            <>
                              <td style={{ ...td, fontWeight: 600 }}>{r.overlap.toFixed(1)}%</td>
                              <td style={td}>{r.common} of {r.of}</td>
                              <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', color: 'var(--text-muted)', fontSize: '0.76rem', minWidth: 220 }}>{r.top.join(', ')}</td>
                            </>
                          ) : <td style={td}>{(r.score * 100).toFixed(0)}</td>}
                          <td style={td}>{addBtn(r.id)}</td>
                        </tr>
                      ))} />
                  </>
                )}
                {c?.pms?.length > 0 && (
                  <>
                    <h4 style={{ margin: '18px 0 6px', fontSize: '0.88rem' }}>PMS strategies · by stated objective (PMS holdings aren't public)</h4>
                    <Table head={['Strategy', 'AUM', 'Benchmark', 'Objective (APMI)', 'Similarity', '']}
                      rows={c.pms.map(r => (
                        <tr key={r.id}>
                          <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', minWidth: 200 }}>{r.name}<div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{r.provider}</div></td>
                          <td style={td}>{cr(r)}</td>
                          <td style={{ ...td, textAlign: 'left' }}>{r.benchmark || '–'}</td>
                          <td style={{ ...td, textAlign: 'left', whiteSpace: 'normal', color: 'var(--text-muted)', fontSize: '0.76rem', minWidth: 320 }}>{r.objective}</td>
                          <td style={td}>{(r.score * 100).toFixed(0)}</td>
                          <td style={td}>{addBtn(r.id)}</td>
                        </tr>
                      ))} />
                  </>
                )}
                {c?.baskets?.length > 0 && (
                  <>
                    <h4 style={{ margin: '18px 0 6px', fontSize: '0.88rem' }}>Our baskets</h4>
                    <Table head={['Basket', 'Holdings overlap', 'Description similarity', '']}
                      rows={c.baskets.map(r => (
                        <tr key={r.id}>
                          <td style={{ ...td, textAlign: 'left' }}>{r.name}</td>
                          <td style={td}>{r.overlap == null ? '–' : `${r.overlap.toFixed(1)}%`}</td>
                          <td style={td}>{(r.score * 100).toFixed(0)}</td>
                          <td style={td}>{addBtn(r.id)}</td>
                        </tr>
                      ))} />
                  </>
                )}
                {c && (
                  <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '10px 0 0' }}>
                    Similarity (0–100) compares the stated objectives' wording (our baskets: their smallcase description), so treat it as a pointer, not a verdict. {c.aif}
                  </p>
                )}
              </Section>
            );
          })()}

          <Section title="Calendar-year returns" note="* part of a year (started or still running)">
            <Table head={['', ...allYears]}
              rows={entities.map((e, i) => (
                <tr key={e.id}><Name e={e} />
                  {allYears.map(y => { const v = years[i][y]; return (
                    <td key={y} style={{ ...td, color: tone(v?.r) }} title={v ? `${v.from} → ${v.to}` : ''}>{v ? `${pct(v.r)}${v.partial ? '*' : ''}` : '–'}</td>
                  ); })}
                </tr>
              ))} />
          </Section>

          {heat && (
            <Section title="Monthly returns" right={
              <select value={heat.id} onChange={e => setHeatId(e.target.value)}>{entities.map(e => <option key={e.id} value={e.id}>{e.name}</option>)}</select>}>
              {(() => {
                const r = calc.rets[entities.indexOf(heat)] || {};
                const ys = [...new Set(Object.keys(r).map(m => m.slice(0, 4)))].sort().reverse();
                const refR = calc.rets[calc.ri] || {};
                return (
                  <Table head={['Year', ...MONTHS, 'Year']}
                    rows={ys.map(y => (
                      <tr key={y}>
                        <td style={{ ...td, textAlign: 'left', fontWeight: 600 }}>{y}</td>
                        {MONTHS.map((_, k) => {
                          const m = `${y}-${String(k + 1).padStart(2, '0')}`, v = r[m];
                          const a = v == null ? 0 : Math.min(0.5, Math.abs(v) * 4);
                          return <td key={m} title={heat !== ref && refR[m] != null ? `${ref.name}: ${pct(refR[m])}` : ''}
                            style={{ ...td, textAlign: 'center', background: v == null ? undefined : v >= 0 ? `rgba(16,185,129,${a})` : `rgba(239,68,68,${a})` }}>{v == null ? '' : pct(v, 1)}</td>;
                        })}
                        <td style={{ ...td, fontWeight: 600, color: tone(years[entities.indexOf(heat)][y]?.r) }}>{pct(years[entities.indexOf(heat)][y]?.r)}</td>
                      </tr>
                    ))} />
                );
              })()}
            </Section>
          )}

          <Section title="Details">
            <Table head={['', ...entities.map(e => e.name)]}
              rows={metaKeys.map(k => (
                <tr key={k}>
                  <td style={{ ...td, textAlign: 'left', color: 'var(--text-muted)' }}>{k}</td>
                  {entities.map(e => <td key={e.id} style={{ ...td, textAlign: 'left', whiteSpace: 'normal', minWidth: 160, maxWidth: 360 }}>{e.meta?.[k] ?? '–'}</td>)}
                </tr>
              ))} />
          </Section>

          <p style={{ fontSize: '0.74rem', color: 'var(--text-muted)', margin: '0 4px 24px' }}>
            Sources: our basket index history; AMFI NAVs via mfapi.in; APMI (apmiindia.org) for PMS strategies and their benchmarks;
            NIFTY Smallcap 100 as used for our baskets' benchmark. Past performance does not guarantee future returns.
          </p>
        </>
      )}
    </div>
  );
}
