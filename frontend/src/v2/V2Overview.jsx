import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { RefreshCw, Sparkles } from 'lucide-react';
import { useOverview, usePeriods, useResults, useAlerts } from './useOverview.js';
import { coverData, mountEarthCover, stopEarthCover, coverIsOff, setCoverOn, showWelcome } from './legacy.js';
import Treemap from './Treemap.jsx';
import LaunchOrder from './V2Launch.jsx';
import { pct, spct, px, cls, shortName, fmtDate } from './fmt.js';

const todayIso = () => new Date(Date.now() + (new Date().getTimezoneOffset() + 330) * 60000).toISOString().slice(0, 10);
const r100 = v => (v == null ? null : v / 100);

// ── Earth cover host (shared with the basket page) ─────────────────────────
export function EarthCover({ ov, onlyKey, kind }) {
  const wrap = useRef(null);
  const [off, setOff] = useState(() => coverIsOff(kind));
  useEffect(() => {
    const on = () => setOff(coverIsOff(kind));
    window.addEventListener('v2-cover-refresh', on);
    return () => window.removeEventListener('v2-cover-refresh', on);
  }, [kind]);
  useEffect(() => {
    window.S && (window.S.view = kind);
    if (!off && ov && wrap.current) mountEarthCover(wrap.current, coverData(ov, onlyKey), kind);
  }, [ov, onlyKey, kind, off]);
  useEffect(() => () => stopEarthCover(wrap.current), [off, onlyKey]);
  if (off) {
    return <div className="v2-coveroff"><button onClick={() => setCoverOn(kind)}>Show the Earth cover</button></div>;
  }
  if (kind !== 'fund' || onlyKey) return <div className="v2-coverwrap" ref={wrap} />;
  return (
    <div className="v2-coverhost">
      <div className="v2-coverwrap" ref={wrap} />
      <LaunchOrder ov={ov} wrapRef={wrap} />
    </div>
  );
}

// ── diverging bars: biggest up and down moves ──────────────────────────────
export function Movers({ rows, onPick, when }) {
  const up = rows.filter(r => r.dayPct > 0).sort((a, b) => b.dayPct - a.dayPct).slice(0, 8);
  const dn = rows.filter(r => r.dayPct < 0).sort((a, b) => a.dayPct - b.dayPct).slice(0, 8);
  const max = Math.max(0.01, ...[...up, ...dn].map(r => Math.abs(r.dayPct)));
  const bar = r => {
    const w = Math.abs(r.dayPct) / max * 50;
    return <i style={r.dayPct >= 0
      ? { left: '50%', width: `${w}%`, background: 'var(--pos)' }
      : { right: '50%', width: `${w}%`, background: 'var(--neg)' }} />;
  };
  const row = r => (
    <div className="row" key={r.code}>
      <span className="nm" onClick={() => onPick(r)} title={r.name}>{shortName(r.name)}</span>
      <span className="tr">{bar(r)}</span>
      <span className={`n ${cls(r.dayPct)}`}>{spct(r.dayPct, 2)}</span>
    </div>
  );
  if (!up.length && !dn.length) return <div className="v2-empty">No moves {when}.</div>;
  return <div className="v2-bars">{up.map(row)}{up.length > 0 && dn.length > 0 && <div className="sep" />}{dn.map(row)}</div>;
}

function useSort(initial) {
  const [s, setS] = useState(initial);
  const th = (key, label, n = true) => (
    <th className={`sort ${n ? 'n' : ''} ${s.key === key ? 'sorted' : ''}`}
      onClick={() => setS(p => ({ key, dir: p.key === key ? -p.dir : -1 }))}>
      {label}{s.key === key ? (s.dir < 0 ? ' ↓' : ' ↑') : ''}
    </th>
  );
  const sort = (rows, get) => [...rows].sort((a, b) => {
    const x = get(a, s.key), y = get(b, s.key);
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * s.dir;
  });
  return { th, sort };
}

export default function V2Overview() {
  const { data: ov, error, reload } = useOverview();
  const periods = usePeriods();
  const results = useResults();
  const alerts = useAlerts();
  const navigate = useNavigate();
  const [tmBy, setTmBy] = useState('holding');
  const [busy, setBusy] = useState(false);
  const bs = useSort({ key: 'dayPct', dir: -1 });

  const when = ov?.session?.live ? 'today' : (ov?.session?.label || 'today');
  const openStock = (code, basketName) => {
    const b = (ov?.baskets || []).find(x => x.name === basketName && x.holdings.some(h => h.code === code))
      || (ov?.baskets || []).find(x => x.holdings.some(h => h.code === code));
    if (b) navigate(`/v2/basket/${b.key}?hl=${encodeURIComponent(code)}`);
  };

  const upcoming = useMemo(() => {
    const t = todayIso();
    return (Array.isArray(results) ? results : []).filter(e => e.date >= t).sort((a, b) => a.date.localeCompare(b.date));
  }, [results]);

  if (error) return <div className="v2-banner bad">{error}</div>;
  if (!ov) {
    return (
      <>
        <div className="v2-skel" style={{ height: 420, marginBottom: 18 }} />
        <div className="v2-kpis">{[0, 1, 2, 3].map(i => <div key={i} className="v2-skel" style={{ height: 86 }} />)}</div>
      </>
    );
  }

  const t = ov.totals;
  const nifty = ov.indices.find(i => i.key === 'Nifty 50');
  const sm = ov.indices.find(i => i.key === 'Smallcap 250');
  const ranked = ov.baskets.filter(b => b.dayPct != null).sort((a, b) => b.dayPct - a.dayPct);
  const best = ranked[0], worst = ranked[ranked.length - 1];
  const real = ov.stocks.filter(s => !s.cash && s.dayPct != null);
  const topUp = [...real].sort((a, b) => b.dayPct - a.dayPct)[0];
  const topDn = [...real].sort((a, b) => a.dayPct - b.dayPct)[0];
  const vsNifty = nifty?.dayPct != null && t.dayPct != null ? t.dayPct - nifty.dayPct : null;

  const tmItems = tmBy === 'holding'
    ? ov.stocks.filter(s => !s.cash).map(s => ({
        key: s.code, label: s.code, name: s.name, size: s.wt, wt: s.wt, dayPct: s.dayPct,
        sub: s.baskets.map(b => `${b.name} ${pct(b.wt, 1)}`).join(', '), code: s.code, basket: s.baskets[0]?.name,
      }))
    : ov.baskets.map(b => ({
        key: b.key, label: b.name, name: b.name, size: 1, wt: 1 / ov.baskets.length, dayPct: b.dayPct,
        sub: `${b.stocks} stocks`, basketKey: b.key,
      }));

  const basketRows = bs.sort(ov.baskets, (b, k) => {
    if (k === 'm1') return periods.m1?.[b.key]?.net;
    if (k === 'max') return periods.max?.[b.key]?.net;
    if (k === 'cagr') return periods.max?.[b.key]?.cagr;
    if (k === 'name') return b.name;
    return b[k];
  });

  const exposure = ov.stocks.filter(s => !s.cash).slice(0, 12);
  const maxExp = Math.max(...exposure.map(s => s.wt), 0.01);

  const targetHits = (alerts || []).filter(a => a.type === 'target_hit');
  const slHits = (alerts || []).filter(a => a.type === 'stoploss_hit');
  const wlDue = (alerts || []).filter(a => a.type === 'watchlist_review_due' || a.type === 'watchlist_target_hit');

  return (
    <>
      <EarthCover ov={ov} kind="fund" />

      <div className="v2-ph">
        <div>
          <h1>Overview</h1>
          <div className="meta">{t.baskets} baskets · {t.stocks} stocks · moves as of {ov.session.live && ov.session.marketOpen ? 'now (live)' : ov.session.label}</div>
        </div>
        <div className="acts">
          <button className="vbtn sm" onClick={() => showWelcome(true)}><Sparkles size={13} /> Welcome screen</button>
          <button className="vbtn sm" disabled={busy} onClick={() => { setBusy(true); reload().finally(() => setBusy(false)); }}>
            <RefreshCw size={13} className={busy ? 'spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      {slHits.length > 0 && (
        <div className="v2-banner bad"><b>Stop-loss hit:</b>
          {slHits.map((a, i) => <span key={i}>{a.stock_code} in {a.basket_name} at ₹{px(a.cmp)} (SL ₹{px(a.stoploss)}){i < slHits.length - 1 ? ',' : ''}</span>)}
        </div>
      )}
      {targetHits.length > 0 && (
        <div className="v2-banner good"><b>Target hit:</b>
          {targetHits.map((a, i) => <span key={i}>{a.stock_code} in {a.basket_name} at ₹{px(a.cmp)} (target ₹{px(a.target_price)}){i < targetHits.length - 1 ? ',' : ''}</span>)}
        </div>
      )}
      {wlDue.length > 0 && (
        <div className="v2-banner info"><b>Watchlist:</b> {wlDue.length} stock{wlDue.length === 1 ? '' : 's'} need a look. <Link to="/actual">Open Actual Portfolio</Link></div>
      )}

      <div className="v2-kpis">
        <div className="v2-kpi big">
          <div className="l">Average basket, {when}</div>
          <div className={`v ${cls(t.dayPct)}`}>{spct(t.dayPct, 2)}</div>
          <div className="s">{vsNifty == null ? '' : <>{spct(vsNifty, 2)} vs Nifty 50</>}</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Stocks up / down</div>
          <div className="v"><span className="pos">{t.up}</span> <span className="mut" style={{ fontWeight: 400 }}>/</span> <span className="neg">{t.down}</span></div>
          <div className="s">of {t.stocks} held · {t.stocks - t.up - t.down} flat</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Best basket</div>
          <div className={`v ${cls(best?.dayPct)}`} style={{ fontSize: 21 }}>{best ? spct(best.dayPct, 2) : '—'}</div>
          <div className="s">{best?.name}</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Weakest basket</div>
          <div className={`v ${cls(worst?.dayPct)}`} style={{ fontSize: 21 }}>{worst ? spct(worst.dayPct, 2) : '—'}</div>
          <div className="s">{worst?.name}</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Holdings vs buy price</div>
          <div className={`v ${cls(t.sinceBuy)}`} style={{ fontSize: 21 }}>{spct(t.sinceBuy, 1)}</div>
          <div className="s">average basket, weighted</div>
        </div>
      </div>

      <p className="v2-story">
        Across the <b>{t.baskets} baskets</b>, the average move {when === 'today' ? 'today' : `on ${when.replace(' close', '')}`} was <b className={cls(t.dayPct)}>{spct(t.dayPct, 2)}</b>
        {nifty?.dayPct != null && <> against <b>{spct(nifty.dayPct, 2)}</b> for the Nifty 50{sm?.dayPct != null && <> and <b>{spct(sm.dayPct, 2)}</b> for the Smallcap 250</>}</>}.
        {' '}<b>{t.up}</b> of {t.stocks} stocks rose.
        {best && worst && best !== worst && <> <b>{best.name}</b> led ({spct(best.dayPct, 2)}); <b>{worst.name}</b> lagged ({spct(worst.dayPct, 2)}).</>}
        {topUp && topDn && <> Biggest moves: <b>{shortName(topUp.name)}</b> <span className="pos">{spct(topUp.dayPct, 1)}</span> and <b>{shortName(topDn.name)}</b> <span className="neg">{spct(topDn.dayPct, 1)}</span>.</>}
      </p>

      <div className="v2-ixstrip">
        {ov.indices.map(i => (
          <div className="c" key={i.key}>
            {i.label}
            <b>{px(i.price)}</b>
            <span className={i.key === 'India VIX' ? '' : cls(i.dayPct)}>{spct(i.dayPct, 2)}</span>
            {i.pe ? <span className="mut"> · P/E {i.pe.toFixed(1)}</span> : null}
          </div>
        ))}
      </div>

      {upcoming.length > 0 && (
        <div className="v2-rstrip">
          <span className="k">Next results</span>
          {upcoming.slice(0, 6).map((e, i) => (
            <span key={i}><a onClick={() => openStock(e.stock_code)}>{e.stock_code}</a> <span className="d">{fmtDate(e.date)}</span></span>
          ))}
          <Link to="/calendar" className="d" style={{ marginLeft: 'auto' }}>Calendar →</Link>
        </div>
      )}

      <div className="v2-panel">
        <h2>
          Day map
          <span className="r">
            <span className="v2-seg">
              <button className={tmBy === 'holding' ? 'on' : ''} onClick={() => setTmBy('holding')}>By holding</button>
              <button className={tmBy === 'basket' ? 'on' : ''} onClick={() => setTmBy('basket')}>By basket</button>
            </span>
          </span>
        </h2>
        <Treemap items={tmItems} when={when}
          share={tmBy === 'holding' ? 'of all baskets (equal mix)' : 'each basket counted equally'}
          onPick={it => (it.basketKey ? navigate(`/v2/basket/${it.basketKey}`) : openStock(it.code, it.basket))} />
      </div>

      <div className="v2-panel">
        <h2>Baskets <span className="r">click a row to open it</span></h2>
        <div className="v2-tw">
          <table className="v2t">
            <thead>
              <tr>
                {bs.th('name', 'Basket', false)}
                {bs.th('stocks', 'Stocks')}
                {bs.th('dayPct', when === 'today' ? 'Today' : when.replace(' close', ''))}
                {bs.th('m1', '1M')}
                {bs.th('max', 'Since inception')}
                {bs.th('cagr', 'CAGR')}
                {bs.th('sinceBuy', 'Holdings vs buy')}
                <th className="n">Up / down</th>
                <th>Top holding</th>
              </tr>
            </thead>
            <tbody>
              {basketRows.map(b => {
                const m1 = r100(periods.m1?.[b.key]?.net), mx = periods.max?.[b.key];
                return (
                  <tr key={b.key} style={{ cursor: 'pointer' }} onClick={() => navigate(`/v2/basket/${b.key}`)}>
                    <td><a className="nm">{b.name}</a></td>
                    <td className="n">{b.stocks}</td>
                    <td className={`n ${cls(b.dayPct)}`}>{spct(b.dayPct, 2)}</td>
                    <td className={`n ${cls(m1)}`}>{periods.m1 ? spct(m1, 1) : '…'}</td>
                    <td className={`n ${cls(r100(mx?.net))}`}>{periods.max ? spct(r100(mx?.net), 0) : '…'}</td>
                    <td className="n">{mx?.cagr != null ? pct(mx.cagr / 100, 1) : periods.max ? '—' : '…'}</td>
                    <td className={`n ${cls(b.sinceBuy)}`}>{spct(b.sinceBuy, 1)}</td>
                    <td className="n"><span className="pos">{b.up}</span> / <span className="neg">{b.down}</span></td>
                    <td>{b.top}<span className="mut"> {pct(b.topWt, 0)}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="v2-note">Today = weighted move of each basket's holdings. 1M and since inception come from the basket index history (last point {periods.m1 ? fmtDate(Object.values(periods.m1)[0]?.latest_date) : '…'}). Holdings vs buy = weighted return of current holdings over their buy price.</p>
      </div>

      <div className="v2-grid2">
        <div className="v2-panel">
          <h2>Movers <span className="r">{when}</span></h2>
          <Movers rows={real} when={when} onPick={r => openStock(r.code, r.baskets[0]?.name)} />
        </div>
        <div className="v2-panel">
          <h2>Biggest exposures <span className="r">equal mix of all baskets</span></h2>
          <div className="v2-hbar">
            {exposure.map(s => (
              <div className="row" key={s.code}>
                <span className="nm" style={{ cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  onClick={() => openStock(s.code, s.baskets[0]?.name)} title={s.name}>{shortName(s.name)}</span>
                <span className="tr"><i style={{ width: `${s.wt / maxExp * 100}%` }} /></span>
                <span className="n" style={{ textAlign: 'right' }}>{pct(s.wt, 1)}</span>
                <span className="names">{s.baskets.map(b => `${b.name} ${pct(b.wt, 0)}`).join(' · ')}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="v2-panel">
        <h2>Results calendar <span className="r"><Link to="/calendar">Full calendar →</Link></span></h2>
        {upcoming.length ? (
          <div className="v2-cal">
            {upcoming.slice(0, 10).map((e, i) => {
              const soon = (new Date(e.date) - new Date(todayIso())) / 864e5 <= 3;
              return [
                <div key={`d${i}`} className={`dt ${soon ? 'soon' : ''}`}>{fmtDate(e.date)}</div>,
                <div key={`e${i}`} className="ev"><b>{e.stock_code}</b><small>{e.purpose}</small><small>{(e.baskets || []).join(', ')}</small></div>,
              ];
            })}
          </div>
        ) : <div className="v2-empty">{results === null ? 'Loading…' : 'No announced results dates for held stocks yet.'}</div>}
      </div>
    </>
  );
}
