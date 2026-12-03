// Away plans waiting for my decision (migration 090). HODs see their
// department's plans; HR sees plans after the HOD (or for an absent HOD);
// Finance sees plans with per diem, costs or travel abroad, and can correct
// the per diem and choose how it's paid.
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { openAwayPlanForm } from '../../services/awayPlanDocs';
import NotificationBell from '../notifications/NotificationBell';
import { errorMessage } from '../../utils/errorMessage';
import {
  getPlansToDecide, decideAwayPlan, awayTypeLabel, dateRange, kes,
  STEP_LABEL, TIER_STEPS, type PlanToDecide,
} from '../../services/awayPlanService';

interface FinanceEdit { days: string; rate: string; viaPayroll: boolean }

export function AwayApprovals() {
  const [rows, setRows] = useState<PlanToDecide[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [fin, setFin] = useState<Record<string, FinanceEdit>>({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getPlansToDecide();
      setRows(data);
      setFin(Object.fromEntries(data.filter(r => r.my_step === 'finance').map(r => [r.id, {
        days: String(r.per_diem_days ?? 0), rate: String(r.per_diem_rate ?? 0), viaPayroll: r.per_diem_via_payroll ?? true,
      }])));
      setError('');
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function decide(r: PlanToDecide, approve: boolean) {
    let comments: string | undefined;
    if (!approve) {
      const what = r.my_step === 'finance' && r.status === 'hr_approved' ? 'per diem (the plan stays approved)' : 'plan';
      const reason = window.prompt(`Decline ${r.employee_name}'s ${what} — ${r.destination}, ${dateRange(r.start_date, r.end_date)}? Reason:`, '');
      if (reason === null) return;
      comments = reason;
    }
    const f = fin[r.id];
    setBusy(r.id);
    setError('');
    try {
      await decideAwayPlan(r.id, approve, comments, r.my_step === 'finance' && f
        ? { perDiemDays: Number(f.days) || 0, perDiemRate: Number(f.rate) || 0, viaPayroll: f.viaPayroll } : undefined);
      setRows(prev => prev.filter(x => x.id !== r.id));
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setBusy(null); }
  }

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', marginBottom: '1.25rem' }}>
          <div>
            <h1 style={{ margin: '0 0 0.35rem' }}>Away approvals</h1>
            <p style={{ color: '#64748b', margin: 0, maxWidth: 700 }}>
              Away plans waiting for you. One day in Kenya with no costs needs the HOD only; longer plans, travel and training
              also need HR; anything abroad or with per diem or costs also needs Finance. HR sets any per diem (Per Diem page)
              and decides for a HOD who is on leave, for the HOD's own plans, and after 2 working days.
            </p>
          </div>
          <NotificationBell />
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        <div className="card">
          <div className="card-header"><h2 className="card-title">Waiting for you ({rows.length})</h2></div>
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>Employee</th><th>When</th><th>What / where</th><th>Per diem &amp; costs</th><th>Your step</th><th></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && rows.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>Nothing waiting. 🎉</td></tr>}
                {rows.map(r => {
                  const f = fin[r.id];
                  const pd = f ? (Number(f.days) || 0) * (Number(f.rate) || 0) : r.per_diem_days * r.per_diem_rate;
                  return (
                    <tr key={r.id}>
                      <td>
                        <strong>{r.employee_name}</strong>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.employee_no}{r.department ? ` · ${r.department}` : ''}</div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {dateRange(r.start_date, r.end_date)}
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.total_days} day{Number(r.total_days) === 1 ? '' : 's'}</div>
                        {r.is_retrospective && <div style={{ fontSize: '0.72rem', color: '#b45309' }}>Recorded afterwards</div>}
                      </td>
                      <td style={{ maxWidth: 320 }}>
                        <strong>{awayTypeLabel(r.absence_type)}</strong>{r.abroad && ' 🌍 abroad'} — {r.destination}
                        <div style={{ fontSize: '0.8rem', color: '#475569' }}>{r.reason}</div>
                        {r.handover_notes && <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Handover: {r.handover_notes}</div>}
                        {r.source === 'team_event' && <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Team event</div>}
                        {(r.hod_comments && r.hod_comments !== 'Team event') && <div style={{ fontSize: '0.75rem', color: '#64748b' }}>HOD: “{r.hod_comments}”</div>}
                        {r.hr_comments && <div style={{ fontSize: '0.75rem', color: '#64748b' }}>HR: “{r.hr_comments}”</div>}
                      </td>
                      <td style={{ fontSize: '0.85rem', minWidth: 190 }}>
                        {f ? (
                          <div style={{ display: 'grid', gap: 4 }}>
                            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                              <input type="number" className="form-control" style={{ width: 70 }} min={0} step={0.5} value={f.days}
                                onChange={e => setFin(p => ({ ...p, [r.id]: { ...f, days: e.target.value } }))} />
                              <span>×</span>
                              <input type="number" className="form-control" style={{ width: 100 }} min={0} step={1} value={f.rate}
                                onChange={e => setFin(p => ({ ...p, [r.id]: { ...f, rate: e.target.value } }))} />
                            </div>
                            <strong>{kes(pd)}</strong>
                            <label style={{ fontSize: '0.75rem', display: 'flex', gap: 4, alignItems: 'center' }}>
                              <input type="checkbox" checked={f.viaPayroll}
                                onChange={e => setFin(p => ({ ...p, [r.id]: { ...f, viaPayroll: e.target.checked } }))} />
                              Pay through payroll (untick if paid separately)
                            </label>
                          </div>
                        ) : (
                          <>{pd > 0 ? <>{kes(pd)}<div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.per_diem_days} × {kes(r.per_diem_rate)}</div></> : '—'}</>
                        )}
                        {r.per_diem_activity && <div style={{ fontSize: '0.72rem', color: '#64748b' }}>{r.per_diem_activity}</div>}
                        {(r.my_step === 'hr' || r.my_step === 'hod_by_hr') && (
                          <Link to={`/attendance/per-diem?plan=${r.id}`} style={{ fontSize: '0.75rem', display: 'inline-block', marginTop: 4 }}>
                            {pd > 0 ? 'Change per diem' : '＋ Set per diem'}
                          </Link>
                        )}
                        {Number(r.estimated_cost) > 0 && <div style={{ fontSize: '0.75rem', color: '#475569', marginTop: 4 }}>Other costs: {kes(r.estimated_cost)}</div>}
                      </td>
                      <td style={{ fontSize: '0.8rem' }}>
                        <strong>{STEP_LABEL[r.my_step]}</strong>
                        {r.my_step === 'finance' && r.status === 'hr_approved'
                          ? <div style={{ fontSize: '0.72rem', color: '#b45309' }}>Per diem only — the plan is already approved</div>
                          : <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{TIER_STEPS[r.approval_tier ?? 'hod_hr'].join(' → ')}</div>}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.35rem' }}>
                          <button className="btn btn-sm btn-outline" title="Print the authorisation form" onClick={() => openAwayPlanForm(r.id)}>🖨</button>
                          <button className="btn btn-sm btn-primary" disabled={busy === r.id} onClick={() => decide(r, true)}>Approve</button>
                          <button className="btn btn-sm btn-outline" style={{ color: '#dc2626', borderColor: '#fecaca' }}
                            disabled={busy === r.id} onClick={() => decide(r, false)}>Decline</button>
                        </div>
                      </td>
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

export default AwayApprovals;
