import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useOverview, usePeriods } from './useOverview.js';
import { EarthCover, Movers } from './V2Overview.jsx';
import Treemap from './Treemap.jsx';
import { pct, spct, px, cls, shortName } from './fmt.js';

const r100 = v => (v == null ? null : v / 100);

export default function V2Basket() {
  const { key } = useParams();
  const [qs] = useSearchParams();
  const hl = qs.get('hl');
  const navigate = useNavigate();
  const { data: ov, error } = useOverview();
  const periods = usePeriods();
  const [sort, setSort] = useState({ key: 'wt', dir: -1 });

  const b = ov?.baskets.find(x => x.key === key);
  const when = ov?.session?.live ? 'today' : (ov?.session?.label || 'today');

  // other baskets each stock also sits in
  const alsoIn = useMemo(() => {
    const m = {};
    (ov?.stocks || []).forEach(s => { m[s.code] = s.baskets.filter(x => x.key !== key); });
    return m;
  }, [ov, key]);

  useEffect(() => {
    if (!hl || !b) return;
    const t = setTimeout(() => document.getElementById(`h-${hl}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 250);
    return () => clearTimeout(t);
  }, [hl, b]);

  if (error) return <div className="v2-banner bad">{error}</div>;
  if (!ov) return <div className="v2-skel" style={{ height: 420 }} />;
  if (!b) return <div className="v2-empty">No basket called “{key}”. <Link to="/">Back to the overview</Link></div>;

  const m1 = r100(periods.m1?.[key]?.net), mx = periods.max?.[key];
  const real = b.holdings.filter(h => !h.cash);
  const rows = [...b.holdings].sort((x, y) => {
    const a = x[sort.key], c = y[sort.key];
    if (a == null && c == null) return 0; if (a == null) return 1; if (c == null) return -1;
    return (typeof a === 'string' ? a.localeCompare(c) : a - c) * sort.dir;
  });
  const th = (k, label, n = true, tip) => (
    <th className={`sort ${n ? 'n' : ''} ${sort.key === k ? 'sorted' : ''}`} title={tip} onClick={() => setSort(p => ({ key: k, dir: p.key === k ? -p.dir : -1 }))}>
      {label}{sort.key === k ? (sort.dir < 0 ? ' ↓' : ' ↑') : ''}
    </th>
  );
  const contrib = real.filter(h => h.dayPct != null).map(h => ({ ...h, c: h.wt * h.dayPct }));
  const maxW = Math.max(...b.holdings.map(h => h.wt), 0.01);

  return (
    <>
      <EarthCover ov={ov} onlyKey={key} kind="book" />

      <div className="v2-ph">
        <div>
          <h1>{b.name}</h1>
          <div className="meta">{b.stocks} stocks{b.cashWt > 0 ? ` · ${pct(b.cashWt, 1)} cash` : ''} · moves as of {ov.session.live && ov.session.marketOpen ? 'now (live)' : ov.session.label}</div>
        </div>
        <div className="acts">
          <Link className="vbtn sm" to="/actual">Open in Actual Portfolio</Link>
          <Link className="vbtn sm" to="/comparison">Compare</Link>
        </div>
      </div>

      <div className="v2-kpis">
        <div className="v2-kpi big">
          <div className="l">{when === 'today' ? 'Today' : when}</div>
          <div className={`v ${cls(b.dayPct)}`}>{spct(b.dayPct, 2)}</div>
          <div className="s"><span className="pos">{b.up} up</span> · <span className="neg">{b.down} down</span></div>
        </div>
        <div className="v2-kpi">
          <div className="l">1 month</div>
          <div className={`v ${cls(m1)}`}>{periods.m1 ? spct(m1, 1) : '…'}</div>
          <div className="s">basket index</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Since inception</div>
          <div className={`v ${cls(r100(mx?.net))}`}>{periods.max ? spct(r100(mx?.net), 0) : '…'}</div>
          <div className="s">{mx?.cagr != null ? `${pct(mx.cagr / 100, 1)} CAGR · from ${mx.base_date}` : ''}</div>
        </div>
        <div className="v2-kpi">
          <div className="l">Holdings vs buy price</div>
          <div className={`v ${cls(b.sinceBuy)}`}>{spct(b.sinceBuy, 1)}</div>
          <div className="s">weighted</div>
        </div>
      </div>

      <div className="v2-grid2">
        <div className="v2-panel">
          <h2>Day map</h2>
          <Treemap height={300} when={when} share="of the basket"
            items={real.map(h => ({ key: h.code, label: h.code, name: h.name, size: h.wt, wt: h.wt, dayPct: h.dayPct, code: h.code }))}
            onPick={it => navigate(`/v2/basket/${key}?hl=${encodeURIComponent(it.code)}`, { replace: true })} />
        </div>
        <div className="v2-panel">
          <h2>Movers <span className="r">{when}</span></h2>
          <Movers rows={real} when={when} onPick={r => navigate(`/v2/basket/${key}?hl=${encodeURIComponent(r.code)}`, { replace: true })} />
          {contrib.length > 0 && (
            <p className="v2-note">
              Biggest pull: <b>{shortName([...contrib].sort((x, y) => Math.abs(y.c) - Math.abs(x.c))[0].name)}</b> ({spct([...contrib].sort((x, y) => Math.abs(y.c) - Math.abs(x.c))[0].c, 2)} of the basket's move).
            </p>
          )}
        </div>
      </div>

      <div className="v2-panel">
        <h2>Holdings <span className="r">{b.holdings.length} rows</span></h2>
        <div className="v2-tw">
          <table className="v2t">
            <thead>
              <tr>
                {th('name', 'Stock', false, 'Company name and NSE code')}
                {th('wt', 'Weight in basket', true, "This stock's share of the basket today")}
                {th('price', 'Current price (₹)', true, 'Latest NSE price')}
                {th('dayPct', when === 'today' ? "Today's move" : `Move (${when.replace(' close', '')})`, true, 'Change from the previous close')}
                {th('buyPrice', 'Buy price (₹)', true, 'Average price the basket paid for its current holding')}
                {th('sinceBuy', 'Return since buy', true, 'Current price vs buy price')}
                {th('deliv', 'Delivery % (NSE)', true, "Share of today's traded volume taken for delivery rather than traded intraday; higher usually means more genuine buying or selling")}
                <th title="Other Niveshaay baskets that also hold this stock, with its weight there">Also held in (weight)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(h => (
                <tr key={h.code} id={`h-${h.code}`} style={h.code === hl ? { outline: '2px solid var(--accent2)', outlineOffset: -2 } : undefined}>
                  <td><span style={{ fontWeight: 500 }}>{shortName(h.name)}</span><span className="tk">{h.code}</span></td>
                  <td className="n">{pct(h.wt, 1)}<span className="v2-wtrack"><i style={{ width: `${h.wt / maxW * 100}%` }} /></span></td>
                  <td className="n">{px(h.price)}</td>
                  <td className={`n ${cls(h.dayPct)}`}>{h.cash ? '—' : spct(h.dayPct, 2)}</td>
                  <td className="n">{px(h.buyPrice)}</td>
                  <td className={`n ${cls(h.sinceBuy)}`}>{spct(h.sinceBuy, 1)}</td>
                  <td className="n">{h.deliv != null ? `${h.deliv.toFixed(0)}%` : '—'}</td>
                  <td className="mut" style={{ fontSize: 12 }}>
                    {(alsoIn[h.code] || []).map((x, i) => (
                      <span key={x.key}>{i ? ', ' : ''}<Link to={`/v2/basket/${x.key}?hl=${encodeURIComponent(h.code)}`}>{x.name}</Link> {pct(x.wt, 0)}</span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="v2-note">Weights, buy prices and returns are the same figures the Actual Portfolio page uses; nothing here changes them.</p>
      </div>
    </>
  );
}
