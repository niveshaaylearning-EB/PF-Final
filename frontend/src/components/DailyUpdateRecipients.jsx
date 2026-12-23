// Admin panel section: who gets the end-of-day Niveshaay basket update, on WhatsApp and/or email.
// Backend: backend/routers/daily_updates.py. The message itself is sent by the daily sender on
// Jay's PC (the "ajay portfolio" app), which reads this list fresh every evening.
import { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import { Send, Trash2, Pencil, Check, X, MessageCircle, Mail } from 'lucide-react';
import { getToken } from '../utils/auth';
import { API_BASE as API } from '../config.js';

const auth = () => ({ headers: { Authorization: `Bearer ${getToken()}` } });
const inputStyle = { flex: '1 1 150px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--panel-border, rgba(255,255,255,0.12))', background: 'var(--input-bg, rgba(255,255,255,0.05))', color: 'var(--text-main)', fontSize: '0.88rem', outline: 'none', fontFamily: 'inherit' };
const smallInput = { ...inputStyle, flex: '1 1 130px', padding: '6px 10px', fontSize: '0.82rem' };

function fmtWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? iso : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function Pill({ on, disabled, onClick, icon: Icon, label, title }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '4px 10px', borderRadius: '999px', fontSize: '0.76rem', fontWeight: 600,
        cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.45 : 1,
        border: `1px solid ${on ? 'var(--positive)' : 'rgba(255,255,255,0.15)'}`,
        background: on ? 'var(--positive-bg, rgba(34,197,94,0.12))' : 'transparent',
        color: on ? 'var(--positive)' : 'var(--text-muted)',
      }}>
      <Icon size={12} /> {label} {on ? 'on' : 'off'}
    </button>
  );
}

function LastSend({ status }) {
  const last = status?.last;
  if (!last) return <span>No daily update has been sent from this list yet.</span>;
  const wa = last.whatsapp || [];
  const waTxt = wa.length
    ? wa.map(w => `${w.name || w.to} ${w.status === 'FAILED' ? '✗' : '✓'}`).join(', ')
    : 'nobody switched on';
  const em = last.email;
  const emTxt = !em ? '—' : em.sent
    ? `sent to ${em.recipients} ${em.recipients === 1 ? 'person' : 'people'} ✓${em.failed ? ` · ${em.failed} failed (${em.reason})` : ''}`
    : em.reason;
  return <span>Last daily update: <b>{fmtWhen(last.at)}</b> · WhatsApp: {waTxt} · Email: {emTxt}</span>;
}

export default function DailyUpdateRecipients() {
  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ name: '', phone: '', email: '', sendWhatsapp: true, sendEmail: true });
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState('');          // id of the row being changed
  const [editing, setEditing] = useState(null);  // {id, name, phone, email}
  const [notes, setNotes] = useState({});        // id -> test result text
  const [remote, setRemote] = useState('');      // live site: list is managed on Jay's PC

  const load = useCallback(() => {
    axios.get(`${API}/admin/daily-update-recipients`, auth())
      .then(r => { setRows(r.data.recipients || []); setStatus(r.data.status || null); setRemote(r.data.remote || ''); })
      .catch(e => setError(e.response?.data?.detail || 'Could not load the daily update recipients'))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { load(); }, [load]);

  const add = async e => {
    e.preventDefault();
    setError(''); setAdding(true);
    const body = {
      name: form.name.trim(), phone: form.phone.trim(), email: form.email.trim(),
      sendWhatsapp: form.sendWhatsapp && !!form.phone.trim(), sendEmail: form.sendEmail && !!form.email.trim(),
    };
    try {
      const r = await axios.post(`${API}/admin/daily-update-recipients`, body, auth());
      setRows(r.data.recipients);
      setForm({ name: '', phone: '', email: '', sendWhatsapp: true, sendEmail: true });
    } catch (err) {
      setError(err.response?.data?.detail || 'Could not add this person');
    } finally { setAdding(false); }
  };

  const patch = async (id, body) => {
    setError(''); setBusy(id);
    try {
      const r = await axios.patch(`${API}/admin/daily-update-recipients/${id}`, body, auth());
      setRows(r.data.recipients);
      return true;
    } catch (err) {
      setError(err.response?.data?.detail || 'Could not save the change');
      return false;
    } finally { setBusy(''); }
  };

  const remove = async r => {
    if (!window.confirm(`Stop sending the daily update to ${r.name}?`)) return;
    setError(''); setBusy(r.id);
    try {
      const res = await axios.delete(`${API}/admin/daily-update-recipients/${r.id}`, auth());
      setRows(res.data.recipients);
    } catch (err) {
      setError(err.response?.data?.detail || 'Could not remove this person');
    } finally { setBusy(''); }
  };

  const test = async r => {
    setError(''); setBusy(r.id); setNotes(n => ({ ...n, [r.id]: 'Sending a test…' }));
    try {
      const res = await axios.post(`${API}/admin/daily-update-recipients/${r.id}/test`, {}, auth());
      const d = res.data, parts = [];
      if (d.whatsapp != null) parts.push(`WhatsApp: ${d.whatsapp === 'FAILED' ? `failed${d.whatsappError ? ` (${d.whatsappError})` : ''}` : 'sent'}`);
      if (d.email != null) parts.push(`Email: ${d.email === 'sent' ? 'sent — check your inbox (and Junk)' : d.email}`);
      // a contact detail is saved but its switch is off -> say so, or it looks like a silent failure
      (d.off || []).forEach(c => parts.push(`${c}: not sent — switched off for this person (click "${c} off" to switch it on)`));
      setNotes(n => ({ ...n, [r.id]: `Test with the ${d.date} close: ${parts.join(' · ')}` }));
      load();
    } catch (err) {
      setNotes(n => ({ ...n, [r.id]: err.response?.data?.detail || 'Test failed' }));
    } finally { setBusy(''); }
  };

  const sendToday = async r => {
    setError(''); setBusy(r.id); setNotes(n => ({ ...n, [r.id]: "Sending today's update…" }));
    try {
      const res = await axios.post(`${API}/admin/daily-update-recipients/${r.id}/send-today`, {}, auth());
      const d = res.data, parts = [];
      if (d.whatsapp != null) parts.push(`WhatsApp: ${d.whatsapp === 'FAILED' ? `failed${d.whatsappError ? ` (${d.whatsappError})` : ''}` : 'sent'}`);
      if (d.email != null) parts.push(`Email: ${d.email}`);
      setNotes(n => ({ ...n, [r.id]: `Today's update sent — ${parts.join(' · ')}` }));
      if (d.recipients) setRows(d.recipients);
      load();
    } catch (err) {
      setNotes(n => ({ ...n, [r.id]: err.response?.data?.detail || "Could not send today's update" }));
      load();
    } finally { setBusy(''); }
  };

  const saveEdit = async () => {
    const e = editing;
    const ok = await patch(e.id, {
      name: e.name.trim(), phone: e.phone.trim(), email: e.email.trim(),
      // a channel can't stay on once its contact detail is cleared
      ...(e.phone.trim() ? {} : { sendWhatsapp: false }),
      ...(e.email.trim() ? {} : { sendEmail: false }),
    });
    if (ok) setEditing(null);
  };

  const nWa = rows.filter(r => r.sendWhatsapp).length, nEm = rows.filter(r => r.sendEmail).length;

  if (remote) {
    return (
      <div className="glass-panel" style={{ padding: '14px 20px', marginTop: '20px', display: 'flex', alignItems: 'center', gap: '10px' }}>
        <Send size={15} color="var(--primary)" />
        <span style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '0.88rem' }}>Daily Update Recipients</span>
        <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>{remote}</span>
      </div>
    );
  }

  return (
    <div className="glass-panel" style={{ padding: 0, overflow: 'hidden', marginTop: '20px' }}>
      <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <Send size={15} color="var(--primary)" />
        <span style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '0.88rem' }}>Daily Update Recipients</span>
        <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '2px 8px' }}>
          {rows.length} total · {nWa} on WhatsApp · {nEm} on email
        </span>
      </div>
      <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
        <p style={{ color: 'var(--text-muted)', margin: '0 0 6px', fontSize: '0.8rem' }}>
          The end-of-day update — each basket's move and the day's top 3 gainers and losers — goes out on trading days
          between 17:00 and 21:30 IST, as soon as NSE publishes the closing prices. Switch WhatsApp and Email on or off for each person.
        </p>
        <p style={{ color: 'var(--text-muted)', margin: '0 0 12px', fontSize: '0.78rem' }}>
          <LastSend status={status} />
        </p>
        <form onSubmit={add} style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Name" required style={inputStyle} />
          <input type="tel" value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} placeholder="Mobile, e.g. +919999999999" style={{ ...inputStyle, flex: '1 1 170px' }} />
          <input type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} placeholder="Email" style={{ ...inputStyle, flex: '1 1 190px' }} />
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.82rem', color: 'var(--text-main)', cursor: 'pointer' }}>
            <input type="checkbox" checked={form.sendWhatsapp} onChange={e => setForm(f => ({ ...f, sendWhatsapp: e.target.checked }))} /> WhatsApp
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.82rem', color: 'var(--text-main)', cursor: 'pointer' }}>
            <input type="checkbox" checked={form.sendEmail} onChange={e => setForm(f => ({ ...f, sendEmail: e.target.checked }))} /> Email
          </label>
          <button type="submit" disabled={adding || !form.name.trim() || (!form.phone.trim() && !form.email.trim())} className="btn btn-primary" style={{ padding: '10px 20px', whiteSpace: 'nowrap' }}>
            {adding ? 'Adding…' : 'Add'}
          </button>
        </form>
        {error && <div style={{ marginTop: '10px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#f87171', fontSize: '0.83rem' }}>{error}</div>}
      </div>

      {loading ? (
        <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>Loading…</div>
      ) : rows.length === 0 ? (
        <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>Nobody yet — add someone above.</div>
      ) : rows.map((r, i) => {
        const ed = editing?.id === r.id ? editing : null;
        // today's update already went out: did this person get it on every switched-on channel?
        const t = r.today;
        const missing = t ? [['WhatsApp', t.whatsapp], ['Email', t.email]].filter(([, s]) => s === 'missed' || s === 'failed') : [];
        const gotAll = t && !missing.length && (t.whatsapp === 'sent' || t.email === 'sent');
        return (
          <div key={r.id} style={{ padding: '12px 20px', background: i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent', borderBottom: i < rows.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
              {ed ? (
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', flex: '1 1 420px' }}>
                  <input value={ed.name} onChange={e => setEditing({ ...ed, name: e.target.value })} placeholder="Name" style={smallInput} />
                  <input value={ed.phone} onChange={e => setEditing({ ...ed, phone: e.target.value })} placeholder="+919999999999" style={smallInput} />
                  <input value={ed.email} onChange={e => setEditing({ ...ed, email: e.target.value })} placeholder="Email" style={{ ...smallInput, flex: '1 1 180px' }} />
                </div>
              ) : (
                <div style={{ minWidth: 0 }}>
                  <span style={{ color: 'var(--text-main)', fontSize: '0.88rem', fontWeight: 500 }}>{r.name}</span>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    {r.phone || 'no mobile'} · {r.email || 'no email'}
                  </div>
                  {gotAll && <div style={{ fontSize: '0.74rem', color: 'var(--positive)', marginTop: '2px' }}>✓ Got today's update</div>}
                  {missing.length > 0 && (
                    <div style={{ fontSize: '0.74rem', color: '#f59e0b', marginTop: '2px' }}>
                      {missing.map(([c, s]) => `${c} ${s === 'failed' ? 'failed' : 'not sent'}`).join(' · ')} — today's update went out at {fmtWhen(t.at)}
                    </div>
                  )}
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {!ed && <>
                  <Pill icon={MessageCircle} label="WhatsApp" on={!!r.sendWhatsapp} disabled={busy === r.id || !r.phone}
                    title={r.phone ? 'Click to switch WhatsApp on or off' : 'Add a mobile number first (Edit)'}
                    onClick={() => patch(r.id, { sendWhatsapp: !r.sendWhatsapp })} />
                  <Pill icon={Mail} label="Email" on={!!r.sendEmail} disabled={busy === r.id || !r.email}
                    title={r.email ? 'Click to switch Email on or off' : 'Add an email address first (Edit)'}
                    onClick={() => patch(r.id, { sendEmail: !r.sendEmail })} />
                </>}
                {ed ? <>
                  <button onClick={saveEdit} disabled={busy === r.id} title="Save" style={iconBtn('var(--positive)')}><Check size={13} /> Save</button>
                  <button onClick={() => setEditing(null)} title="Cancel" style={iconBtn('var(--text-muted)')}><X size={13} /></button>
                </> : <>
                  {missing.length > 0 && (
                    <button onClick={() => sendToday(r)} disabled={busy === r.id}
                      title={`Send today's update (the one that went out at ${fmtWhen(t.at)}) to ${r.name} on: ${missing.map(m => m[0]).join(' and ')}`}
                      style={{ ...iconBtn('#fff'), background: 'var(--primary)', border: '1px solid var(--primary)', fontWeight: 600 }}>
                      <Send size={12} /> Send today's update
                    </button>
                  )}
                  <button onClick={() => test(r)} disabled={busy === r.id || (!r.sendWhatsapp && !r.sendEmail)}
                    title="Send the latest close update to this person now, on the channels switched on" style={iconBtn('var(--primary)')}>
                    <Send size={12} /> Send test
                  </button>
                  <button onClick={() => setEditing({ id: r.id, name: r.name || '', phone: r.phone || '', email: r.email || '' })} title="Edit name, mobile or email" style={iconBtn('var(--text-muted)')}>
                    <Pencil size={12} />
                  </button>
                  <button onClick={() => remove(r)} disabled={busy === r.id} title="Remove"
                    style={{ ...iconBtn('#f87171'), border: '1px solid rgba(239,68,68,0.28)', background: 'rgba(239,68,68,0.08)' }}>
                    <Trash2 size={12} />
                  </button>
                </>}
              </div>
            </div>
            {notes[r.id] && <div style={{ marginTop: '6px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>{notes[r.id]}</div>}
          </div>
        );
      })}
    </div>
  );
}

function iconBtn(color) {
  return { display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '5px 10px', borderRadius: '7px', border: '1px solid rgba(255,255,255,0.14)', background: 'transparent', color, fontSize: '0.78rem', cursor: 'pointer' };
}
