// Per diem register (Finance / audit): every per diem in a period with its
// approvals and payment. Print the register or download CSV; print any plan's
// authorisation form; Finance records payments made outside payroll (101).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminSidebar } from '../admin/AdminSidebar';
import { useAuth } from '../../hooks/useAuth';
import { errorMessage } from '../../utils/errorMessage';
import { downloadCSV } from '../../services/payrollService';
import { downloadCsvAsExcel } from '../../services/excelExport';
import { awayTypeLabel, PER_DIEM_STATUS } from '../../services/awayPlanService';
import {
  getPerDiemRegister, perDiemRegisterCsv, openPerDiemRegister, openAwayPlanForm, markPerDiemPaid, type RegisterRow,
} from '../../services/awayPlanDocs';

const kes = (n: number) => 'KES ' + Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = (s: string) => new Date(s + 'T12:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const monthStart = () => { const n = new Date(Date.now() + 3 * 3600_000); return `${n.getUTCFullYear()}-${String(n.getUTCMonth() + 1).padStart(2, '0')}-01`; };
const monthEnd = () => { const n = new Date(Date.now() + 3 * 3600_000); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 0)).toISOString().slice(0, 10); };
type Show = 'all' | 'approved' | 'unpaid' | 'waiting';

export function PerDiemRegister() {
  const { profile } = useAuth();
  const roles = [profile?.role, (profile as { secondary_role?: string } | null)?.secondary_role];
  const isFinance = roles.some(r => r === 'finance' || r === 'super_admin');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(monthEnd());
  const [rows, setRows] = useState<RegisterRow[]>([]);
  const [show, setShow] = useState<Show>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState<RegisterRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try { setRows(await getPerDiemRegister(from, to)); setError(''); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [from, to]);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => rows.filter(r =>
    show === 'all' ? true
    : show === 'approved' ? r.per_diem_status === 'approved'
    : show === 'waiting' ? r.per_diem_status === 'awaiting_finance'
    : r.per_diem_status === 'approved' && !r.per_diem_via_payroll && !r.per_diem_paid_ref), [rows, show]);
  const total = (list: RegisterRow[]) => list.reduce((s, r) => s + r.amount, 0);
  const approved = rows.filter(r => r.per_diem_status === 'approved');
  const unpaid = approved.filter(r => !r.per_diem_via_payroll && !r.per_diem_paid_ref);
  const printedBy = profile ? `${profile.first_name ?? ''} ${profile.last_name ?? ''}`.trim() : '';

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main fx-page" style={{ maxWidth: 'none' }}>
        <div className="fx-head">
          <h1>Per diem register</h1>
          <p>Every per diem in the period with who set it, who approved it and how it was paid. Print it for filing or download it for Finance and audit.</p>
        </div>
        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: '1rem' }}>
          <div className="fx-field"><label>From (plan start)</label><input type="date" className="form-control" value={from} onChange={e => e.target.value && setFrom(e.target.value)} /></div>
          <div className="fx-field"><label>To</label><input type="date" className="form-control" value={to} onChange={e => e.target.value && setTo(e.target.value)} /></div>
          <span style={{ flex: 1 }} />
          <button className="btn btn-outline" disabled={!rows.length} onClick={() => openPerDiemRegister(shown, from, to, printedBy)}>🖨 Print register</button>
          <button className="btn btn-outline" disabled={!rows.length}
            onClick={() => downloadCsvAsExcel(perDiemRegisterCsv(shown), `per-diem-register_${from}_${to}.xlsx`, 'Per diem')}>⬇ Excel</button>
          <button className="btn btn-outline" disabled={!rows.length}
            onClick={() => downloadCSV(perDiemRegisterCsv(shown), `per-diem-register_${from}_${to}.csv`)}>CSV</button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: '0.6rem', marginBottom: '1rem' }}>
          {([
            ['all', 'All per diem', total(rows), rows.length],
            ['approved', 'Approved', total(approved), approved.length],
            ['unpaid', 'Paid separately — not recorded', total(unpaid), unpaid.length],
            ['waiting', 'Waiting for Finance', total(rows.filter(r => r.per_diem_status === 'awaiting_finance')), rows.filter(r => r.per_diem_status === 'awaiting_finance').length],
          ] as Array<[Show, string, number, number]>).map(([key, label, amount, n]) => (
            <button key={key} className={`fx-choice${show === key ? ' active' : ''}`} onClick={() => setShow(key)}>
              <div className="fx-choice-title" style={{ fontSize: '1.1rem' }}>{kes(amount)}</div>
              <div className="fx-choice-hint">{label} · {n}</div>
            </button>
          ))}
        </div>

        <div className="card">
          <div className="table-container">
            <table className="data-table">
              <thead><tr><th>Ref</th><th>Employee</th><th>Activity / where</th><th>Dates</th><th>Per diem</th><th>Status</th><th>Approved by</th><th>Payment</th><th></th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                {!loading && shown.length === 0 && <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>No per diem in this period.</td></tr>}
                {shown.map(r => (
                  <tr key={r.id}>
                    <td style={{ fontFamily: 'Consolas, monospace', fontSize: '0.75rem', whiteSpace: 'nowrap' }}>{r.ref}</td>
                    <td><strong>{r.employee_name}</strong><div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.employee_no}{r.department ? ` · ${r.department}` : ''}</div></td>
                    <td>{r.per_diem_activity ?? awayTypeLabel(r.absence_type)}<div style={{ fontSize: '0.72rem', color: '#64748b' }}>{r.destination}{r.abroad ? ' 🌍' : ''}</div></td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: '0.85rem' }}>{day(r.start_date)}{r.end_date !== r.start_date ? <><br />– {day(r.end_date)}</> : ''}</td>
                    <td style={{ whiteSpace: 'nowrap' }}><strong>{kes(r.amount)}</strong><div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{r.per_diem_days} × {Number(r.per_diem_rate).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div></td>
                    <td style={{ fontSize: '0.8rem', color: PER_DIEM_STATUS[r.per_diem_status]?.color }}>{PER_DIEM_STATUS[r.per_diem_status]?.label || r.per_diem_status}</td>
                    <td style={{ fontSize: '0.8rem' }}>{r.finance_by_name ?? '—'}<div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>set by {r.set_by_name ?? '—'}</div></td>
                    <td style={{ fontSize: '0.8rem', maxWidth: 260 }}>{r.payment}</td>
                    <td>
                      <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                        <button className="btn btn-sm btn-outline" title="Print the authorisation form" onClick={() => openAwayPlanForm(r.id)}>🖨 Form</button>
                        {isFinance && r.per_diem_status === 'approved' && !r.per_diem_via_payroll && (
                          <button className="btn btn-sm btn-primary" onClick={() => setPaying(r)}>{r.per_diem_paid_ref ? 'Edit payment' : 'Record payment'}</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      {paying && <RecordPayment row={paying} onClose={() => setPaying(null)} onSaved={async () => { setPaying(null); await load(); }} />}
    </div>
  );
}

function RecordPayment({ row, onClose, onSaved }: { row: RegisterRow; onClose: () => void; onSaved: () => void }) {
  const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
  const [method, setMethod] = useState(row.per_diem_paid_method ?? 'mpesa');
  const [ref, setRef] = useState(row.per_diem_paid_ref ?? '');
  const [paidOn, setPaidOn] = useState(row.per_diem_paid_on ?? today);
  const [note, setNote] = useState(row.per_diem_paid_note ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr('');
    try { await markPerDiemPaid(row.id, method, ref, paidOn, note); onSaved(); }
    catch (x: unknown) { setErr(errorMessage(x)); }
    finally { setBusy(false); }
  }
  return (
    <div className="modal-overlay" onClick={onClose}>
      <form className="modal" onClick={e => e.stopPropagation()} onSubmit={save}
        style={{ maxWidth: 440, width: '92vw', padding: '1.5rem', background: 'var(--white)', borderRadius: 14 }}>
        <h3 style={{ margin: '0 0 0.25rem' }}>Record per diem payment</h3>
        <p style={{ margin: '0 0 1rem', color: 'var(--gray-600)', fontSize: '0.88rem' }}>
          {row.employee_name} · {row.destination} · <strong>{kes(row.amount)}</strong> · {row.ref}
        </p>
        {err && <div className="error-message" style={{ marginBottom: '0.75rem' }}>{err}</div>}
        <div className="fx-grid">
          <div className="fx-field"><label>How it was paid</label>
            <select className="form-control" value={method} onChange={e => setMethod(e.target.value)}>
              <option value="mpesa">M-Pesa</option><option value="bank_transfer">Bank transfer</option>
              <option value="cheque">Cheque</option><option value="cash">Cash</option>
            </select></div>
          <div className="fx-field"><label>Date paid</label>
            <input type="date" className="form-control" max={today} required value={paidOn} onChange={e => setPaidOn(e.target.value)} /></div>
          <div className="fx-field fx-full"><label>Reference (voucher, cheque or M-Pesa code)</label>
            <input className="form-control" required minLength={3} placeholder="e.g. SKA12BC3DE or PV-2026-0142" value={ref} onChange={e => setRef(e.target.value)} /></div>
          <div className="fx-field fx-full"><label>Note <span className="fx-optional">(optional)</span></label>
            <input className="form-control" value={note} onChange={e => setNote(e.target.value)} /></div>
        </div>
        <div className="fx-actions">
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save payment'}</button>
          <button type="button" className="btn btn-outline" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}

export default PerDiemRegister;
