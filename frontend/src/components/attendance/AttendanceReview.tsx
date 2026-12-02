// Attendance waiting for a decision (migration 087): days where the employee
// gave their own finish time after forgetting to sign out, and sign-ins made
// offline. HODs see their department (database rules); HR sees everyone.
// Hours for these days count towards payroll only once approved.
import { errorMessage } from '../../utils/errorMessage';
import { useCallback, useEffect, useState } from 'react';
import { AdminSidebar } from '../admin/AdminSidebar';
import NotificationBell from '../notifications/NotificationBell';
import { getAttendanceForReview, reviewAttendance, type ReviewRecord } from '../../services/attendanceService';

const time = (iso: string | null) => iso
  ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' });
const hours = (a: string, b: string | null) => b ? Math.round(((new Date(b).getTime() - new Date(a).getTime()) / 3600000) * 100) / 100 : null;

export function AttendanceReview() {
  const [rows, setRows] = useState<ReviewRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<Record<string, string>>({});   // record id → corrected finish "HH:MM"

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try { setRows(await getAttendanceForReview()); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function decide(r: ReviewRecord, approve: boolean) {
    let note: string | undefined;
    if (!approve) {
      const reason = window.prompt(`Reject ${r.employee_name}'s ${day(r.date)}? ${r.is_offline_sync ? 'The day will count as absent.' : 'No hours will count for that day.'} Reason:`, '');
      if (reason === null) return;
      note = reason ? `Rejected: ${reason}` : undefined;
    }
    const corrected = edit[r.id];
    setBusy(r.id);
    setError('');
    try {
      await reviewAttendance(r.id, approve, approve && corrected ? `${r.date}T${corrected}:00+03:00` : undefined, note);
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
            <h1 style={{ margin: '0 0 0.35rem' }}>Attendance Review</h1>
            <p style={{ color: '#64748b', margin: 0, maxWidth: 680 }}>
              Days where staff forgot to sign out and gave their finish time, and sign-ins made with no signal.
              Their hours count towards payroll only after you approve. You can correct the finish time before approving.
            </p>
          </div>
          <NotificationBell />
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        <div className="card">
          <div className="card-header"><h2 className="card-title">Waiting for a decision ({rows.length})</h2></div>
          <div className="table-container">
            <table className="data-table">
              <thead>
                <tr><th>Employee</th><th>Day</th><th>Signed in</th><th>Finished</th><th>Hours</th><th>Why</th><th></th></tr>
              </thead>
              <tbody>
                {loading && <tr><td colSpan={7} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && rows.length === 0 && (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: '#94a3b8' }}>Nothing waiting. 🎉</td></tr>
                )}
                {rows.map(r => {
                  const corrected = edit[r.id];
                  const finishIso = corrected ? `${r.date}T${corrected}:00+03:00` : r.check_out_time;
                  return (
                    <tr key={r.id}>
                      <td><strong>{r.employee_name}</strong><div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{r.employee_id}</div></td>
                      <td style={{ whiteSpace: 'nowrap' }}>{day(r.date)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {time(r.check_in_time)}
                        {r.is_offline_sync && <div style={{ fontSize: '0.72rem', color: '#b45309' }}>Offline — phone time</div>}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <input type="time" className="form-control" style={{ width: 120 }}
                          value={corrected ?? (r.check_out_time ? time(r.check_out_time) : '')}
                          onChange={e => setEdit(prev => ({ ...prev, [r.id]: e.target.value }))} />
                        {!r.check_out_time && !corrected && <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Not signed out yet</div>}
                      </td>
                      <td style={{ fontVariantNumeric: 'tabular-nums' }}>{hours(r.check_in_time, finishIso) ?? '—'}</td>
                      <td style={{ fontSize: '0.85rem', maxWidth: 280 }}>
                        <div>{r.declared_reason ?? '—'}</div>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.review_reason}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.35rem' }}>
                          <button className="btn btn-sm btn-primary" disabled={busy === r.id} onClick={() => decide(r, true)}>Approve</button>
                          <button className="btn btn-sm btn-outline" style={{ color: '#dc2626', borderColor: '#fecaca' }}
                            disabled={busy === r.id} onClick={() => decide(r, false)}>Reject</button>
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

export default AttendanceReview;
