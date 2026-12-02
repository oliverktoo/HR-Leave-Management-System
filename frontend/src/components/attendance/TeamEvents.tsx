// Team events (migration 090): a HOD (or HR) sets up a match day, tournament,
// clinic or trip and picks who goes. Everyone picked gets an approved away
// plan at once; with per diem or abroad, Finance confirms the money first.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminSidebar } from '../admin/AdminSidebar';
import { supabase } from '../../lib/supabaseClient';
import { useAuth } from '../../hooks/useAuth';
import { errorMessage } from '../../utils/errorMessage';
import {
  getTeamEvents, saveTeamEvent, cancelTeamEvent, getPerDiemRates, AWAY_TYPES, awayTypeLabel, dateRange, kes,
  STATUS_INFO, type AwayType, type TeamEvent, type PerDiemRate,
} from '../../services/awayPlanService';

interface Person { id: string; first_name: string; last_name: string; employee_id: string | null; department_id: string | null }
interface Form { id: string | null; title: string; type: AwayType; start: string; end: string; location: string; description: string; abroad: boolean; rate: string; people: string[] }

const today = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const blank = (): Form => ({ id: null, title: '', type: 'official_assignment', start: today(), end: today(), location: '', description: '', abroad: false, rate: '', people: [] });

export function TeamEvents() {
  const { profile } = useAuth();
  const isHr = ['hr_admin', 'super_admin'].includes(profile?.role ?? '') || profile?.secondary_role === 'hr_admin';
  const [events, setEvents] = useState<TeamEvent[]>([]);
  const [staff, setStaff] = useState<Person[]>([]);
  const [rates, setRates] = useState<PerDiemRate[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      let q = supabase.from('users_profile').select('id, first_name, last_name, employee_id, department_id').eq('is_active', true).order('first_name');
      if (!isHr && profile?.department_id) q = q.eq('department_id', profile.department_id);
      const [ev, st, rr] = await Promise.all([getTeamEvents(), q, isHr ? getPerDiemRates(true) : Promise.resolve([])]);
      if (st.error) throw st.error;
      setEvents(ev);
      setRates(rr);
      setStaff((st.data as Person[]) || []);
      setError('');
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [isHr, profile?.department_id]);
  useEffect(() => { load(); }, [load]);

  const names = useMemo(() => new Map(staff.map(s => [s.id, `${s.first_name} ${s.last_name}`])), [staff]);
  const canEdit = (e: TeamEvent) => isHr || e.created_by === profile?.id;

  function edit(e: TeamEvent) {
    setForm({ id: e.id, title: e.title, type: e.assignment_type, start: e.start_date, end: e.end_date, location: e.location ?? '',
      description: e.description ?? '', abroad: e.abroad, rate: e.per_diem_rate ? String(e.per_diem_rate) : '', people: e.people.map(p => p.user_id) });
    setSearch('');
  }

  async function save(ev: React.FormEvent) {
    ev.preventDefault();
    if (!form) return;
    setBusy(true);
    setError('');
    try {
      await saveTeamEvent(form.id, { title: form.title, type: form.type, start: form.start, end: form.end, location: form.location,
        description: form.description, abroad: form.abroad, perDiemRate: Number(form.rate) || 0, people: form.people });
      setForm(null);
      await load();
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  async function cancel(e: TeamEvent) {
    if (!window.confirm(`Cancel "${e.title}"? Everyone on it will be told and their away plans cancelled.`)) return;
    try { await cancelTeamEvent(e.id); await load(); }
    catch (err: unknown) { setError(errorMessage(err)); }
  }

  const toggle = (id: string) => form && setForm({ ...form, people: form.people.includes(id) ? form.people.filter(x => x !== id) : [...form.people, id] });
  const shown = staff.filter(s => s.id !== profile?.id)   // your own trip needs your own away plan
    .filter(s => !search || `${s.first_name} ${s.last_name} ${s.employee_id ?? ''}`.toLowerCase().includes(search.toLowerCase()));
  const label: React.CSSProperties = { display: 'block', fontWeight: 600, fontSize: '0.85rem', marginBottom: 4 };

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', marginBottom: '1.25rem', flexWrap: 'wrap' }}>
          <div>
            <h1 style={{ margin: '0 0 0.35rem' }}>Team events</h1>
            <p style={{ color: '#64748b', margin: 0, maxWidth: 680 }}>
              Set up a match day, tournament, clinic or trip and pick who goes{isHr ? '' : ' from your department'}. Their away plans
              are approved at once and they're notified. Per diem is set by HR; with per diem or travel abroad, Finance confirms the money first.
            </p>
          </div>
          {!form && <button className="btn btn-primary" onClick={() => { setForm(blank()); setSearch(''); }}>＋ New team event</button>}
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        {form && (
          <form onSubmit={save} className="card" style={{ padding: '1.25rem', marginBottom: '1.25rem' }}>
            <h2 className="card-title" style={{ marginTop: 0 }}>{form.id ? 'Change event' : 'New team event'}</h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.9rem' }}>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={label}>Name</label>
                <input className="form-control" required placeholder="e.g. FKF Cup semi-finals" value={form.title} onChange={e => setForm({ ...form, title: e.target.value })} />
              </div>
              <div>
                <label style={label}>Kind</label>
                <select className="form-control" value={form.type} onChange={e => setForm({ ...form, type: e.target.value as AwayType })}>
                  {AWAY_TYPES.filter(t => t.value !== 'emergency').map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </div>
              <div>
                <label style={label}>From</label>
                <input type="date" className="form-control" required min={form.id ? undefined : today()} value={form.start}
                  onChange={e => setForm({ ...form, start: e.target.value, end: form.end < e.target.value ? e.target.value : form.end })} />
              </div>
              <div>
                <label style={label}>To</label>
                <input type="date" className="form-control" required min={form.start} value={form.end} onChange={e => setForm({ ...form, end: e.target.value })} />
              </div>
              <div>
                <label style={label}>Where</label>
                <input className="form-control" required placeholder="e.g. Nyayo Stadium" value={form.location} onChange={e => setForm({ ...form, location: e.target.value })} />
                <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: '0.8rem', marginTop: 4 }}>
                  <input type="checkbox" checked={form.abroad} onChange={e => setForm({ ...form, abroad: e.target.checked })} /> Outside Kenya
                </label>
              </div>
              <div>
                <label style={label}>Per diem per day (KES)</label>
                {isHr ? (
                  <>
                    <select className="form-control" style={{ marginBottom: 4 }} value=""
                      onChange={e => { const r = rates.find(x => x.id === e.target.value); if (r) setForm({ ...form, rate: String(r.rate) }); }}>
                      <option value="">Fill from rates list…</option>
                      {rates.map(r => <option key={r.id} value={r.id}>{r.activity}{r.abroad ? ' (abroad)' : ''} — {kes(r.rate)}</option>)}
                    </select>
                    <input type="number" className="form-control" min={0} step={1} placeholder="0 = none" value={form.rate} onChange={e => setForm({ ...form, rate: e.target.value })} />
                  </>
                ) : (
                  <div style={{ fontSize: '0.85rem', color: '#475569', paddingTop: 6 }}>
                    {Number(form.rate) > 0 ? `${kes(Number(form.rate))}/day` : 'None'} <span style={{ color: '#94a3b8' }}>— set by HR</span>
                  </div>
                )}
              </div>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={label}>Notes <span style={{ fontWeight: 400, color: '#94a3b8' }}>(optional)</span></label>
                <input className="form-control" value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} />
              </div>
            </div>

            <div style={{ marginTop: '1rem' }}>
              <label style={label}>Who goes ({form.people.length})</label>
              <input className="form-control" style={{ maxWidth: 300, marginBottom: 8 }} placeholder="Search staff…" value={search} onChange={e => setSearch(e.target.value)} />
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 4, maxHeight: 260, overflowY: 'auto', border: '1px solid #e2e8f0', borderRadius: 8, padding: 8 }}>
                {shown.map(s => (
                  <label key={s.id} style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: '0.85rem', padding: '2px 4px' }}>
                    <input type="checkbox" checked={form.people.includes(s.id)} onChange={() => toggle(s.id)} />
                    {s.first_name} {s.last_name} <span style={{ color: '#94a3b8', fontSize: '0.72rem' }}>{s.employee_id}</span>
                  </label>
                ))}
                {shown.length === 0 && <span style={{ color: '#94a3b8' }}>No staff found.</span>}
              </div>
            </div>

            {Number(form.rate) > 0 && form.people.length > 0 && (
              <p style={{ fontSize: '0.85rem', color: '#475569', margin: '0.75rem 0 0' }}>
                Per diem: {form.people.length} × {kes(Number(form.rate))} × {Math.round((new Date(form.end).getTime() - new Date(form.start).getTime()) / 86400_000) + 1} day(s) — Finance confirms before it's paid.
              </p>
            )}

            <div style={{ display: 'flex', gap: '0.5rem', marginTop: '1rem' }}>
              <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : form.id ? 'Save changes' : 'Create event'}</button>
              <button type="button" className="btn btn-outline" onClick={() => setForm(null)}>Close</button>
            </div>
          </form>
        )}

        <div className="card">
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>Event</th><th>When</th><th>Where</th><th>Per diem</th><th>People</th><th></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && events.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>No team events.</td></tr>}
                {events.map(e => (
                  <tr key={e.id}>
                    <td><strong>{e.title}</strong><div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{awayTypeLabel(e.assignment_type)}</div></td>
                    <td style={{ whiteSpace: 'nowrap' }}>{dateRange(e.start_date, e.end_date)}</td>
                    <td>{e.location}{e.abroad && ' 🌍'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{Number(e.per_diem_rate) > 0 ? `${kes(e.per_diem_rate)}/day` : '—'}</td>
                    <td style={{ fontSize: '0.8rem', maxWidth: 320 }}>
                      {e.people.length === 0 ? <span style={{ color: '#94a3b8' }}>Nobody yet</span> : e.people.map(p => (
                        <span key={p.user_id} style={{ display: 'inline-block', marginRight: 6 }}>
                          {names.get(p.user_id) ?? 'Staff'}
                          {p.status !== 'hr_approved' && <span style={{ color: STATUS_INFO[p.status]?.color, fontSize: '0.7rem' }}> ({STATUS_INFO[p.status]?.label})</span>}
                        </span>
                      ))}
                    </td>
                    <td>{canEdit(e) && (
                      <div style={{ display: 'flex', gap: '0.35rem' }}>
                        <button className="btn btn-sm btn-outline" onClick={() => edit(e)}>Change</button>
                        <button className="btn btn-sm btn-outline" style={{ color: '#dc2626', borderColor: '#fecaca' }} onClick={() => cancel(e)}>Cancel</button>
                      </div>
                    )}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

export default TeamEvents;
