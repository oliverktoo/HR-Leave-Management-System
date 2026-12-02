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
  const eventDays = form && form.start && form.end && form.end >= form.start
    ? Math.round((new Date(form.end + 'T12:00:00Z').getTime() - new Date(form.start + 'T12:00:00Z').getTime()) / 86400_000) + 1 : 0;

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main fx-page">
        <div className="fx-head" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap' }}>
          <div>
            <h1>Team events</h1>
            <p>
              Set up a match day, tournament, clinic or trip and pick who goes{isHr ? '' : ' from your department'}. Their away plans
              are approved at once and they're notified. Per diem is set by HR; with per diem or travel abroad, Finance confirms the money first.
            </p>
          </div>
          {!form && <button className="btn btn-primary" onClick={() => { setForm(blank()); setSearch(''); }}>＋ New team event</button>}
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        {form && (
          <form onSubmit={save} className="fx-layout" style={{ marginBottom: '1.5rem' }}>
            <div>
              <section className="fx-section">
                <h2 className="fx-section-title"><span className="fx-step">1</span>{form.id ? 'Change the event' : 'The event'}</h2>
                <div className="fx-grid">
                  <div className="fx-field fx-full">
                    <label htmlFor="te-title">Name</label>
                    <input id="te-title" className="form-control" required placeholder="e.g. FKF Cup semi-finals" value={form.title}
                      onChange={e => setForm({ ...form, title: e.target.value })} />
                  </div>
                  <div className="fx-field">
                    <label htmlFor="te-type">Kind</label>
                    <select id="te-type" className="form-control" value={form.type} onChange={e => setForm({ ...form, type: e.target.value as AwayType })}>
                      {AWAY_TYPES.filter(t => t.value !== 'emergency').map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </div>
                  <div className="fx-field">
                    <label htmlFor="te-where">Where</label>
                    <input id="te-where" className="form-control" required placeholder="e.g. Nyayo Stadium" value={form.location}
                      onChange={e => setForm({ ...form, location: e.target.value })} />
                  </div>
                  <div className="fx-field">
                    <label htmlFor="te-from">From</label>
                    <input id="te-from" type="date" className="form-control" required min={form.id ? undefined : today()} value={form.start}
                      onChange={e => setForm({ ...form, start: e.target.value, end: form.end < e.target.value ? e.target.value : form.end })} />
                  </div>
                  <div className="fx-field">
                    <label htmlFor="te-to">To</label>
                    <input id="te-to" type="date" className="form-control" required min={form.start} value={form.end}
                      onChange={e => setForm({ ...form, end: e.target.value })} />
                  </div>
                  <div className="fx-field fx-full">
                    <label className="fx-check" style={{ marginTop: 0 }}>
                      <input type="checkbox" checked={form.abroad} onChange={e => setForm({ ...form, abroad: e.target.checked })} /> This is outside Kenya
                    </label>
                  </div>
                  <div className="fx-field fx-full">
                    <label htmlFor="te-notes">Notes <span className="fx-optional">(optional)</span></label>
                    <textarea id="te-notes" className="form-control" rows={2} value={form.description}
                      onChange={e => setForm({ ...form, description: e.target.value })} />
                  </div>
                </div>
              </section>

              <section className="fx-section">
                <h2 className="fx-section-title"><span className="fx-step">2</span>Who goes <span className="fx-optional">({form.people.length} picked)</span></h2>
                <input className="form-control" style={{ maxWidth: 320, marginBottom: '0.75rem' }} placeholder="Search staff…" value={search}
                  onChange={e => setSearch(e.target.value)} />
                <div className="fx-people">
                  {shown.map(s => {
                    const on = form.people.includes(s.id);
                    return (
                      <label key={s.id} className={`fx-person${on ? ' on' : ''}`}>
                        <input type="checkbox" checked={on} onChange={() => toggle(s.id)} />
                        {s.first_name} {s.last_name}
                        <small>{s.employee_id}</small>
                      </label>
                    );
                  })}
                  {shown.length === 0 && <span style={{ color: 'var(--gray-400)', padding: '0.5rem' }}>No staff found.</span>}
                </div>
                <p className="fx-hint">Your own trip needs your own away plan, so you're not in this list.</p>
              </section>

              <section className="fx-section">
                <h2 className="fx-section-title"><span className="fx-step">3</span>Per diem</h2>
                {isHr ? (
                  <div className="fx-grid">
                    <div className="fx-field">
                      <label htmlFor="te-rate-list">From the rates list</label>
                      <select id="te-rate-list" className="form-control" value=""
                        onChange={e => { const r = rates.find(x => x.id === e.target.value); if (r) setForm({ ...form, rate: String(r.rate) }); }}>
                        <option value="">Choose an activity…</option>
                        {rates.map(r => <option key={r.id} value={r.id}>{r.activity}{r.abroad ? ' (abroad)' : ''} — {kes(r.rate)}</option>)}
                      </select>
                    </div>
                    <div className="fx-field">
                      <label htmlFor="te-rate">Rate per day</label>
                      <div className="fx-input-prefix">
                        <span>KES</span>
                        <input id="te-rate" type="number" className="form-control" min={0} step={1} placeholder="0 = none" value={form.rate}
                          onChange={e => setForm({ ...form, rate: e.target.value })} />
                      </div>
                    </div>
                  </div>
                ) : (
                  <p style={{ margin: 0, color: 'var(--gray-700)' }}>
                    {Number(form.rate) > 0 ? `${kes(Number(form.rate))} per day` : 'None'} <span className="fx-optional">— set by HR</span>
                  </p>
                )}
              </section>
            </div>

            <aside className="fx-aside">
              <div className="fx-summary">
                <h3>Summary</h3>
                <div className="fx-summary-row"><span>Event</span><span>{form.title.trim() || '—'}</span></div>
                <div className="fx-summary-row"><span>Dates</span><span>{form.start && form.end ? dateRange(form.start, form.end) : '—'}</span></div>
                <div className="fx-summary-row"><span>Days</span><span>{eventDays || '—'}</span></div>
                <div className="fx-summary-row"><span>Where</span><span>{form.location.trim() || '—'}{form.abroad ? ' 🌍' : ''}</span></div>
                <div className="fx-summary-row"><span>People</span><span>{form.people.length}</span></div>
                {Number(form.rate) > 0 && (
                  <div className="fx-summary-row"><span>Per diem total</span><span>{kes(form.people.length * Number(form.rate) * eventDays)}</span></div>
                )}
                <p className="fx-hint">
                  Everyone picked is approved at once and notified.
                  {(Number(form.rate) > 0 || form.abroad) && ' With per diem or travel abroad, Finance confirms first.'}
                </p>
                <button type="submit" className="btn btn-primary" disabled={busy} style={{ width: '100%', marginTop: '0.75rem', padding: '0.7rem' }}>
                  {busy ? 'Saving…' : form.id ? 'Save changes' : 'Create event'}
                </button>
                <button type="button" className="btn btn-outline" style={{ width: '100%', marginTop: '0.5rem' }} onClick={() => setForm(null)}>Close</button>
              </div>
            </aside>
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
