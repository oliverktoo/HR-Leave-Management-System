// New away plan (migration 090): where you'll be instead of the office.
// The server decides who approves; this page shows the same rule as you type.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AdminSidebar } from '../admin/AdminSidebar';
import { errorMessage } from '../../utils/errorMessage';
import {
  AWAY_TYPES, TIER_STEPS, previewTier, submitAwayPlan, dateRange, kes, awayTypeLabel,
  type AwayType, type AwayPlan,
} from '../../services/awayPlanService';

const nairobiToday = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(new Date(d + 'T12:00:00Z').getTime() + n * 86400_000).toISOString().slice(0, 10);
const ICONS: Record<AwayType, string> = {
  official_assignment: '⚽', official_travel: '✈️', training: '🎓', emergency: '🚨', other: '📋',
};
const TIER_NOTE = {
  hod: 'One day with no costs: your HOD only (HR is informed).',
  hod_hr: 'More than one day, travel or training: your HOD, then HR.',
  hod_hr_finance: 'Outside Kenya or with other costs: your HOD, HR, then Finance.',
} as const;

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
  const [cost, setCost] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<AwayPlan | null>(null);

  const minStart = type === 'emergency' ? addDays(today, -3) : today;
  const days = start && end && end >= start
    ? Math.round((new Date(end + 'T12:00:00Z').getTime() - new Date(start + 'T12:00:00Z').getTime()) / 86400_000) + 1 : 0;
  const tier = useMemo(() => previewTier({ type, start, end, abroad, cost: Number(cost) || 0 }),
    [type, start, end, abroad, cost]);

  function pickType(t: AwayType) {
    setType(t);
    const min = t === 'emergency' ? addDays(today, -3) : today;
    if (start < min) { setStart(min); if (end < min) setEnd(min); }
  }

  function reset() {
    setDone(null); setDestination(''); setReason(''); setHandover(''); setContact(''); setCost(''); setAbroad(false);
    setStart(today); setEnd(today); setType('official_assignment');
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const plan = await submitAwayPlan({
        type, start, end, destination: destination.trim(), reason: reason.trim(), abroad,
        handover, emergencyContact: contact,
        estimatedCost: Number(cost) || 0,
      });
      setDone(plan);
    } catch (err: unknown) {
      setError(errorMessage(err));
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const steps = TIER_STEPS[done.approval_tier ?? 'hod_hr'];
    return (
      <div className="admin-layout">
        <AdminSidebar />
        <div className="admin-main fx-page">
          <div className="fx-section fx-done">
            <div className="fx-done-icon">✓</div>
            <h2 style={{ margin: '0 0 0.5rem' }}>Away plan sent</h2>
            <p style={{ color: 'var(--gray-600)', margin: '0 0 0.5rem' }}>
              <strong>{done.destination}</strong> · {dateRange(done.start_date, done.end_date)}
            </p>
            <p style={{ color: 'var(--gray-600)', margin: '0 0 1rem' }}>
              It goes to <strong>{steps.join(' → ')}</strong>. You'll get a notification at each step.
            </p>
            <p className="fx-hint" style={{ marginBottom: '1.5rem' }}>
              Once approved, you don't need to sign in at the office on those days. If you sign in as Field, it's confirmed automatically.
            </p>
            <div className="fx-actions" style={{ justifyContent: 'center' }}>
              <Link to="/attendance/ooo/my-requests" className="btn btn-primary">My away plans</Link>
              <button className="btn btn-outline" onClick={reset}>Plan another</button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main fx-page">
        <div className="fx-head">
          <h1>New away plan</h1>
          <p>
            Tell us where you'll be instead of the office. Plan it before the day; an emergency can be recorded
            up to 3 days after. For leave, use Leave Request instead.
          </p>
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        <form onSubmit={submit} className="fx-layout">
          <div>
            <section className="fx-section">
              <h2 className="fx-section-title"><span className="fx-step">1</span>What is it?</h2>
              <div className="fx-choices">
                {AWAY_TYPES.map(t => (
                  <button type="button" key={t.value} onClick={() => pickType(t.value)}
                    className={`fx-choice${type === t.value ? ' active' : ''}`} aria-pressed={type === t.value}>
                    <div className="fx-choice-icon">{ICONS[t.value]}</div>
                    <div className="fx-choice-title">{t.label}</div>
                    {t.hint && <div className="fx-choice-hint">{t.hint}</div>}
                  </button>
                ))}
              </div>
            </section>

            <section className="fx-section">
              <h2 className="fx-section-title"><span className="fx-step">2</span>When and where?</h2>
              <div className="fx-grid">
                <div className="fx-field">
                  <label htmlFor="ap-start">From</label>
                  <input id="ap-start" type="date" className="form-control" required min={minStart} value={start}
                    onChange={e => { setStart(e.target.value); if (end < e.target.value) setEnd(e.target.value); }} />
                </div>
                <div className="fx-field">
                  <label htmlFor="ap-end">To</label>
                  <input id="ap-end" type="date" className="form-control" required min={start || minStart} value={end}
                    onChange={e => setEnd(e.target.value)} />
                </div>
                <div className="fx-field fx-full">
                  <label htmlFor="ap-dest">Where will you be?</label>
                  <input id="ap-dest" className="form-control" required placeholder="e.g. Kasarani Stadium, Kisumu, Kigali"
                    value={destination} onChange={e => setDestination(e.target.value)} />
                  <label className="fx-check">
                    <input type="checkbox" checked={abroad} onChange={e => setAbroad(e.target.checked)} /> This is outside Kenya
                  </label>
                </div>
                <div className="fx-field fx-full">
                  <label htmlFor="ap-reason">What is it for?</label>
                  <textarea id="ap-reason" className="form-control" required rows={3}
                    placeholder="e.g. Match commissioner, FKF Premier League round 12"
                    value={reason} onChange={e => setReason(e.target.value)} />
                </div>
              </div>
            </section>

            <section className="fx-section">
              <h2 className="fx-section-title"><span className="fx-step">3</span>While you're away</h2>
              <div className="fx-grid">
                <div className="fx-field">
                  <label htmlFor="ap-handover">Handover <span className="fx-optional">(optional)</span></label>
                  <textarea id="ap-handover" className="form-control" rows={2} placeholder="Who covers your work?"
                    value={handover} onChange={e => setHandover(e.target.value)} />
                </div>
                <div className="fx-field">
                  <label htmlFor="ap-contact">Contact while away <span className="fx-optional">(optional)</span></label>
                  <input id="ap-contact" className="form-control" type="tel" placeholder="e.g. 0712 345 678"
                    value={contact} onChange={e => setContact(e.target.value)} />
                </div>
              </div>
            </section>

            <section className="fx-section">
              <h2 className="fx-section-title"><span className="fx-step">4</span>Costs</h2>
              <div className="fx-field" style={{ maxWidth: 320 }}>
                <label htmlFor="ap-cost">Other costs FKF will pay <span className="fx-optional">(optional)</span></label>
                <div className="fx-input-prefix">
                  <span>KES</span>
                  <input id="ap-cost" type="number" className="form-control" min={0} step={1} placeholder="0"
                    value={cost} onChange={e => setCost(e.target.value)} />
                </div>
              </div>
              <p className="fx-hint">
                Transport, accommodation and similar — an estimate is fine. Per diem is set by HR from FKF's rates for
                the activity; you don't need to ask for it, and you'll be told the amount.
              </p>
            </section>
          </div>

          <aside className="fx-aside">
            <div className="fx-summary">
              <h3>Summary</h3>
              <div className="fx-summary-row"><span>Type</span><span>{ICONS[type]} {awayTypeLabel(type)}</span></div>
              <div className="fx-summary-row"><span>Dates</span><span>{start && end ? dateRange(start, end) : '—'}</span></div>
              <div className="fx-summary-row"><span>Days</span><span>{days || '—'}</span></div>
              <div className="fx-summary-row"><span>Where</span><span>{destination.trim() || '—'}{abroad ? ' 🌍' : ''}</span></div>
              {Number(cost) > 0 && <div className="fx-summary-row"><span>Other costs</span><span>{kes(Number(cost))}</span></div>}

              <div className="fx-label" style={{ marginTop: '1rem' }}>Who approves</div>
              <div className="fx-route">
                {TIER_STEPS[tier].map(s => <div key={s} className="fx-route-step">{s}</div>)}
              </div>
              <p className="fx-hint" style={{ marginTop: 0 }}>
                {TIER_NOTE[tier]} If your HOD is away, HR decides instead. If HR adds per diem, Finance confirms it.
              </p>

              <button type="submit" className="btn btn-primary" disabled={busy} style={{ width: '100%', marginTop: '1rem', padding: '0.7rem' }}>
                {busy ? 'Sending…' : 'Send for approval'}
              </button>
            </div>
          </aside>
        </form>
      </div>
    </div>
  );
}

export default AwayPlanForm;
