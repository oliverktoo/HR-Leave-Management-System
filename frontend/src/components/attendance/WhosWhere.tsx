// Who's where (migration 092): one line per staff member — in the office, at
// a field venue, remote, away on an approved plan, on leave, or not in.
// Today refreshes every minute; other dates show plans and leave.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { supabase } from '../../lib/supabaseClient';
import { errorMessage } from '../../utils/errorMessage';
import { getSessionsForDate, type SessionLocation } from '../../services/attendanceService';
import { MapLink, SessionLocations } from './MapLink';

interface Row {
  user_id: string; employee_name: string; employee_no: string | null; department_id: string | null; department: string | null;
  state: State; detail: string | null; since: string | null; until: string | null;
  hours_today: number; needs_review: boolean; plan_note: string | null;
}
type State = 'office' | 'field' | 'remote' | 'away' | 'leave' | 'signed_out' | 'not_in' | 'not_tracked' | 'day_off';

const STATES: { key: State; label: string; icon: string; color: string; bg: string }[] = [
  { key: 'office',      label: 'In the office', icon: '🏢', color: '#065f46', bg: '#d1fae5' },
  { key: 'field',       label: 'Field',         icon: '⚽', color: '#1e40af', bg: '#dbeafe' },
  { key: 'remote',      label: 'Remote',        icon: '💻', color: '#5b21b6', bg: '#ede9fe' },
  { key: 'away',        label: 'Away plan',     icon: '✈️', color: '#0e7490', bg: '#cffafe' },
  { key: 'leave',       label: 'On leave',      icon: '🌴', color: '#9a3412', bg: '#ffedd5' },
  { key: 'signed_out',  label: 'Signed out',    icon: '👋', color: '#475569', bg: '#f1f5f9' },
  { key: 'not_in',      label: 'Not in',        icon: '❔', color: '#991b1b', bg: '#fee2e2' },
  { key: 'not_tracked', label: "Doesn't clock in", icon: '·', color: '#64748b', bg: '#f8fafc' },
  { key: 'day_off',     label: 'Day off',       icon: '🗓️', color: '#64748b', bg: '#f8fafc' },
];
const INFO = Object.fromEntries(STATES.map(s => [s.key, s])) as Record<State, typeof STATES[number]>;

const nairobiDate = (plus = 0) => new Date(Date.now() + 3 * 3600_000 + plus * 86400_000).toISOString().slice(0, 10);
const time = (iso: string | null) => iso
  ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : '';
const longDate = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-KE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

export function WhosWhere() {
  const today = nairobiDate();
  const [date, setDate] = useState(today);
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<State | 'all'>('all');
  const [dept, setDept] = useState('all');
  const [search, setSearch] = useState('');
  const [updated, setUpdated] = useState<Date | null>(null);
  const [sessions, setSessions] = useState<Record<string, SessionLocation[]>>({});
  const [openMaps, setOpenMaps] = useState<string | null>(null);   // person whose sessions are expanded
  const isToday = date === today;

  const load = useCallback(async () => {
    try {
      const [{ data, error: e }, sess] = await Promise.all([
        supabase.rpc('whos_where', { p_date: date }),
        getSessionsForDate(date),
      ]);
      if (e) throw e;
      setRows((data as Row[]) || []);
      setSessions(sess);
      setUpdated(new Date());
      setError('');
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [date]);

  useEffect(() => {
    setLoading(true);
    load();
    if (!isToday) return;
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load, isToday]);

  const departments = useMemo(() => Array.from(new Set(rows.map(r => r.department ?? 'No department'))).sort(), [rows]);
  const inDept = rows.filter(r => dept === 'all' || (r.department ?? 'No department') === dept);
  const counts = useMemo(() => {
    const c: Partial<Record<State, number>> = {};
    for (const r of inDept) c[r.state] = (c[r.state] ?? 0) + 1;
    return c;
  }, [inDept]);
  const shown = inDept
    .filter(r => filter === 'all' || r.state === filter)
    .filter(r => !search || `${r.employee_name} ${r.employee_no ?? ''} ${r.detail ?? ''}`.toLowerCase().includes(search.toLowerCase()));
  const groups = useMemo(() => {
    const g = new Map<string, Row[]>();
    for (const r of shown) {
      const k = r.department ?? 'No department';
      if (!g.has(k)) g.set(k, []);
      g.get(k)!.push(r);
    }
    return Array.from(g.entries());
  }, [shown]);
  const working = (counts.office ?? 0) + (counts.field ?? 0) + (counts.remote ?? 0);

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main fx-page" style={{ maxWidth: 'none' }}>
        <div className="fx-head" style={{ display: 'flex', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div>
            <h1>Who's where</h1>
            <p>{longDate(date)}{isToday && updated && <> · updated {time(updated.toISOString())}, refreshes every minute</>}</p>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button className={`btn btn-sm ${isToday ? 'btn-primary' : 'btn-outline'}`} onClick={() => setDate(today)}>Today</button>
            <button className={`btn btn-sm ${date === nairobiDate(1) ? 'btn-primary' : 'btn-outline'}`} onClick={() => setDate(nairobiDate(1))}>Tomorrow</button>
            <input type="date" className="form-control" style={{ width: 160 }} value={date} onChange={e => e.target.value && setDate(e.target.value)} />
          </div>
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        {/* Summary */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: '0.6rem', marginBottom: '1rem' }}>
          <button onClick={() => setFilter('all')} className={`fx-choice${filter === 'all' ? ' active' : ''}`}>
            <div className="fx-choice-title" style={{ fontSize: '1.4rem' }}>{inDept.length}</div>
            <div className="fx-choice-hint">Everyone{isToday ? ` · ${working} working now` : ''}</div>
          </button>
          {STATES.filter(s => (counts[s.key] ?? 0) > 0 || ['office', 'field', 'away', 'not_in'].includes(s.key)).map(s => (
            <button key={s.key} onClick={() => setFilter(filter === s.key ? 'all' : s.key)}
              className={`fx-choice${filter === s.key ? ' active' : ''}`}>
              <div className="fx-choice-title" style={{ fontSize: '1.4rem', color: s.color }}>{counts[s.key] ?? 0}</div>
              <div className="fx-choice-hint">{s.icon} {s.label}</div>
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
          <input className="form-control" style={{ maxWidth: 280 }} placeholder="Search name, place…" value={search} onChange={e => setSearch(e.target.value)} />
          {departments.length > 1 && (
            <select className="form-control" style={{ maxWidth: 240 }} value={dept} onChange={e => setDept(e.target.value)}>
              <option value="all">All departments</option>
              {departments.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
        </div>

        {loading && <p style={{ color: 'var(--gray-400)' }}>Loading…</p>}
        {!loading && groups.length === 0 && <div className="fx-section" style={{ textAlign: 'center', color: 'var(--gray-400)' }}>Nobody to show.</div>}

        {groups.map(([name, people]) => (
          <section key={name} className="fx-section" style={{ padding: 0, overflow: 'hidden' }}>
            <h2 className="fx-section-title" style={{ margin: 0, padding: '0.85rem 1.25rem', borderBottom: '1px solid var(--gray-100)' }}>
              {name} <span className="fx-optional">({people.length})</span>
            </h2>
            {people.map(r => {
              const s = INFO[r.state];
              return (
                <div key={r.user_id} style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', padding: '0.7rem 1.25rem', borderBottom: '1px solid var(--gray-100)', flexWrap: 'wrap' }}>
                  <span style={{ background: s.bg, color: s.color, borderRadius: 999, padding: '3px 10px', fontSize: '0.75rem', fontWeight: 700, minWidth: 120, textAlign: 'center' }}>
                    {s.icon} {s.label}
                  </span>
                  <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{r.employee_name} <span style={{ color: 'var(--gray-400)', fontWeight: 400, fontSize: '0.75rem' }}>{r.employee_no}</span></div>
                    {r.detail && (
                      <div style={{ fontSize: '0.83rem', color: 'var(--gray-600)', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
                        <span>{r.detail}</span>
                        {(() => {
                          const mine = sessions[r.user_id];
                          const last = mine?.[mine.length - 1];
                          if (!last) return null;
                          const open = !last.ended_at;
                          return (
                            <>
                              <MapLink lat={open ? last.start_lat : (last.end_lat ?? last.start_lat)}
                                lng={open ? last.start_lng : (last.end_lng ?? last.start_lng)}
                                accuracy={open ? last.start_accuracy : (last.end_accuracy ?? last.start_accuracy)}
                                title={open ? 'Where they signed in' : 'Where they signed out'} />
                              {open && last.mode === 'office' && last.away_since && (
                                <span style={{ color: '#b45309', fontWeight: 600, fontSize: '0.75rem' }}>
                                  ⚠ seen away since {new Date(last.away_since).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' })}
                                </span>
                              )}
                              <button type="button" onClick={() => setOpenMaps(openMaps === r.user_id ? null : r.user_id)}
                                style={{ background: 'none', border: 'none', padding: 0, color: 'var(--gray-500)', fontSize: '0.72rem', cursor: 'pointer', textDecoration: 'underline' }}>
                                {openMaps === r.user_id ? 'hide sessions' : `${mine.length} session${mine.length === 1 ? '' : 's'}`}
                              </button>
                            </>
                          );
                        })()}
                      </div>
                    )}
                    {openMaps === r.user_id && <SessionLocations sessions={sessions[r.user_id]} />}
                    {r.plan_note && <div style={{ fontSize: '0.75rem', color: '#b45309' }}>{r.plan_note}</div>}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: 'var(--gray-500)', textAlign: 'right', minWidth: 120 }}>
                    {r.since && <div>{['office', 'field', 'remote'].includes(r.state) ? 'Since' : 'In'} {time(r.since)}{r.until ? ` – ${time(r.until)}` : ''}</div>}
                    {Number(r.hours_today) > 0 && <div>{Number(r.hours_today).toFixed(2)} h</div>}
                    {r.needs_review && <Link to="/attendance/review" style={{ fontSize: '0.72rem', color: '#b45309' }}>To confirm</Link>}
                  </div>
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}

export default WhosWhere;
