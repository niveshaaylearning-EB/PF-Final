import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import axios from 'axios';
import { ArrowLeft, Users, UserPlus, Trash2, User, Clock, CheckCircle, XCircle, ShieldCheck, Shield, MessageCircle, Pencil, Check, X } from 'lucide-react';
import { getToken } from '../utils/auth';
import { API_BASE as API, API_ROOT } from '../config.js';
import DailyUpdateRecipients from '../components/DailyUpdateRecipients.jsx';

export default function ApprovedEmailsPage() {
  const navigate = useNavigate();
  const [emails,    setEmails]    = useState([]);
  const [loading,   setLoading]   = useState(true);
  const [newEmail,  setNewEmail]  = useState('');
  const [adding,    setAdding]    = useState(false);
  const [removing,  setRemoving]  = useState('');
  const [togglingAdmin, setTogglingAdmin] = useState('');
  const [error,     setError]     = useState('');
  const [success,   setSuccess]   = useState('');
  const [reapprovingAll, setReapprovingAll] = useState(false);

  // Admin-set WhatsApp number (direct correction, bypasses the user's own
  // self-verify OTP flow -- e.g. when an admin already knows a user's real
  // verified number but it's missing/wrong on this deployment)
  const [editingPhone, setEditingPhone] = useState('');
  const [phoneDraft,   setPhoneDraft]   = useState('');
  const [savingPhone,  setSavingPhone]  = useState('');

  // WhatsApp rebalance alert recipients
  const [waRecipients, setWaRecipients] = useState([]);
  const [waLoading,    setWaLoading]    = useState(true);
  const [waName,  setWaName]   = useState('');
  const [waPhone, setWaPhone]  = useState('');
  const [waEmail, setWaEmail]  = useState('');
  const [waAdding,  setWaAdding]   = useState(false);
  const [waRemoving, setWaRemoving] = useState('');
  const [waError,   setWaError]   = useState('');

  // Pending access requests (old flow)
  const [requests,      setRequests]      = useState([]);
  const [reqLoading,    setReqLoading]    = useState(true);
  const [processingId,  setProcessingId]  = useState(null);

  // Pending self-registrations (new flow)
  const [pendingRegs,       setPendingRegs]       = useState([]);
  const [pendingRegsLoading, setPendingRegsLoading] = useState(true);
  const [processingReg,     setProcessingReg]     = useState('');

  const load = useCallback(() => {
    setLoading(true);
    axios.get(`${API}/allowed-emails`)
      .then(r => setEmails(r.data || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const loadRequests = useCallback(() => {
    setReqLoading(true);
    axios.get(`${API}/access-requests`)
      .then(r => setRequests(r.data || []))
      .catch(() => setRequests([]))
      .finally(() => setReqLoading(false));
  }, []);

  const loadPendingRegs = useCallback(() => {
    setPendingRegsLoading(true);
    axios.get(`${API_ROOT}/auth/admin/pending-registrations`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
      .then(r => setPendingRegs(r.data || []))
      .catch(() => setPendingRegs([]))
      .finally(() => setPendingRegsLoading(false));
  }, []);

  const loadWaRecipients = useCallback(() => {
    setWaLoading(true);
    axios.get(`${API}/admin/whatsapp-recipients`, { headers: { Authorization: `Bearer ${getToken()}` } })
      .then(r => setWaRecipients(r.data || []))
      .catch(() => setWaRecipients([]))
      .finally(() => setWaLoading(false));
  }, []);

  useEffect(() => { load(); loadRequests(); loadPendingRegs(); loadWaRecipients(); }, [load, loadRequests, loadPendingRegs, loadWaRecipients]);

  const handleApproveReg = async (email) => {
    setProcessingReg(email);
    try {
      await axios.post(`${API_ROOT}/auth/admin/approve-registration`, { email }, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      setSuccess(`${email} approved.`);
      loadPendingRegs(); load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to approve.');
    } finally { setProcessingReg(''); }
  };

  const handleRejectReg = async (email) => {
    setProcessingReg(email);
    try {
      await axios.post(`${API_ROOT}/auth/admin/reject-registration`, { email }, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      setSuccess(`${email} registration rejected.`);
      loadPendingRegs();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to reject.');
    } finally { setProcessingReg(''); }
  };

  const handleApprove = async (id, email) => {
    setProcessingId(id);
    try {
      await axios.post(`${API}/access-requests/${id}/approve`);
      setSuccess(`${email} approved and added.`);
      loadRequests(); load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to approve.');
    } finally { setProcessingId(null); }
  };

  const handleReject = async (id, email) => {
    setProcessingId(id);
    try {
      await axios.post(`${API}/access-requests/${id}/reject`);
      setSuccess(`${email} request rejected.`);
      loadRequests();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to reject.');
    } finally { setProcessingId(null); }
  };

  const handleAdd = async (e) => {
    e.preventDefault();
    setError(''); setSuccess('');
    const em = newEmail.toLowerCase().trim();
    if (!em.endsWith('@niveshaay.com')) {
      setError('Only @niveshaay.com emails allowed');
      return;
    }
    setAdding(true);
    try {
      await axios.post(`${API}/allowed-emails`, { email: em });
      setSuccess(`${em} has been approved`);
      setNewEmail('');
      load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to add');
    } finally { setAdding(false); }
  };

  const handleReapproveAll = async () => {
    setError(''); setSuccess('');
    setReapprovingAll(true);
    try {
      const resp = await axios.post(`${API}/allowed-emails/reapprove-all`);
      const count = resp.data?.count ?? 0;
      setSuccess(count > 0
        ? `Re-approved ${count} email(s) that were stuck pending: ${resp.data.reapproved.join(', ')}`
        : 'Everyone in this list is already approved -- nothing to fix.');
      load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to re-approve all');
    } finally { setReapprovingAll(false); }
  };

  const handleToggleAdmin = async (email, nextIsAdmin) => {
    setError(''); setSuccess('');
    setTogglingAdmin(email);
    try {
      await axios.post(`${API}/allowed-emails/${encodeURIComponent(email)}/set-admin`, { is_admin: nextIsAdmin });
      setSuccess(`${email} is ${nextIsAdmin ? 'now an admin' : 'no longer an admin'}.`);
      load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to update admin status');
    } finally { setTogglingAdmin(''); }
  };

  const handleRemove = async (email) => {
    setError(''); setSuccess('');
    setRemoving(email);
    try {
      await axios.delete(`${API}/allowed-emails/${encodeURIComponent(email)}`);
      setSuccess(`${email} removed`);
      load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to remove');
    } finally { setRemoving(''); }
  };

  const handleAddWaRecipient = async (e) => {
    e.preventDefault();
    setWaError(''); setWaAdding(true);
    try {
      await axios.post(`${API}/admin/whatsapp-recipients`,
        { name: waName.trim(), phone: waPhone.trim(), email: waEmail.trim() },
        { headers: { Authorization: `Bearer ${getToken()}` } });
      setWaName(''); setWaPhone(''); setWaEmail('');
      loadWaRecipients();
    } catch (err) {
      setWaError(err.response?.data?.detail || 'Failed to add recipient');
    } finally { setWaAdding(false); }
  };

  const quickAddWaRecipient = async (name, phone, email) => {
    setWaError('');
    try {
      await axios.post(`${API}/admin/whatsapp-recipients`,
        { name, phone, email },
        { headers: { Authorization: `Bearer ${getToken()}` } });
      loadWaRecipients();
    } catch (err) {
      setWaError(err.response?.data?.detail || 'Failed to add recipient');
    }
  };

  const saveWhatsappPhone = async (email) => {
    setError('');
    const phone = phoneDraft.trim();
    if (!phone.startsWith('+') || phone.length < 8) {
      setError('Enter a valid phone number in international format, e.g. +919537407484.');
      return;
    }
    setSavingPhone(email);
    try {
      await axios.post(`${API_ROOT}/auth/admin/set-whatsapp-phone`,
        { email, phone },
        { headers: { Authorization: `Bearer ${getToken()}` } });
      setEditingPhone(''); setPhoneDraft('');
      load();
    } catch (err) {
      setError(err.response?.data?.detail || 'Failed to save WhatsApp number');
    } finally { setSavingPhone(''); }
  };

  const handleRemoveWaRecipient = async (phone) => {
    setWaError(''); setWaRemoving(phone);
    try {
      await axios.delete(`${API}/admin/whatsapp-recipients/${encodeURIComponent(phone)}`,
        { headers: { Authorization: `Bearer ${getToken()}` } });
      loadWaRecipients();
    } catch (err) {
      setWaError(err.response?.data?.detail || 'Failed to remove recipient');
    } finally { setWaRemoving(''); }
  };

  return (
    <div className="animate-slide-up" style={{ maxWidth: 640, margin: '0 auto', padding: '0 1rem 3rem' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '16px', marginBottom: '28px' }}>
        <button
          className="btn btn-secondary"
          onClick={() => navigate('/')}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 14px' }}
        >
          <ArrowLeft size={16} /> Back
        </button>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Users size={20} color="var(--primary)" />
            <h2 className="text-gradient" style={{ margin: 0, fontSize: '1.5rem' }}>Admin Panel</h2>
          </div>
          <p style={{ color: 'var(--text-muted)', margin: '4px 0 0', fontSize: '0.85rem' }}>
            Login access, admin status, WhatsApp rebalance alert recipients, and daily update recipients.
          </p>
        </div>
      </div>

      {/* Add new email */}
      <div className="glass-panel" style={{ padding: '20px 24px', marginBottom: '20px' }}>
        <h4 style={{ margin: '0 0 14px', color: 'var(--text-main)', fontSize: '0.9rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '7px' }}>
          <UserPlus size={15} color="var(--primary)" /> Add new user
        </h4>
        <form onSubmit={handleAdd} style={{ display: 'flex', gap: '10px' }}>
          <input
            type="email"
            value={newEmail}
            onChange={e => setNewEmail(e.target.value)}
            placeholder="name@niveshaay.com"
            style={{
              flex: 1, padding: '10px 14px',
              borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)',
              background: 'rgba(255,255,255,0.05)', color: 'var(--text-main)',
              fontSize: '0.88rem', outline: 'none', fontFamily: 'inherit',
            }}
          />
          <button
            type="submit"
            disabled={adding || !newEmail.trim()}
            className="btn btn-primary"
            style={{ padding: '10px 20px', whiteSpace: 'nowrap' }}
          >
            {adding ? 'Adding…' : 'Approve'}
          </button>
        </form>

        {error   && <div style={{ marginTop: '10px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#f87171', fontSize: '0.83rem' }}>{error}</div>}
        {success && <div style={{ marginTop: '10px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.3)', color: 'var(--positive)', fontSize: '0.83rem' }}>{success}</div>}
      </div>

      {/* ── Pending Self-Registrations ── */}
      <div className="glass-panel" style={{ padding: 0, overflow: 'hidden', marginBottom: '20px', border: '1px solid rgba(99,102,241,0.25)' }}>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(99,102,241,0.06)' }}>
          <UserPlus size={15} color="var(--primary)" />
          <span style={{ fontWeight: 700, color: 'var(--primary)', fontSize: '0.88rem' }}>Pending Registrations</span>
          <span style={{ fontSize: '0.72rem', background: 'rgba(99,102,241,0.2)', color: 'var(--primary)', borderRadius: '10px', padding: '2px 8px', fontWeight: 700 }}>
            {pendingRegs.length}
          </span>
        </div>
        {pendingRegsLoading ? (
          <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading…</div>
        ) : pendingRegs.length === 0 ? (
          <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>No pending registrations.</div>
        ) : pendingRegs.map((reg, i) => (
          <div key={reg.email} style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '12px 20px',
            background: i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent',
            borderBottom: i < pendingRegs.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <User size={14} color="var(--primary)" />
              <div>
                <div style={{ color: 'var(--text-main)', fontSize: '0.88rem' }}>
                  {reg.first_name} {reg.last_name}
                  <span style={{ color: 'var(--text-muted)', marginLeft: '6px', fontSize: '0.8rem' }}>({reg.email})</span>
                </div>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>
                  Registered {reg.added_at ? new Date(reg.added_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—'} IST
                </div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                onClick={() => handleApproveReg(reg.email)}
                disabled={processingReg === reg.email}
                style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 14px', borderRadius: '7px', border: '1px solid rgba(16,185,129,0.35)', background: 'rgba(16,185,129,0.1)', color: 'var(--positive)', fontSize: '0.78rem', cursor: processingReg === reg.email ? 'not-allowed' : 'pointer', opacity: processingReg === reg.email ? 0.5 : 1 }}
              >
                <CheckCircle size={12} /> Approve
              </button>
              <button
                onClick={() => handleRejectReg(reg.email)}
                disabled={processingReg === reg.email}
                style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 14px', borderRadius: '7px', border: '1px solid rgba(239,68,68,0.28)', background: 'rgba(239,68,68,0.08)', color: '#f87171', fontSize: '0.78rem', cursor: processingReg === reg.email ? 'not-allowed' : 'pointer', opacity: processingReg === reg.email ? 0.5 : 1 }}
              >
                <XCircle size={12} /> Reject
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* ── Pending Access Requests — always visible to admin ── */}
      {(
        <div className="glass-panel" style={{ padding: 0, overflow: 'hidden', marginBottom: '20px', border: '1px solid rgba(251,191,36,0.25)' }}>
          <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '10px', background: 'rgba(251,191,36,0.06)' }}>
            <Clock size={15} color="#fbbf24" />
            <span style={{ fontWeight: 700, color: '#fbbf24', fontSize: '0.88rem' }}>Pending Access Requests</span>
            <span style={{ fontSize: '0.72rem', background: 'rgba(251,191,36,0.2)', color: '#fbbf24', borderRadius: '10px', padding: '2px 8px', fontWeight: 700 }}>
              {requests.length}
            </span>
          </div>
          {reqLoading ? (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading…</div>
          ) : requests.length === 0 ? (
            <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem' }}>No pending requests.</div>
          ) : requests.map((req, i) => (
            <div key={req.id} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '12px 20px',
              background: i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent',
              borderBottom: i < requests.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <User size={14} color="#fbbf24" />
                <div>
                  <div style={{ color: 'var(--text-main)', fontSize: '0.88rem' }}>{req.email}</div>
                  <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>
                    Requested {new Date(req.requested_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })} IST
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  onClick={() => handleApprove(req.id, req.email)}
                  disabled={processingId === req.id}
                  style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 14px', borderRadius: '7px', border: '1px solid rgba(16,185,129,0.35)', background: 'rgba(16,185,129,0.1)', color: 'var(--positive)', fontSize: '0.78rem', cursor: processingId === req.id ? 'not-allowed' : 'pointer', opacity: processingId === req.id ? 0.5 : 1 }}
                >
                  <CheckCircle size={12} /> Approve
                </button>
                <button
                  onClick={() => handleReject(req.id, req.email)}
                  disabled={processingId === req.id}
                  style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 14px', borderRadius: '7px', border: '1px solid rgba(239,68,68,0.28)', background: 'rgba(239,68,68,0.08)', color: '#f87171', fontSize: '0.78rem', cursor: processingId === req.id ? 'not-allowed' : 'pointer', opacity: processingId === req.id ? 0.5 : 1 }}
                >
                  <XCircle size={12} /> Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── Approved Emails list ── */}
      <div className="glass-panel" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '0.88rem' }}>Approved users</span>
            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '2px 8px' }}>
              {emails.length} total
            </span>
          </div>
          <button
            onClick={handleReapproveAll}
            disabled={reapprovingAll}
            title="Fixes any user in this list stuck unable to log in without needing to remove and re-add them"
            style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 14px', borderRadius: '7px', border: '1px solid rgba(16,185,129,0.35)', background: 'rgba(16,185,129,0.1)', color: 'var(--positive)', fontSize: '0.78rem', fontWeight: 600, cursor: reapprovingAll ? 'not-allowed' : 'pointer', opacity: reapprovingAll ? 0.5 : 1 }}
          >
            <CheckCircle size={12} /> {reapprovingAll ? 'Re-approving…' : 'Re-approve all'}
          </button>
        </div>

        {loading ? (
          <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>Loading…</div>
        ) : emails.length === 0 ? (
          <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>No approved emails yet.</div>
        ) : (
          emails.map((em, i) => {
            const emailStr = em?.email || em;
            return (
              <div key={emailStr} style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                padding: '12px 20px',
                background: i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent',
                borderBottom: i < emails.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ width: 30, height: 30, borderRadius: '50%', background: 'rgba(99,102,241,0.15)', border: '1px solid rgba(99,102,241,0.25)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <User size={14} color="var(--primary)" />
                  </div>
                  <div>
                    <span style={{ color: 'var(--text-main)', fontSize: '0.88rem' }}>{emailStr}</span>
                    {(em?.is_founder_admin || em?.is_admin) && (
                      <span title={em?.is_founder_admin ? "Permanent admin, hardcoded in the backend -- can't be changed here" : undefined} style={{ marginLeft: '8px', fontSize: '0.68rem', fontWeight: 700, color: 'var(--primary)', background: 'rgba(99,102,241,0.12)', border: '1px solid rgba(99,102,241,0.3)', borderRadius: '4px', padding: '1px 6px' }}>
                        ADMIN
                      </span>
                    )}
                    {em?.is_approved === false && (
                      <span style={{ marginLeft: '8px', fontSize: '0.68rem', fontWeight: 700, color: '#fbbf24', background: 'rgba(251,191,36,0.12)', border: '1px solid rgba(251,191,36,0.3)', borderRadius: '4px', padding: '1px 6px' }}>
                        PENDING -- can't log in yet
                      </span>
                    )}
                    {em?.added_at && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '1px' }}>Added {em.added_at.slice(0, 10)}</div>}
                    {editingPhone === emailStr ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '3px' }}>
                        <input
                          type="tel" value={phoneDraft} onChange={e => setPhoneDraft(e.target.value)}
                          placeholder="+919537407484" disabled={savingPhone === emailStr}
                          style={{ fontSize: '0.78rem', padding: '3px 7px', width: '150px' }}
                        />
                        <button onClick={() => saveWhatsappPhone(emailStr)} disabled={savingPhone === emailStr}
                          title="Save" style={{ display: 'flex', padding: '3px', border: 'none', background: 'none', color: 'var(--positive)', cursor: 'pointer' }}>
                          <Check size={14} />
                        </button>
                        <button onClick={() => { setEditingPhone(''); setPhoneDraft(''); }} disabled={savingPhone === emailStr}
                          title="Cancel" style={{ display: 'flex', padding: '3px', border: 'none', background: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}>
                          <X size={14} />
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '1px' }}>
                        {em?.whatsapp_phone ? `WhatsApp: ${em.whatsapp_phone}` : 'No WhatsApp number on file'}
                        <button
                          onClick={() => { setEditingPhone(emailStr); setPhoneDraft(em?.whatsapp_phone || '+91'); }}
                          title={em?.whatsapp_phone ? 'Edit WhatsApp number' : 'Add WhatsApp number'}
                          style={{ display: 'flex', padding: '2px', border: 'none', background: 'none', color: 'var(--primary)', cursor: 'pointer' }}
                        >
                          <Pencil size={11} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {em?.whatsapp_phone && !waRecipients.some(r => r.phone === em.whatsapp_phone) && (
                    <button
                      onClick={() => quickAddWaRecipient(emailStr.split('@')[0].replace('.', ' '), em.whatsapp_phone, emailStr)}
                      title="Add to WhatsApp rebalance alert recipients"
                      style={{
                        display: 'flex', alignItems: 'center', gap: '5px',
                        padding: '5px 12px', borderRadius: '7px',
                        border: '1px solid rgba(16,185,129,0.3)',
                        background: 'rgba(16,185,129,0.1)',
                        color: 'var(--positive)', fontSize: '0.78rem', cursor: 'pointer',
                      }}
                    >
                      <MessageCircle size={12} /> Add to alerts
                    </button>
                  )}
                  {!em?.is_founder_admin && (
                    <button
                      onClick={() => handleToggleAdmin(emailStr, !em?.is_admin)}
                      disabled={togglingAdmin === emailStr}
                      title={em?.is_admin ? 'Revoke admin access' : 'Grant admin access'}
                      style={{
                        display: 'flex', alignItems: 'center', gap: '5px',
                        padding: '5px 12px', borderRadius: '7px',
                        border: em?.is_admin ? '1px solid rgba(239,68,68,0.28)' : '1px solid rgba(99,102,241,0.3)',
                        background: em?.is_admin ? 'rgba(239,68,68,0.08)' : 'rgba(99,102,241,0.1)',
                        color: em?.is_admin ? '#f87171' : 'var(--primary)',
                        fontSize: '0.78rem', cursor: togglingAdmin === emailStr ? 'not-allowed' : 'pointer',
                        opacity: togglingAdmin === emailStr ? 0.5 : 1,
                      }}
                    >
                      {em?.is_admin
                        ? <><Shield size={12} /> {togglingAdmin === emailStr ? 'Revoking…' : 'Revoke Admin'}</>
                        : <><ShieldCheck size={12} /> {togglingAdmin === emailStr ? 'Granting…' : 'Make Admin'}</>}
                    </button>
                  )}
                  <button
                    onClick={() => handleRemove(emailStr)}
                    disabled={removing === emailStr}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '5px',
                      padding: '5px 12px', borderRadius: '7px',
                      border: '1px solid rgba(239,68,68,0.28)',
                      background: 'rgba(239,68,68,0.08)',
                      color: '#f87171', fontSize: '0.78rem', cursor: removing === emailStr ? 'not-allowed' : 'pointer',
                      opacity: removing === emailStr ? 0.5 : 1,
                    }}
                  >
                    <Trash2 size={12} /> {removing === emailStr ? 'Removing…' : 'Remove'}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* ── WhatsApp Rebalance Alert Recipients ── */}
      <div className="glass-panel" style={{ padding: 0, overflow: 'hidden', marginTop: '20px' }}>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <MessageCircle size={15} color="var(--positive)" />
          <span style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '0.88rem' }}>WhatsApp Rebalance Alert Recipients</span>
          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '10px', padding: '2px 8px' }}>
            {waRecipients.length} total
          </span>
        </div>
        <div style={{ padding: '14px 20px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <p style={{ color: 'var(--text-muted)', margin: '0 0 12px', fontSize: '0.8rem' }}>
            Everyone listed here gets a WhatsApp message whenever one of our baskets rebalances (stocks added/removed/weight changed).
          </p>
          <form onSubmit={handleAddWaRecipient} style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <input
              type="text" value={waName} onChange={e => setWaName(e.target.value)}
              placeholder="Name" required
              style={{ flex: '1 1 140px', padding: '10px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.05)', color: 'var(--text-main)', fontSize: '0.88rem', outline: 'none', fontFamily: 'inherit' }}
            />
            <input
              type="tel" value={waPhone} onChange={e => setWaPhone(e.target.value)}
              placeholder="+919999999999" required
              style={{ flex: '1 1 160px', padding: '10px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.05)', color: 'var(--text-main)', fontSize: '0.88rem', outline: 'none', fontFamily: 'inherit' }}
            />
            <input
              type="email" value={waEmail} onChange={e => setWaEmail(e.target.value)}
              placeholder="email (optional)"
              style={{ flex: '1 1 180px', padding: '10px 14px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.05)', color: 'var(--text-main)', fontSize: '0.88rem', outline: 'none', fontFamily: 'inherit' }}
            />
            <button type="submit" disabled={waAdding || !waName.trim() || !waPhone.trim()} className="btn btn-primary" style={{ padding: '10px 20px', whiteSpace: 'nowrap' }}>
              {waAdding ? 'Adding…' : 'Add'}
            </button>
          </form>
          {waError && <div style={{ marginTop: '10px', padding: '8px 12px', borderRadius: '8px', background: 'rgba(239,68,68,0.1)', border: '1px solid rgba(239,68,68,0.3)', color: '#f87171', fontSize: '0.83rem' }}>{waError}</div>}
        </div>
        {waLoading ? (
          <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>Loading…</div>
        ) : waRecipients.length === 0 ? (
          <div style={{ padding: '32px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.88rem' }}>No recipients yet.</div>
        ) : (
          waRecipients.map((r, i) => (
            <div key={r.phone} style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '12px 20px',
              background: i % 2 === 0 ? 'rgba(255,255,255,0.02)' : 'transparent',
              borderBottom: i < waRecipients.length - 1 ? '1px solid rgba(255,255,255,0.05)' : 'none',
            }}>
              <div>
                <span style={{ color: 'var(--text-main)', fontSize: '0.88rem' }}>{r.name || '(no name)'}</span>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                  {r.phone}{r.email ? ` · ${r.email}` : ''}
                </div>
              </div>
              <button
                onClick={() => handleRemoveWaRecipient(r.phone)}
                disabled={waRemoving === r.phone}
                style={{ display: 'flex', alignItems: 'center', gap: '5px', padding: '5px 12px', borderRadius: '7px', border: '1px solid rgba(239,68,68,0.28)', background: 'rgba(239,68,68,0.08)', color: '#f87171', fontSize: '0.78rem', cursor: waRemoving === r.phone ? 'not-allowed' : 'pointer', opacity: waRemoving === r.phone ? 0.5 : 1 }}
              >
                <Trash2 size={12} /> {waRemoving === r.phone ? 'Removing…' : 'Remove'}
              </button>
            </div>
          ))
        )}
      </div>

      {/* ── Daily Update Recipients (WhatsApp / email, per person) ── */}
      <DailyUpdateRecipients />
    </div>
  );
}
