// Attendance waiting for a decision (migration 087): days where the employee
// gave their own finish time after forgetting to sign out, and sign-ins made
// offline. HODs see their department (database rules); HR sees everyone.
// Hours for these days count towards payroll only once approved.
import { errorMessage } from '../../utils/errorMessage';
import { useCallback, useEffect, useState } from 'react';
import { AdminSidebar } from '../admin/AdminSidebar';
import NotificationBell from '../notifications/NotificationBell';
import { getAttendanceForReview, getReviewRouting, getSessionsForRecords, reviewAttendance, setRemoteWorkPermission, type ReviewRecord, type ReviewRoute, type SessionLocation } from '../../services/attendanceService';
import { SessionLocations } from './MapLink';
import { supabase } from '../../lib/supabaseClient';
import { useAuth } from '../../hooks/useAuth';

interface StaffRow { id: string; first_name: string; last_name: string; employee_id: string | null; remote_work_allowed: boolean; remote_work_note: string | null }

const time = (iso: string | null) => iso
  ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : '—';
const day = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short' });
const hours = (a: string, b: string | null) => b ? Math.round(((new Date(b).getTime() - new Date(a).getTime()) / 3600000) * 100) / 100 : null;

export function AttendanceReview() {
  const { profile } = useAuth();
  const [tab, setTab] = useState<'review' | 'remote'>('review');
  const [staff, setStaff] = useState<StaffRow[]>([]);
  const [rows, setRows] = useState<ReviewRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState<Record<string, string>>({});   // record id → corrected finish "HH:MM"
  const [routes, setRoutes] = useState<Record<string, ReviewRoute>>({});
  const [sessionsByRecord, setSessionsByRecord] = useState<Record<string, SessionLocation[]>>({});
  const isHr = ['hr_admin', 'super_admin'].includes(profile?.role ?? '') || profile?.secondary_role === 'hr_admin';
  const [show, setShow] = useState<'all' | 'hr'>('all');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [records, routing] = await Promise.all([
        getAttendanceForReview(),
        getReviewRouting().catch(() => ({} as Record<string, ReviewRoute>)),  // before 089 is run
      ]);
      setRows(records);
      setRoutes(routing);
      setSessionsByRecord(await getSessionsForRecords(records.map(r => r.id)));
    }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const needsHr = rows.filter(r => routes[r.id]?.route === 'hr');
  // HR: items that need HR first
  const visible = (isHr && show === 'hr' ? needsHr : rows).slice()
    .sort((a, b) => (routes[a.id]?.route === 'hr' ? 0 : 1) - (routes[b.id]?.route === 'hr' ? 0 : 1));

  // Remote-work permissions: HODs see their department, HR everyone
  const isHodOnly = profile?.role === 'hod';
  const loadStaff = useCallback(async () => {
    let q = supabase.from('users_profile')
      .select('id, first_name, last_name, employee_id, remote_work_allowed, remote_work_note')
      .eq('is_active', true).order('first_name');
    if (isHodOnly && profile?.department_id) q = q.eq('department_id', profile.department_id);
    const { data, error: e } = await q;
    if (e) { setError(errorMessage(e)); return; }
    setStaff(((data as StaffRow[]) || []).filter(s => s.id !== profile?.id));
  }, [isHodOnly, profile?.department_id, profile?.id]);
  useEffect(() => { if (tab === 'remote') loadStaff(); }, [tab, loadStaff]);

  async function toggleRemote(s: StaffRow) {
    let note: string | undefined;
    if (!s.remote_work_allowed) {
      const n = window.prompt(`Allow ${s.first_name} ${s.last_name} to sign in as Remote? Optional note (e.g. "Tuesdays and Thursdays"):`, '');
      if (n === null) return;
      note = n;
    } else if (!window.confirm(`Remove ${s.first_name} ${s.last_name}'s remote-work permission?`)) {
      return;
    }
    setBusy(s.id);
    setError('');
    try { await setRemoteWorkPermission(s.id, !s.remote_work_allowed, note); await loadStaff(); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setBusy(null); }
  }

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
              Field work to confirm, days where staff forgot to sign out and gave their finish time, and sign-ins made
              with no signal. Their hours count towards payroll only after you approve. You can correct the finish time first.
            </p>
          </div>
          <NotificationBell />
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
          <button className={`btn ${tab === 'review' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('review')}>
            To review ({rows.length})
          </button>
          <button className={`btn ${tab === 'remote' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('remote')}>
            Remote work
          </button>
        </div>

        {tab === 'remote' && (
          <div className="card">
            <div className="card-header">
              <h2 className="card-title">Remote-work permission{isHodOnly ? ' — your department' : ''}</h2>
              <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '0.25rem 0 0' }}>
                Staff with permission can choose “Remote” when signing in. Others can only sign in at the office or for field work.
              </p>
            </div>
            <div className="table-container">
              <table className="data-table">
                <thead><tr><th>Employee</th><th>Remote work</th><th>Note</th><th></th></tr></thead>
                <tbody>
                  {staff.length === 0 && <tr><td colSpan={4} style={{ textAlign: 'center', color: '#94a3b8' }}>No staff to show.</td></tr>}
                  {staff.map(s => (
                    <tr key={s.id}>
                      <td><strong>{s.first_name} {s.last_name}</strong><div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{s.employee_id}</div></td>
                      <td>{s.remote_work_allowed ? <span style={{ color: '#059669', fontWeight: 600 }}>✓ Allowed</span> : <span style={{ color: '#94a3b8' }}>Not allowed</span>}</td>
                      <td style={{ fontSize: '0.85rem' }}>{s.remote_work_note ?? ''}</td>
                      <td>
                        <button className="btn btn-sm btn-outline" disabled={busy === s.id} onClick={() => toggleRemote(s)}>
                          {s.remote_work_allowed ? 'Remove' : 'Allow'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {tab === 'review' && (
        <div className="card">
          <div className="card-header">
            <h2 className="card-title">Waiting for a decision ({rows.length})</h2>
            {isHr ? (
              <>
                <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '0.25rem 0 0.5rem' }}>
                  HR can decide any item. Items marked <strong>Needs HR</strong> have no HOD to decide them: the HOD is on leave,
                  there is no HOD, it is the HOD's own attendance, or the HOD hasn't decided within 2 working days.
                  The HOD is told when HR decides for them.
                </p>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button className={`btn btn-sm ${show === 'all' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setShow('all')}>All ({rows.length})</button>
                  <button className={`btn btn-sm ${show === 'hr' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setShow('hr')}>Needs HR ({needsHr.length})</button>
                </div>
              </>
            ) : (
              <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '0.25rem 0 0' }}>
                Items not decided within 2 working days, or while you are on leave, pass to HR.
              </p>
            )}
          </div>
          <div className="table-container">
            <table className="data-table">
              <thead>
                <tr><th>Employee</th><th>Day</th><th>Signed in</th><th>Finished</th><th>Hours</th><th>Why</th><th></th></tr>
              </thead>
              <tbody>
                {loading && <tr><td colSpan={7} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && visible.length === 0 && (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: '#94a3b8' }}>Nothing waiting. 🎉</td></tr>
                )}
                {visible.map(r => {
                  const route = routes[r.id];
                  const corrected = edit[r.id];
                  const finishIso = corrected ? `${r.date}T${corrected}:00+03:00` : r.check_out_time;
                  return (
                    <tr key={r.id}>
                      <td>
                        <strong>{r.employee_name}</strong><div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{r.employee_id}</div>
                        {route && (route.route === 'hr'
                          ? <div style={{ display: 'inline-block', marginTop: 4, fontSize: '0.7rem', fontWeight: 600, color: '#b45309', background: '#fef3c7', borderRadius: 4, padding: '1px 6px' }}>
                              Needs HR · {route.route_reason}
                            </div>
                          : isHr && <div style={{ fontSize: '0.7rem', color: '#94a3b8', marginTop: 2 }}>
                              HOD: {route.hod_names ?? '—'}
                            </div>)}
                      </td>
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
                      <td style={{ fontSize: '0.85rem', maxWidth: 340 }}>
                        <div>{r.declared_reason ?? '—'}</div>
                        <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.review_reason}</div>
                        <SessionLocations sessions={sessionsByRecord[r.id]} />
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
        )}
      </div>
    </div>
  );
}

export default AttendanceReview;
