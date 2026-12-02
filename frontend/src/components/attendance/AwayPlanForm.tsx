// New away plan (migration 090): where you'll be instead of the office.
// The server decides who approves; this page shows the same rule as you type.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { errorMessage } from '../../utils/errorMessage';
import {
  AWAY_TYPES, TIER_STEPS, previewTier, submitAwayPlan, kes, dateRange,
  type AwayType, type AwayPlan,
} from '../../services/awayPlanService';

const nairobiToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(new Date(d + 'T12:00:00Z').getTime() + n * 86400_000).toISOString().slice(0, 10);

export function AwayPlanForm() {
  const today = nairobiToday();
  const [type, setType] = useState<AwayType>('official_assignment');
  const [start, setStart] = useState(today);
  const [end, setEnd] = useState(today);
  const [destination, setDestination] = useState('');
  const [abroad, setAbroad] = useState(false);
  const [reason, setReason] = useState('');
  const [handover, setHandover] = useState('');
  const [contact, setContact] = useState('');
  const [wantsPerDiem, setWantsPerDiem] = useState(false);
  const [pdDays, setPdDays] = useState('');
  const [pdRate, setPdRate] = useState('');
  const [cost, setCost] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<AwayPlan | null>(null);

  const minStart = type === 'emergency' ? addDays(today, -3) : today;
  const days = start && end && end >= start
    ? Math.round((new Date(end + 'T12:00:00Z').getTime() - new Date(start + 'T12:00:00Z').getTime()) / 86400_000) + 1 : 0;
  const perDiem = wantsPerDiem ? (Number(pdDays) || 0) * (Number(pdRate) || 0) : 0;
  const tier = useMemo(() => previewTier({ type, start, end, abroad, perDiem, cost: Number(cost) || 0 }),
    [type, start, end, abroad, perDiem, cost]);

  function pickType(t: AwayType) {
    setType(t);
    const min = t === 'emergency' ? addDays(today, -3) : today;
    if (start < min) { setStart(min); if (end < min) setEnd(min); }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const plan = await submitAwayPlan({
        type, start, end, destination: destination.trim(), reason: reason.trim(), abroad,
        handover, emergencyContact: contact,
        perDiemDays: wantsPerDiem ? Number(pdDays) || 0 : 0,
        perDiemRate: wantsPerDiem ? Number(pdRate) || 0 : 0,
        estimatedCost: Number(cost) || 0,
      });
      setDone(plan);
    } catch (err: unknown) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const steps = TIER_STEPS[done.approval_tier ?? 'hod_hr'];
    return (
      <div className="admin-layout">
        <AdminSidebar />
        <div className="admin-main" style={{ padding: '2rem' }}>
          <div className="card" style={{ maxWidth: 560, margin: '2rem auto', textAlign: 'center', padding: '2rem' }}>
            <div style={{ fontSize: '2.5rem' }}>✅</div>
            <h2 style={{ margin: '0.5rem 0' }}>Away plan sent</h2>
            <p style={{ color: '#475569' }}>
              {done.destination}, {dateRange(done.start_date, done.end_date)}.<br />
              It goes to: <strong>{steps.join(' → ')}</strong>. You'll get a notification at each step.
            </p>
            <p style={{ color: '#64748b', fontSize: '0.85rem' }}>
              Once approved, you don't need to sign in at the office on those days. If you sign in as Field, it is confirmed automatically.
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'center', marginTop: '1rem' }}>
              <Link to="/attendance/ooo/my-requests" className="btn btn-primary">My away plans</Link>
              <button className="btn btn-outline" onClick={() => { setDone(null); setDestination(''); setReason(''); setHandover(''); }}>
                Plan another
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const label: React.CSSProperties = { display: 'block', fontWeight: 600, fontSize: '0.85rem', marginBottom: 4 };
  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>
        <h1 style={{ margin: '0 0 0.35rem' }}>New away plan</h1>
        <p style={{ color: '#64748b', margin: '0 0 1.25rem', maxWidth: 680 }}>
          Tell us where you'll be instead of the office: field work, an event, travel or training. Plan it before the day;
          for an emergency you can record it up to 3 days after. For leave, use Leave Request instead.
        </p>

        <form onSubmit={submit} className="card" style={{ maxWidth: 760, padding: '1.5rem' }}>
          {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

          <div style={{ marginBottom: '1rem' }}>
            <span style={label}>What is it?</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.5rem' }}>
              {AWAY_TYPES.map(t => (
                <button type="button" key={t.value} onClick={() => pickType(t.value)} title={t.hint}
                  style={{
                    textAlign: 'left', padding: '0.6rem 0.75rem', borderRadius: 8, cursor: 'pointer',
                    border: `2px solid ${type === t.value ? '#2563eb' : '#e2e8f0'}`,
                    background: type === t.value ? '#eff6ff' : '#fff', color: '#0f172a',
                  }}>
                  <div style={{ fontWeight: 600, fontSize: '0.9rem' }}>{t.label}</div>
                  {t.hint && <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: 2 }}>{t.hint}</div>}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '1rem', marginBottom: '1rem' }}>
            <div>
              <label style={label}>From</label>
              <input type="date" className="form-control" required min={minStart} value={start}
                onChange={e => { setStart(e.target.value); if (end < e.target.value) setEnd(e.target.value); }} />
            </div>
            <div>
              <label style={label}>To</label>
              <input type="date" className="form-control" required min={start || minStart} value={end} onChange={e => setEnd(e.target.value)} />
            </div>
            <div style={{ alignSelf: 'end', color: '#475569', fontSize: '0.85rem', paddingBottom: 8 }}>
              {days > 0 && <>{days} day{days === 1 ? '' : 's'}</>}
            </div>
          </div>

          <div style={{ marginBottom: '1rem' }}>
            <label style={label}>Where?</label>
            <input className="form-control" required placeholder="e.g. Kasarani Stadium, Kisumu, Kigali" value={destination}
              onChange={e => setDestination(e.target.value)} />
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: '0.85rem' }}>
              <input type="checkbox" checked={abroad} onChange={e => setAbroad(e.target.checked)} /> Outside Kenya
            </label>
          </div>

          <div style={{ marginBottom: '1rem' }}>
            <label style={label}>What for?</label>
            <textarea className="form-control" required rows={2} placeholder="e.g. Match commissioner, FKF Premier League round 12"
              value={reason} onChange={e => setReason(e.target.value)} />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem', marginBottom: '1rem' }}>
            <div>
              <label style={label}>Handover <span style={{ fontWeight: 400, color: '#94a3b8' }}>(optional)</span></label>
              <textarea className="form-control" rows={2} placeholder="Who covers your work?" value={handover} onChange={e => setHandover(e.target.value)} />
            </div>
            <div>
              <label style={label}>Contact while away <span style={{ fontWeight: 400, color: '#94a3b8' }}>(optional)</span></label>
              <input className="form-control" placeholder="Phone" value={contact} onChange={e => setContact(e.target.value)} />
            </div>
          </div>

          <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: '0.9rem' }}>
              <input type="checkbox" checked={wantsPerDiem} onChange={e => setWantsPerDiem(e.target.checked)} /> I need per diem
            </label>
            {wantsPerDiem && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem', marginTop: '0.75rem' }}>
                <div>
                  <label style={label}>Days</label>
                  <input type="number" className="form-control" min={0.5} step={0.5} max={days || undefined} value={pdDays}
                    onChange={e => setPdDays(e.target.value)} />
                </div>
                <div>
                  <label style={label}>Rate per day (KES)</label>
                  <input type="number" className="form-control" min={0} step={1} value={pdRate} onChange={e => setPdRate(e.target.value)} />
                </div>
                <div style={{ alignSelf: 'end', paddingBottom: 8, fontWeight: 600 }}>{perDiem > 0 && kes(perDiem)}</div>
              </div>
            )}
            <div style={{ marginTop: '0.75rem' }}>
              <label style={label}>Other costs FKF will pay, estimate in KES <span style={{ fontWeight: 400, color: '#94a3b8' }}>(transport, accommodation — optional)</span></label>
              <input type="number" className="form-control" style={{ maxWidth: 220 }} min={0} step={1} value={cost} onChange={e => setCost(e.target.value)} />
            </div>
          </div>

          <div style={{ background: '#f8fafc', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1rem', fontSize: '0.88rem' }}>
            <strong>Who approves:</strong>{' '}
            {TIER_STEPS[tier].map((s, i) => (
              <span key={s}>{i > 0 && ' → '}<span style={{ background: '#e0e7ff', color: '#3730a3', borderRadius: 4, padding: '1px 8px', fontWeight: 600 }}>{s}</span></span>
            ))}
            <div style={{ color: '#64748b', fontSize: '0.78rem', marginTop: 4 }}>
              {tier === 'hod' && 'One day in Kenya with no costs: your HOD only (HR is informed).'}
              {tier === 'hod_hr' && 'More than one day, travel or training: your HOD, then HR.'}
              {tier === 'hod_hr_finance' && 'Outside Kenya, per diem or other costs: your HOD, HR, then Finance.'}
              {' '}If your HOD is away, HR decides instead.
            </div>
          </div>

          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Sending…' : 'Send for approval'}</button>
        </form>
      </div>
    </div>
  );
}

export default AwayPlanForm;
