// My away plans (migration 090): status of each plan and its approval steps.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { openAwayPlanForm } from '../../services/awayPlanDocs';
import { errorMessage } from '../../utils/errorMessage';
import {
  getMyAwayPlans, cancelAwayPlan, awayTypeLabel, dateRange, kes,
  STATUS_INFO, TIER_STEPS, PER_DIEM_STATUS, type AwayPlan,
} from '../../services/awayPlanService';

const today = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

function Steps({ p }: { p: AwayPlan }) {
  const steps = TIER_STEPS[p.approval_tier ?? 'hod_hr'];
  const doneUpTo = p.status === 'hr_approved' ? steps.length
    : p.status === 'awaiting_finance' ? 2 : p.status === 'hod_approved' ? 1 : 0;
  const rejectedAt = p.status === 'hod_rejected' ? 0 : p.status === 'hr_rejected' ? 1 : p.status === 'finance_rejected' ? 2 : -1;
  if (p.source === 'team_event') return <span style={{ fontSize: '0.75rem', color: '#64748b' }}>Team event (set by HOD)</span>;
  return (
    <span style={{ fontSize: '0.75rem' }}>
      {steps.map((s, i) => {
        const color = i === rejectedAt ? '#dc2626' : i < doneUpTo ? '#059669' : '#94a3b8';
        const mark = i === rejectedAt ? '✗' : i < doneUpTo ? '✓' : '○';
        return <span key={s} style={{ color, marginRight: 8, whiteSpace: 'nowrap' }}>{mark} {s}</span>;
      })}
    </span>
  );
}

export function MyAwayPlans() {
  const [plans, setPlans] = useState<AwayPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setPlans(await getMyAwayPlans()); setError(''); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function cancel(p: AwayPlan) {
    if (!window.confirm(`Cancel your plan for ${p.destination ?? 'this'} (${dateRange(p.start_date, p.end_date)})?`)) return;
    setBusy(p.id);
    try { await cancelAwayPlan(p.id); await load(); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setBusy(null); }
  }

  const canCancel = (p: AwayPlan) => p.source !== 'team_event' && !p.per_diem_run_id &&
    (['pending', 'hod_approved', 'awaiting_finance'].includes(p.status) || (p.status === 'hr_approved' && p.start_date > today()));

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', marginBottom: '1.25rem', flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ margin: '0 0 0.35rem' }}>My away plans</h1>
            <p style={{ color: '#64748b', margin: 0 }}>On approved days you don't need to sign in at the office.</p>
          </div>
          <Link to="/attendance/ooo/new" className="btn btn-primary">＋ New away plan</Link>
        </div>
        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}
        <div className="card">
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>When</th><th>What / where</th><th>Per diem</th><th>Status</th><th>Approvals</th><th></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && plans.length === 0 && (
                  <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>No away plans yet.</td></tr>
                )}
                {plans.map(p => {
                  const s = STATUS_INFO[p.status] ?? STATUS_INFO.pending;
                  const note = p.finance_comments || p.hr_comments || (p.hod_comments !== 'Team event' ? p.hod_comments : null);
                  return (
                    <tr key={p.id}>
                      <td style={{ whiteSpace: 'nowrap' }}>{dateRange(p.start_date, p.end_date)}
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{p.total_days} day{Number(p.total_days) === 1 ? '' : 's'}</div></td>
                      <td>
                        <strong>{awayTypeLabel(p.absence_type)}</strong>{p.abroad && ' 🌍'} — {p.destination ?? '—'}
                        <div style={{ fontSize: '0.78rem', color: '#64748b' }}>{p.reason}</div>
                        {note && <div style={{ fontSize: '0.75rem', color: '#92400e', marginTop: 2 }}>“{note}”</div>}
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: '0.85rem' }}>
                        {Number(p.per_diem_days) > 0 ? <>{kes(p.per_diem_days * p.per_diem_rate)}
                          <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                            {p.per_diem_days} × {kes(p.per_diem_rate)}{p.per_diem_activity ? ` · ${p.per_diem_activity}` : ''}
                          </div>
                          <div style={{ fontSize: '0.72rem', color: PER_DIEM_STATUS[p.per_diem_status ?? 'none'].color }}>
                            {p.per_diem_status === 'approved'
                              ? (p.per_diem_via_payroll ? 'Approved · paid with payroll' : 'Approved · paid separately')
                              : PER_DIEM_STATUS[p.per_diem_status ?? 'none'].label.replace(/^./, c => c.toUpperCase())}
                          </div></> : <span style={{ color: '#94a3b8', fontSize: '0.8rem' }}>— <div style={{ fontSize: '0.7rem' }}>set by HR if it applies</div></span>}
                      </td>
                      <td><span style={{ background: s.bg, color: s.color, borderRadius: 4, padding: '2px 8px', fontSize: '0.78rem', fontWeight: 600, whiteSpace: 'nowrap' }}>{s.label}</span></td>
                      <td><Steps p={p} /></td>
                      <td><div style={{ display: 'flex', gap: '0.35rem' }}>
                        <button className="btn btn-sm btn-outline" title="Print the authorisation form" onClick={() => openAwayPlanForm(p.id)}>🖨</button>
                        {canCancel(p) && (
                        <button className="btn btn-sm btn-outline" disabled={busy === p.id} onClick={() => cancel(p)}>Cancel</button>
                        )}</div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

export default MyAwayPlans;
