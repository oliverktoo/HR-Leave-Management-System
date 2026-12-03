// HR: per diem on away plans, and FKF's per diem rates (migration 091).
// Staff don't ask for per diem: HR picks the activity (which fills the rate)
// and the days. Finance confirms it before payroll pays it.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { openAwayPlanForm } from '../../services/awayPlanDocs';
import { errorMessage } from '../../utils/errorMessage';
import {
  getPlansForPerDiem, setPerDiem, getPerDiemRates, savePerDiemRate,
  awayTypeLabel, dateRange, kes, STATUS_INFO, PER_DIEM_STATUS,
  type PlanForPerDiem, type PerDiemRate,
} from '../../services/awayPlanService';

interface Edit { rateId: string; days: string; rate: string }
const CUSTOM = 'custom';

export function PerDiem() {
  const [params] = useSearchParams();
  const focus = params.get('plan');
  const [tab, setTab] = useState<'plans' | 'rates'>('plans');
  const [plans, setPlans] = useState<PlanForPerDiem[]>([]);
  const [rates, setRates] = useState<PerDiemRate[]>([]);
  const [edit, setEdit] = useState<Record<string, Edit>>({});
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [p, r] = await Promise.all([getPlansForPerDiem(), getPerDiemRates()]);
      setPlans(p);
      setRates(r);
      setError('');
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const activeRates = rates.filter(r => r.is_active);
  const editOf = (p: PlanForPerDiem): Edit => edit[p.id] ?? {
    rateId: p.per_diem_rate_id ?? (Number(p.per_diem_rate) > 0 ? CUSTOM : ''),
    days: String(Number(p.per_diem_days) > 0 ? p.per_diem_days : p.total_days),
    rate: Number(p.per_diem_rate) > 0 ? String(p.per_diem_rate) : '',
  };
  function change(p: PlanForPerDiem, patch: Partial<Edit>) {
    const cur = editOf(p);
    const next = { ...cur, ...patch };
    if (patch.rateId !== undefined && patch.rateId !== CUSTOM) {
      const rr = rates.find(r => r.id === patch.rateId);
      next.rate = rr ? String(rr.rate) : '';
    }
    setEdit(prev => ({ ...prev, [p.id]: next }));
  }

  async function save(p: PlanForPerDiem, remove = false) {
    const e = editOf(p);
    setBusy(p.id);
    setError('');
    setMsg('');
    try {
      if (remove) await setPerDiem(p.id, null, 0, 0);
      else {
        if (!e.rateId) throw new Error('Choose the activity (or Custom rate)');
        await setPerDiem(p.id, e.rateId === CUSTOM ? null : e.rateId, Number(e.days) || 0, Number(e.rate) || 0);
      }
      setEdit(prev => { const n = { ...prev }; delete n[p.id]; return n; });
      setMsg(remove ? `Per diem removed for ${p.employee_name}.` : `Per diem set for ${p.employee_name}. Finance has been asked to confirm it.`);
      await load();
    } catch (err: unknown) { setError(errorMessage(err)); }
    finally { setBusy(null); }
  }

  const shown = useMemo(() => plans
    .filter(p => filter === 'all' || p.per_diem_status === 'none' || p.per_diem_status === 'rejected' || p.id === focus)
    .filter(p => !search || `${p.employee_name} ${p.destination} ${p.reason}`.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => (a.id === focus ? -1 : b.id === focus ? 1 : 0)),
  [plans, filter, search, focus]);

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main fx-page" style={{ maxWidth: 'none' }}>
        <div className="fx-head">
          <h1>Per diem</h1>
          <p>
            Staff don't ask for per diem. HR sets it on an away plan by choosing the activity from FKF's rates list (or a custom rate)
            and the days. Finance confirms it, then payroll pays it with the next run (unless Finance marks it paid separately).
          </p>
        </div>
        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}
        {msg && <div style={{ background: '#ecfdf5', color: '#065f46', borderRadius: 8, padding: '0.6rem 1rem', marginBottom: '1rem' }}>{msg}</div>}

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1rem' }}>
          <button className={`btn ${tab === 'plans' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('plans')}>Away plans</button>
          <button className={`btn ${tab === 'rates' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('rates')}>Rates list ({activeRates.length})</button>
        </div>

        {tab === 'plans' && (
          <div className="card">
            <div className="card-header" style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <button className={`btn btn-sm ${filter === 'open' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setFilter('open')}>No per diem yet</button>
              <button className={`btn btn-sm ${filter === 'all' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setFilter('all')}>All open plans</button>
              <input className="form-control" style={{ maxWidth: 240, marginLeft: 'auto' }} placeholder="Search…" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            {activeRates.length === 0 && !loading && (
              <p style={{ color: '#b45309', fontSize: '0.85rem', padding: '0 1rem' }}>The rates list is empty. Add FKF's rates on the Rates list tab first (or use a custom rate).</p>
            )}
            <div className="table-container">
              <table className="data-table">
                <thead><tr><th>Employee</th><th>When</th><th>What / where</th><th>Plan</th><th>Activity</th><th>Days</th><th>Rate (KES)</th><th>Per diem</th><th></th></tr></thead>
                <tbody>
                  {loading && <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                  {!loading && shown.length === 0 && <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>Nothing here.</td></tr>}
                  {shown.map(p => {
                    const e = editOf(p);
                    const amount = (Number(e.days) || 0) * (Number(e.rate) || 0);
                    const st = STATUS_INFO[p.status];
                    const pd = PER_DIEM_STATUS[p.per_diem_status];
                    return (
                      <tr key={p.id} style={p.id === focus ? { background: '#eff6ff' } : undefined}>
                        <td><strong>{p.employee_name}</strong><div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{p.employee_no}{p.department ? ` · ${p.department}` : ''}</div></td>
                        <td style={{ whiteSpace: 'nowrap' }}>{dateRange(p.start_date, p.end_date)}<div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{p.total_days} day(s)</div></td>
                        <td style={{ maxWidth: 240 }}>
                          <strong>{awayTypeLabel(p.absence_type)}</strong>{p.abroad && ' 🌍'} — {p.destination}
                          <div style={{ fontSize: '0.75rem', color: '#64748b' }}>{p.reason}</div>
                        </td>
                        <td><span style={{ background: st.bg, color: st.color, borderRadius: 4, padding: '1px 6px', fontSize: '0.72rem', fontWeight: 600, whiteSpace: 'nowrap' }}>{st.label}</span></td>
                        <td>
                          <select className="form-control" style={{ minWidth: 170 }} value={e.rateId} onChange={ev => change(p, { rateId: ev.target.value })}>
                            <option value="">— Choose —</option>
                            {activeRates.filter(r => r.abroad === p.abroad).map(r => <option key={r.id} value={r.id}>{r.activity} ({kes(r.rate)})</option>)}
                            {activeRates.filter(r => r.abroad !== p.abroad).length > 0 && (
                              <optgroup label={p.abroad ? 'Kenya rates' : 'Abroad rates'}>
                                {activeRates.filter(r => r.abroad !== p.abroad).map(r => <option key={r.id} value={r.id}>{r.activity} ({kes(r.rate)})</option>)}
                              </optgroup>
                            )}
                            <option value={CUSTOM}>Custom rate…</option>
                          </select>
                        </td>
                        <td><input type="number" className="form-control" style={{ width: 70 }} min={0.5} step={0.5} max={p.total_days} value={e.days} onChange={ev => change(p, { days: ev.target.value })} /></td>
                        <td><input type="number" className="form-control" style={{ width: 100 }} min={0} step={1} value={e.rate} onChange={ev => change(p, { rate: ev.target.value })} /></td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <strong>{amount > 0 ? kes(amount) : '—'}</strong>
                          {p.per_diem_status !== 'none' && (
                            <div style={{ fontSize: '0.72rem', color: pd.color }}>{p.per_diem_activity ? `${p.per_diem_activity}: ` : ''}{kes(p.per_diem_days * p.per_diem_rate)} {pd.label}</div>
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '0.35rem' }}>
                            <button className="btn btn-sm btn-primary" disabled={busy === p.id || amount <= 0} onClick={() => save(p)}>Save</button>
                            <button className="btn btn-sm btn-outline" title="Print the authorisation form" onClick={() => openAwayPlanForm(p.id)}>🖨</button>
                            {p.per_diem_status !== 'none' && (
                              <button className="btn btn-sm btn-outline" disabled={busy === p.id} onClick={() => save(p, true)}>Remove</button>
                            )}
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

        {tab === 'rates' && <RatesList rates={rates} onSaved={load} onError={setError} />}
      </div>
    </div>
  );
}

function RatesList({ rates, onSaved, onError }: { rates: PerDiemRate[]; onSaved: () => void; onError: (m: string) => void }) {
  const [form, setForm] = useState<{ id?: string; activity: string; abroad: boolean; rate: string; notes: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(ev: React.FormEvent) {
    ev.preventDefault();
    if (!form) return;
    setBusy(true);
    try {
      await savePerDiemRate({ id: form.id, activity: form.activity.trim(), abroad: form.abroad, rate: Number(form.rate) || 0, notes: form.notes });
      setForm(null);
      onSaved();
    } catch (e: unknown) { onError(errorMessage(e)); }
    finally { setBusy(false); }
  }
  async function toggle(r: PerDiemRate) {
    try { await savePerDiemRate({ ...r, is_active: !r.is_active }); onSaved(); }
    catch (e: unknown) { onError(errorMessage(e)); }
  }

  return (
    <div className="card">
      <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 className="card-title" style={{ margin: 0 }}>FKF per diem rates</h2>
        {!form && <button className="btn btn-sm btn-primary" onClick={() => setForm({ activity: '', abroad: false, rate: '', notes: '' })}>＋ Add rate</button>}
      </div>
      {form && (
        <form onSubmit={save} className="fx-section" style={{ margin: '0 1rem 1rem', background: 'var(--gray-50)' }}>
          <h3 className="fx-section-title" style={{ fontSize: '0.95rem' }}>{form.id ? 'Edit rate' : 'New rate'}</h3>
          <div className="fx-grid">
            <div className="fx-field">
              <label htmlFor="pd-activity">Activity</label>
              <input id="pd-activity" className="form-control" required placeholder="e.g. Match commissioner" value={form.activity}
                onChange={e => setForm({ ...form, activity: e.target.value })} />
            </div>
            <div className="fx-field">
              <label htmlFor="pd-rate">Rate per day</label>
              <div className="fx-input-prefix">
                <span>KES</span>
                <input id="pd-rate" type="number" className="form-control" required min={0} step={1} value={form.rate}
                  onChange={e => setForm({ ...form, rate: e.target.value })} />
              </div>
            </div>
            <div className="fx-field fx-full">
              <label htmlFor="pd-notes">Notes <span className="fx-optional">(optional)</span></label>
              <input id="pd-notes" className="form-control" placeholder="e.g. Board resolution of March 2026" value={form.notes}
                onChange={e => setForm({ ...form, notes: e.target.value })} />
              <label className="fx-check">
                <input type="checkbox" checked={form.abroad} onChange={e => setForm({ ...form, abroad: e.target.checked })} /> This is the rate for travel abroad
              </label>
            </div>
          </div>
          <div className="fx-actions">
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save rate'}</button>
            <button type="button" className="btn btn-outline" onClick={() => setForm(null)}>Close</button>
          </div>
        </form>
      )}
      <div className="table-container">
        <table className="data-table">
          <thead><tr><th>Activity</th><th>Where</th><th>Rate per day</th><th>Notes</th><th>In use</th><th></th></tr></thead>
          <tbody>
            {rates.length === 0 && <tr><td colSpan={6} style={{ textAlign: 'center', color: '#94a3b8' }}>No rates yet.</td></tr>}
            {rates.map(r => (
              <tr key={r.id} style={r.is_active ? undefined : { opacity: 0.5 }}>
                <td><strong>{r.activity}</strong></td>
                <td>{r.abroad ? '🌍 Abroad' : 'Kenya'}</td>
                <td style={{ fontVariantNumeric: 'tabular-nums' }}>{kes(r.rate)}</td>
                <td style={{ fontSize: '0.85rem' }}>{r.notes}</td>
                <td>{r.is_active ? 'Yes' : 'No'}</td>
                <td>
                  <div style={{ display: 'flex', gap: '0.35rem' }}>
                    <button className="btn btn-sm btn-outline" onClick={() => setForm({ id: r.id, activity: r.activity, abroad: r.abroad, rate: String(r.rate), notes: r.notes ?? '' })}>Edit</button>
                    <button className="btn btn-sm btn-outline" onClick={() => toggle(r)}>{r.is_active ? 'Stop using' : 'Use again'}</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: '0.78rem', color: '#64748b', padding: '0 1rem 1rem', margin: 0 }}>
        Changing a rate affects plans set from now on; per diem already set keeps its rate.
      </p>
    </div>
  );
}

export default PerDiem;
