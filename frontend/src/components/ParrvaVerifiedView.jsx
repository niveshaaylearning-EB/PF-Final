import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { ShieldCheck, Download, Upload } from 'lucide-react';

import { API_BASE } from '../config.js';
import { isAdmin } from '../utils/auth';

// PaRRVA (CareEdge) verified returns, parsed from the uploaded verification
// report PDF. Every portfolio and metric in the report is shown: SEBI's
// presentation guidelines don't permit selective display of verified metrics.

const FEATURED = ['Green Energy', 'Mid & Small Cap'];

const PERIOD_LABEL = p => (p === 'SI' ? 'Since Inception' : p);

const METRIC_GROUPS = [
  { key: 'return',       title: 'Return %',                          fmt: 'pct',  signed: true, rank: true },
  { key: 'maxDrawdown',  title: 'Max Decline from Peak %',           fmt: 'pct' },
  { key: 'stdDev',       title: 'Standard Deviation %',              fmt: 'pct' },
  { key: 'sharpe',       title: 'Risk Adjusted Return (Sharpe Ratio)', fmt: 'num' },
  { key: 'recoveryDays', title: 'Days to Recover from Max Decline',  fmt: 'int' },
];

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtVal(v, fmt, signed) {
  if (v == null) return '—';
  if (fmt === 'int') return String(v);
  const s = Number(v).toFixed(2);
  const sign = signed && v > 0 ? '+' : '';
  return fmt === 'pct' ? `${sign}${s}%` : `${sign}${s}`;
}

const nameOf = p => p.basket || p.strategy;

export default function ParrvaVerifiedView() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState(null);
  const fileRef = useRef(null);
  const admin = isAdmin();

  useEffect(() => {
    axios.get(`${API_BASE}/parrva`)
      .then(r => setData(r.data))
      .catch(() => setData({ available: false }))
      .finally(() => setLoading(false));
  }, []);

  async function onUpload(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setUploading(true); setMsg(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const r = await axios.post(`${API_BASE}/admin/parrva/upload`, fd);
      setData(r.data);
      setMsg({ ok: true, text: `Updated to the report as on ${fmtDate(r.data.asOn)}.` });
    } catch (err) {
      setMsg({ ok: false, text: err.response?.data?.detail || 'Upload failed.' });
    } finally {
      setUploading(false);
    }
  }

  async function onDownload() {
    try {
      const r = await axios.get(`${API_BASE}/parrva/report.pdf`, { responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `PaRRVA_Report_${data?.asOn || 'latest'}.pdf`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch {
      setMsg({ ok: false, text: 'Could not download the report.' });
    }
  }

  if (loading) return <div style={{ textAlign: 'center', marginTop: '3rem', color: 'var(--text-muted)' }}>Loading PaRRVA verified returns…</div>;

  const uploadBtn = admin && (
    <>
      <input ref={fileRef} type="file" accept="application/pdf,.pdf" style={{ display: 'none' }} onChange={onUpload} />
      <button className="btn btn-secondary" disabled={uploading} onClick={() => fileRef.current?.click()}
        style={{ padding: '6px 12px', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
        <Upload size={14} /> {uploading ? 'Reading report…' : 'Upload new PaRRVA report'}
      </button>
    </>
  );

  const msgEl = msg && (
    <div style={{ marginBottom: '14px', fontSize: '0.82rem', color: msg.ok ? 'var(--positive)' : 'var(--negative)' }}>{msg.text}</div>
  );

  if (!data?.available) {
    return (
      <div className="glass-panel" style={{ padding: '28px', textAlign: 'center' }}>
        {msgEl}
        <p style={{ color: 'var(--text-muted)', marginTop: 0 }}>No PaRRVA verification report has been uploaded yet.</p>
        {uploadBtn && <div style={{ display: 'flex', justifyContent: 'center' }}>{uploadBtn}</div>}
      </div>
    );
  }

  const portfolios = data.portfolios || [];
  const periods = portfolios[0]?.periods || ['1M', '3M', 'SI'];
  const featured = portfolios.filter(p => FEATURED.includes(p.basket));
  const rest = portfolios.filter(p => !FEATURED.includes(p.basket));
  const inceptions = [...new Set(portfolios.map(p => p.inception).filter(Boolean))];

  function Card({ p, large }) {
    const ret = p.metrics?.return?.SI;
    const pos = (ret ?? 0) >= 0;
    return (
      <div className="glass-panel" style={{
        padding: large ? '22px 24px' : '14px 16px',
        background: pos ? 'linear-gradient(135deg,rgba(16,185,129,0.12),rgba(16,185,129,0.04))' : 'linear-gradient(135deg,rgba(239,68,68,0.12),rgba(239,68,68,0.04))',
        border: `1px solid ${pos ? 'rgba(16,185,129,0.25)' : 'rgba(239,68,68,0.25)'}`,
      }}>
        <div style={{ fontSize: large ? '0.85rem' : '0.73rem', color: 'var(--text-muted)', marginBottom: large ? '6px' : '4px', fontWeight: 600 }}>
          {nameOf(p)}
        </div>
        <div style={{ fontSize: large ? '1.9rem' : '1.3rem', fontWeight: 700, color: pos ? 'var(--positive)' : 'var(--negative)' }}>
          {fmtVal(ret, 'pct', true)}
        </div>
        <div style={{ fontSize: '0.70rem', color: 'var(--text-muted)', marginTop: '4px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
          <span>{p.stocks ?? '—'} stocks · Verified Return</span>
          <span>Since {fmtDate(p.inception)}</span>
          <span>Max decline {fmtVal(p.metrics?.maxDrawdown?.SI, 'pct')}</span>
        </div>
      </div>
    );
  }

  const thStyle = { padding: '10px 12px', textAlign: 'center', color: 'var(--text-muted)', fontWeight: 600, fontSize: '0.75rem', whiteSpace: 'nowrap' };
  const labelTd = { padding: '9px 16px', fontWeight: 700, color: 'var(--text-main)', whiteSpace: 'nowrap' };
  const groupRow = title => (
    <tr key={`g-${title}`} style={{ background: 'rgba(99,102,241,0.06)', borderTop: '2px solid rgba(255,255,255,0.08)' }}>
      <td colSpan={portfolios.length + 1} style={{ padding: '8px 16px', fontWeight: 700, fontSize: '0.78rem', color: 'var(--primary)' }}>{title}</td>
    </tr>
  );

  return (
    <div>
      {/* Verification strip */}
      <div className="glass-panel" style={{ padding: '14px 18px', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
        <ShieldCheck size={22} color="var(--positive)" />
        <div style={{ fontSize: '0.82rem', lineHeight: 1.5 }}>
          <div style={{ fontWeight: 700 }}>Verified by CareEdge PaRRVA · As on {fmtDate(data.asOn)}</div>
          <div style={{ color: 'var(--text-muted)' }}>
            {data.intermediary?.name}
            {data.intermediary?.enrolmentNo && <> · PaRRVA Enrolment {data.intermediary.enrolmentNo}</>}
            {inceptions.length === 1 && <> · Returns measured from inception on PaRRVA ({fmtDate(inceptions[0])})</>}
          </div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: '8px' }}>
          {data.hasPdf && (
            <button className="btn btn-secondary" onClick={onDownload}
              style={{ padding: '6px 12px', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={14} /> Verified report (PDF)
            </button>
          )}
          {uploadBtn}
        </div>
      </div>
      {msgEl}

      {featured.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${featured.length}, 1fr)`, gap: '16px', marginBottom: '14px' }}>
          {featured.map(p => <Card key={p.strategy} p={p} large />)}
        </div>
      )}
      {rest.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px', marginBottom: '28px' }}>
          {rest.map(p => <Card key={p.strategy} p={p} />)}
        </div>
      )}

      <div className="glass-panel" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '16px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <h3 style={{ margin: 0 }}>PaRRVA Verified Returns & Risk</h3>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
            <thead>
              <tr style={{ background: 'rgba(255,255,255,0.02)' }}>
                <th style={{ ...thStyle, textAlign: 'left', padding: '10px 16px' }}>Period</th>
                {portfolios.map(p => (
                  <th key={p.strategy} style={thStyle} title={p.strategy}>{nameOf(p)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {METRIC_GROUPS.flatMap(g => {
                const rows = [groupRow(g.title)];
                periods.forEach(per => {
                  const vals = portfolios.map(p => p.metrics?.[g.key]?.[per] ?? null);
                  const valid = vals.filter(v => v != null);
                  const best = g.rank && valid.length ? Math.max(...valid) : null;
                  const worst = g.rank && valid.length ? Math.min(...valid) : null;
                  rows.push(
                    <tr key={`${g.key}-${per}`} style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                      <td style={labelTd}>{PERIOD_LABEL(per)}</td>
                      {vals.map((v, i) => {
                        const isBest = g.rank && v != null && v === best;
                        const isWorst = g.rank && v != null && v === worst && worst !== best;
                        const color = v == null ? 'var(--text-muted)'
                          : g.signed ? (v >= 0 ? 'var(--positive)' : 'var(--negative)')
                          : 'var(--text-main)';
                        return (
                          <td key={i} style={{
                            textAlign: 'center', padding: '9px 12px', color, whiteSpace: 'nowrap',
                            fontWeight: isBest ? 800 : 500,
                            background: isBest ? 'rgba(16,185,129,0.08)' : isWorst ? 'rgba(239,68,68,0.06)' : 'transparent',
                          }}>
                            {fmtVal(v, g.fmt, g.signed)}
                            {isBest && <span style={{ marginLeft: '4px', fontSize: '0.65rem', color: 'var(--positive)' }}>▲</span>}
                            {isWorst && <span style={{ marginLeft: '4px', fontSize: '0.65rem', color: 'var(--negative)' }}>▼</span>}
                          </td>
                        );
                      })}
                    </tr>
                  );
                });
                return rows;
              })}
              {groupRow('Portfolio Snapshot')}
              {[
                ['Inception on PaRRVA', p => fmtDate(p.inception)],
                ['No. of Stocks', p => p.stocks ?? '—'],
                ['Rebalances / Modifications', p => p.rebalances ?? '—'],
                ['52-Week High (Index)', p => p.high52w?.value != null ? `${p.high52w.value.toFixed(2)} (${fmtDate(p.high52w.date)})` : '—'],
                ['52-Week Low (Index)', p => p.low52w?.value != null ? `${p.low52w.value.toFixed(2)} (${fmtDate(p.low52w.date)})` : '—'],
              ].map(([label, get]) => (
                <tr key={label} style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                  <td style={labelTd}>{label}</td>
                  {portfolios.map(p => (
                    <td key={p.strategy} style={{ textAlign: 'center', padding: '9px 12px', whiteSpace: 'nowrap', color: 'var(--text-main)' }}>{get(p)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '12px', lineHeight: 1.5 }}>
        Source: PaRRVA Performance Verification Report by CareEdge (CARE Ratings Ltd). Returns are measured from each portfolio's
        inception on PaRRVA, assuming equal capital across recommendations, and are annualised for periods over one year.
        Past performance is not indicative of future results; verified returns do not guarantee any assured returns.
      </p>
    </div>
  );
}
