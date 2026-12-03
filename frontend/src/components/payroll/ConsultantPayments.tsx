// Consultants: register + monthly fee payments with withholding tax (migration 086).
// HR/Finance prepare → Finance approves (not the preparer) → paid → WHT remitted.
import { errorMessage } from '../../utils/errorMessage';
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { AdminSidebar } from '../admin/AdminSidebar';
import { downloadCsvAsExcel } from '../../services/excelExport';
import NotificationBell from '../notifications/NotificationBell';
import { useAuth } from '../../hooks/useAuth';
import { downloadCSV, formatKES, monthName } from '../../services/payrollService';
import {
  SERVICE_LABELS, addConsultantPayment, computeConsultantPayment, consultantBankCsv, consultantPaymentAction,
  defaultWhtRate, generateMonthlyFees, getConsultantPayments, getConsultants, saveConsultant,
  updateDraftPayment, whtDueDate, whtScheduleCsv,
  type Consultant, type ConsultantPayment, type PaymentAction, type Residency, type ServiceType,
} from '../../services/consultantService';

const NUM: CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
const STATUS: Record<string, { label: string; color: string }> = {
  draft:     { label: 'Draft',     color: '#64748b' },
  approved:  { label: 'Approved',  color: '#2563eb' },
  paid:      { label: 'Paid',      color: '#059669' },
  cancelled: { label: 'Cancelled', color: '#ef4444' },
};
const pct = (r: number) => `${Math.round(Number(r) * 10000) / 100}%`;

export function ConsultantPayments() {
  const { profile } = useAuth();
  const role = profile?.role ?? '';
  const secondary = (profile as { secondary_role?: string } | null)?.secondary_role ?? '';
  const has = (roles: string[]) => roles.includes(role) || roles.includes(secondary);
  const canPrepare = has(['hr_admin', 'super_admin', 'finance']);
  const canApprove = has(['finance', 'super_admin']);

  const now = new Date();
  const [tab, setTab] = useState<'payments' | 'register'>('payments');
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth() + 1);
  const [consultants, setConsultants] = useState<Consultant[]>([]);
  const [payments, setPayments] = useState<ConsultantPayment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editPayment, setEditPayment] = useState<Partial<ConsultantPayment> | null>(null);
  const [editConsultant, setEditConsultant] = useState<Partial<Consultant> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [c, p] = await Promise.all([getConsultants(), getConsultantPayments(year, month)]);
      setConsultants(c);
      setPayments(p);
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setLoading(false); }
  }, [year, month]);
  useEffect(() => { load(); }, [load]);

  const period = `${monthName(month)} ${year}`;
  const live = payments.filter(p => p.status !== 'cancelled');
  const totals = useMemo(() => ({
    fee: live.reduce((s, p) => s + Number(p.fee_amount), 0),
    vat: live.reduce((s, p) => s + Number(p.vat_amount), 0),
    wht: live.reduce((s, p) => s + Number(p.wht_amount), 0),
    net: live.reduce((s, p) => s + Number(p.net_payable), 0),
    whtOutstanding: payments.filter(p => p.status === 'paid' && !p.wht_remitted_at).reduce((s, p) => s + Number(p.wht_amount), 0),
  }), [payments, live]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try { await fn(); await load(); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  function doAction(p: ConsultantPayment, action: PaymentAction) {
    const name = p.consultant?.name ?? 'this consultant';
    let ref: string | undefined;
    if (action === 'approve') {
      if (!window.confirm(`Approve ${formatKES(Number(p.net_payable))} to ${name} (WHT ${formatKES(Number(p.wht_amount))})?`)) return;
    } else if (action === 'paid') {
      const r = window.prompt(`Payment reference for ${name} (EFT / cheque number):`, '');
      if (r === null) return;
      ref = r;
    } else if (action === 'wht_remitted') {
      const r = window.prompt(`KRA payment registration number (PRN) for the WHT of ${formatKES(Number(p.wht_amount))}:`, '');
      if (r === null) return;
      ref = r;
    } else if (action === 'cancel') {
      const r = window.prompt(`Cancel this payment to ${name}? Reason:`, '');
      if (r === null) return;
      ref = r;
    }
    run(() => consultantPaymentAction(p.id, action, ref));
  }

  async function generate() {
    await run(async () => {
      const n = await generateMonthlyFees(year, month);
      if (n === 0) window.alert('Every active consultant with a monthly fee already has a payment this month.');
    });
  }

  const years = Array.from({ length: 5 }, (_, i) => now.getFullYear() - 2 + i);
  const fileLabel = `${year}_${String(month).padStart(2, '0')}`;

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
          <div>
            <h1 style={{ margin: '0 0 0.35rem' }}>Consultants</h1>
            <p style={{ color: '#64748b', margin: 0, maxWidth: 680 }}>
              Fees paid to consultants with withholding tax — kept off payroll. WHT is 5% for resident professional,
              management, consultancy and training fees, 3% for contractual fees and 20% for non-residents.
            </p>
          </div>
          <NotificationBell />
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.25rem' }}>
          {(['payments', 'register'] as const).map(t => (
            <button key={t} className={`btn ${tab === t ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab(t)}>
              {t === 'payments' ? 'Payments' : `Consultants (${consultants.filter(c => c.is_active).length})`}
            </button>
          ))}
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        {tab === 'payments' ? (
          <>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center', marginBottom: '1rem' }}>
              <select className="form-control" style={{ width: 'auto' }} value={month} onChange={e => setMonth(Number(e.target.value))}>
                {Array.from({ length: 12 }, (_, i) => <option key={i + 1} value={i + 1}>{monthName(i + 1)}</option>)}
              </select>
              <select className="form-control" style={{ width: 'auto' }} value={year} onChange={e => setYear(Number(e.target.value))}>
                {years.map(y => <option key={y} value={y}>{y}</option>)}
              </select>
              <div style={{ flex: 1 }} />
              {canPrepare && (
                <>
                  <button className="btn btn-outline" onClick={generate} disabled={busy}>＋ This month's fees</button>
                  <button className="btn btn-outline" disabled={busy}
                    onClick={() => setEditPayment({ pay_period_year: year, pay_period_month: month, vat_amount: 0 })}>
                    ＋ Add payment
                  </button>
                </>
              )}
              <button className="btn btn-outline" disabled={!payments.some(p => p.status === 'approved')}
                onClick={() => downloadCSV(consultantBankCsv(payments, period), `FKF_Consultants_${fileLabel}_bank.csv`)}>
                ⬇ Bank file
              </button>
              <button className="btn btn-outline" disabled={!payments.some(p => p.status === 'approved')}
                onClick={() => downloadCsvAsExcel(consultantBankCsv(payments, period), `FKF_Consultants_${fileLabel}_bank.xlsx`, 'Bank payments')}>
                Excel
              </button>
              <button className="btn btn-outline" disabled={!payments.some(p => p.status === 'paid')}
                onClick={() => downloadCSV(whtScheduleCsv(payments), `FKF_WHT_${fileLabel}.csv`)}>
                ⬇ WHT schedule
              </button>
              <button className="btn btn-outline" disabled={!payments.some(p => p.status === 'paid')}
                onClick={() => downloadCsvAsExcel(whtScheduleCsv(payments), `FKF_WHT_${fileLabel}.xlsx`, 'WHT')}>
                Excel
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.75rem', marginBottom: '1.25rem' }}>
              {[
                { label: 'Fees (excl. VAT)', value: totals.fee },
                { label: 'VAT', value: totals.vat },
                { label: 'Withholding tax', value: totals.wht },
                { label: 'Net to consultants', value: totals.net, strong: true },
                { label: 'WHT not yet remitted', value: totals.whtOutstanding, warn: totals.whtOutstanding > 0 },
              ].map(s => (
                <div key={s.label} style={{
                  background: s.strong ? '#ecfdf5' : s.warn ? '#fffbeb' : '#fff',
                  border: `1px solid ${s.strong ? '#a7f3d0' : s.warn ? '#fde68a' : '#e5e7eb'}`, borderRadius: 10, padding: '0.85rem 1rem',
                }}>
                  <div style={{ fontSize: '0.72rem', fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#64748b' }}>{s.label}</div>
                  <div style={{ marginTop: 4, fontSize: '1.1rem', fontWeight: 700, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>{formatKES(s.value)}</div>
                </div>
              ))}
            </div>

            <div className="card">
              <div className="card-header"><h2 className="card-title">{period} payments ({live.length})</h2></div>
              <div className="table-container">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Consultant</th><th>Invoice</th><th style={NUM}>Fee</th><th style={NUM}>VAT</th>
                      <th style={NUM}>WHT</th><th style={NUM}>Net</th><th>Status</th><th>WHT to KRA</th><th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {loading && <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>Loading…</td></tr>}
                    {!loading && payments.length === 0 && (
                      <tr><td colSpan={9} style={{ textAlign: 'center', color: '#94a3b8' }}>
                        No payments for {period}. Use “This month's fees” to add every active consultant's monthly fee.
                      </td></tr>
                    )}
                    {payments.map(p => {
                      const st = STATUS[p.status];
                      const due = p.paid_at ? whtDueDate(p.paid_at) : null;
                      const overdue = due && !p.wht_remitted_at && due < new Date();
                      return (
                        <tr key={p.id} style={p.status === 'cancelled' ? { opacity: 0.55 } : undefined}>
                          <td>
                            <strong>{p.consultant?.name}</strong>
                            <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{p.consultant?.kra_pin ?? 'No KRA PIN'} · {p.description}</div>
                          </td>
                          <td style={{ fontSize: '0.85rem' }}>{p.invoice_number ?? <span style={{ color: '#b45309' }}>None</span>}</td>
                          <td style={NUM}>{formatKES(Number(p.fee_amount))}</td>
                          <td style={NUM}>{Number(p.vat_amount) > 0 ? formatKES(Number(p.vat_amount)) : '—'}</td>
                          <td style={NUM}>{formatKES(Number(p.wht_amount))}<div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{pct(p.wht_rate)}</div></td>
                          <td style={NUM}><strong>{formatKES(Number(p.net_payable))}</strong></td>
                          <td><span className="status-badge" style={{ background: st.color + '22', color: st.color, border: `1px solid ${st.color}44` }}>{st.label}</span></td>
                          <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                            {p.wht_remitted_at ? <span style={{ color: '#059669' }}>✓ PRN {p.wht_prn}</span>
                              : due ? <span style={{ color: overdue ? '#dc2626' : '#b45309' }}>{overdue ? '⚠ Overdue' : 'Due'} {due.toLocaleDateString('en-KE', { dateStyle: 'medium' })}</span>
                              : <span style={{ color: '#94a3b8' }}>After payment</span>}
                          </td>
                          <td>
                            <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                              {p.status === 'draft' && canPrepare && <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => setEditPayment(p)}>Edit</button>}
                              {p.status === 'draft' && canApprove && <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => doAction(p, 'approve')}>Approve</button>}
                              {p.status === 'approved' && canPrepare && <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => doAction(p, 'paid')}>Mark paid</button>}
                              {p.status === 'paid' && !p.wht_remitted_at && canPrepare && <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => doAction(p, 'wht_remitted')}>WHT remitted</button>}
                              {(p.status === 'draft' || p.status === 'approved') && canPrepare && (
                                <button className="btn btn-sm btn-outline" style={{ color: '#dc2626', borderColor: '#fecaca' }} disabled={busy} onClick={() => doAction(p, 'cancel')}>Cancel</button>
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
            <p style={{ fontSize: '0.8rem', color: '#64748b', marginTop: '0.75rem' }}>
              Drafts are approved by Finance (not the person who prepared them). WHT is due at KRA within 5 working days
              of payment; record the PRN once remitted. The WHT schedule lists paid items for the iTax return and certificates.
            </p>
          </>
        ) : (
          <div className="card">
            <div className="card-header" style={{ display: 'flex', alignItems: 'center' }}>
              <h2 className="card-title" style={{ flex: 1 }}>Consultant register</h2>
              {canPrepare && (
                <button className="btn btn-primary" onClick={() => setEditConsultant({ residency: 'resident', service_type: 'professional', wht_rate: 0.05, is_active: true })}>
                  ＋ Add consultant
                </button>
              )}
            </div>
            <div className="table-container">
              <table className="data-table">
                <thead><tr><th>Name</th><th>KRA PIN</th><th>Service</th><th style={NUM}>WHT</th><th style={NUM}>Monthly fee</th><th>Contract</th><th>Bank</th><th></th></tr></thead>
                <tbody>
                  {consultants.length === 0 && <tr><td colSpan={8} style={{ textAlign: 'center', color: '#94a3b8' }}>No consultants yet.</td></tr>}
                  {consultants.map(c => (
                    <tr key={c.id} style={c.is_active ? undefined : { opacity: 0.55 }}>
                      <td><strong>{c.name}</strong>{!c.is_active && <span style={{ marginLeft: 6, fontSize: '0.72rem', color: '#ef4444' }}>Inactive</span>}
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{c.role_description ?? ''}{c.residency === 'non_resident' ? ' · Non-resident' : ''}</div></td>
                      <td>{c.kra_pin ?? <span style={{ color: '#b45309' }}>Missing</span>}</td>
                      <td style={{ fontSize: '0.85rem' }}>{SERVICE_LABELS[c.service_type]}</td>
                      <td style={NUM}>{pct(c.wht_rate)}</td>
                      <td style={NUM}>{c.monthly_fee ? formatKES(Number(c.monthly_fee)) : '—'}</td>
                      <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{c.contract_start ?? '—'} → {c.contract_end ?? 'open'}</td>
                      <td style={{ fontSize: '0.8rem' }}>{c.bank_name ? `${c.bank_name} ${c.bank_account_number ?? ''}` : <span style={{ color: '#b45309' }}>Missing</span>}</td>
                      <td>{canPrepare && <button className="btn btn-sm btn-outline" onClick={() => setEditConsultant(c)}>Edit</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {editPayment && (
        <PaymentModal payment={editPayment} consultants={consultants.filter(c => c.is_active || c.id === editPayment.consultant_id)}
          period={period} onClose={() => setEditPayment(null)}
          onSave={async (v) => { await (editPayment.id ? updateDraftPayment(editPayment.id, v.fields) : addConsultantPayment(v.add)); setEditPayment(null); await load(); }} />
      )}
      {editConsultant && (
        <ConsultantModal consultant={editConsultant} onClose={() => setEditConsultant(null)}
          onSave={async (c) => { await saveConsultant(c); setEditConsultant(null); await load(); }} />
      )}
    </div>
  );
}

// ─── Payment modal ───────────────────────────────────────────────────────────

type PaymentSave = {
  add: Parameters<typeof addConsultantPayment>[0];
  fields: Parameters<typeof updateDraftPayment>[1];
};

function PaymentModal({ payment, consultants, period, onSave, onClose }: {
  payment: Partial<ConsultantPayment>; consultants: Consultant[]; period: string;
  onSave: (v: PaymentSave) => Promise<void>; onClose: () => void;
}) {
  const [consultantId, setConsultantId] = useState(payment.consultant_id ?? '');
  const chosen = consultants.find(c => c.id === consultantId);
  const [fee, setFee] = useState(String(payment.fee_amount ?? chosen?.monthly_fee ?? ''));
  const [vat, setVat] = useState(String(payment.vat_amount ?? 0));
  const [rate, setRate] = useState(String(payment.wht_rate != null ? Number(payment.wht_rate) * 100 : ''));
  const [description, setDescription] = useState(payment.description ?? 'Consultancy fee');
  const [invoice, setInvoice] = useState(payment.invoice_number ?? '');
  const [invoiceDate, setInvoiceDate] = useState(payment.invoice_date ?? '');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);

  function pick(id: string) {
    setConsultantId(id);
    const c = consultants.find(x => x.id === id);
    if (c && !payment.id) {
      if (c.monthly_fee) setFee(String(c.monthly_fee));
      setRate(String(Number(c.wht_rate) * 100));
    }
  }

  const feeN = Number(fee) || 0, vatN = Number(vat) || 0, rateN = (Number(rate) || 0) / 100;
  const preview = computeConsultantPayment(feeN, vatN, rateN);

  async function save() {
    if (!consultantId) { setErr('Choose a consultant.'); return; }
    if (!(feeN > 0)) { setErr('Enter the fee (excluding VAT).'); return; }
    if (rateN < 0 || rateN > 1) { setErr('WHT rate must be between 0 and 100%.'); return; }
    setSaving(true);
    setErr('');
    try {
      await onSave({
        add: { consultant_id: consultantId, year: payment.pay_period_year!, month: payment.pay_period_month!, fee: feeN, vat: vatN, rate: rateN,
               description, invoice_number: invoice, invoice_date: invoiceDate || undefined },
        fields: { fee_amount: feeN, vat_amount: vatN, wht_rate: rateN, description, invoice_number: invoice.trim() || null, invoice_date: invoiceDate || null },
      });
    } catch (e: unknown) { setErr(errorMessage(e)); setSaving(false); }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 560 }}>
        <h3 className="modal-title">{payment.id ? 'Edit payment' : 'Add payment'} — {period}</h3>
        <div className="form-group">
          <label className="form-label">Consultant</label>
          <select className="form-control" value={consultantId} onChange={e => pick(e.target.value)} disabled={!!payment.id}>
            <option value="">Choose…</option>
            {consultants.map(c => <option key={c.id} value={c.id}>{c.name}{c.kra_pin ? ` (${c.kra_pin})` : ''}</option>)}
          </select>
        </div>
        <div className="form-group">
          <label className="form-label">Description</label>
          <input className="form-control" value={description} onChange={e => setDescription(e.target.value)} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.75rem' }}>
          <div className="form-group"><label className="form-label">Invoice no. (eTIMS)</label>
            <input className="form-control" value={invoice} onChange={e => setInvoice(e.target.value)} /></div>
          <div className="form-group"><label className="form-label">Invoice date</label>
            <input className="form-control" type="date" value={invoiceDate} onChange={e => setInvoiceDate(e.target.value)} /></div>
          <div className="form-group"><label className="form-label">Fee excl. VAT (KES)</label>
            <input className="form-control" type="number" min={0} step="0.01" value={fee} onChange={e => setFee(e.target.value)} /></div>
          <div className="form-group"><label className="form-label">VAT on invoice (KES)</label>
            <input className="form-control" type="number" min={0} step="0.01" value={vat} onChange={e => setVat(e.target.value)} /></div>
          <div className="form-group"><label className="form-label">WHT rate (%)</label>
            <input className="form-control" type="number" min={0} max={100} step="0.01" value={rate} onChange={e => setRate(e.target.value)} /></div>
        </div>
        <div style={{ background: '#f8fafc', borderRadius: 8, padding: '0.75rem 1rem', fontSize: '0.9rem', fontVariantNumeric: 'tabular-nums' }}>
          WHT {formatKES(preview.wht)} · <strong>Net payable {formatKES(preview.net)}</strong>
          <div style={{ fontSize: '0.75rem', color: '#64748b' }}>WHT is on the fee only; any VAT is paid in full.</div>
        </div>
        {err && <div className="error-message" style={{ marginTop: '0.75rem' }}>{err}</div>}
        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button className="btn btn-outline" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save draft'}</button>
        </div>
      </div>
    </div>
  );
}

// ─── Consultant modal ────────────────────────────────────────────────────────

function ConsultantModal({ consultant, onSave, onClose }: {
  consultant: Partial<Consultant>; onSave: (c: Partial<Consultant> & { name: string }) => Promise<void>; onClose: () => void;
}) {
  const [c, setC] = useState<Partial<Consultant>>(consultant);
  const [rate, setRate] = useState(String(Number(consultant.wht_rate ?? 0.05) * 100));
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof Consultant>(k: K, v: Consultant[K]) => setC(prev => ({ ...prev, [k]: v }));

  function setTax(residency: Residency, service: ServiceType) {
    setC(prev => ({ ...prev, residency, service_type: service }));
    setRate(String(defaultWhtRate(residency, service) * 100));
  }

  async function save() {
    if (!c.name?.trim()) { setErr('Enter the consultant\'s name.'); return; }
    const r = Number(rate) / 100;
    if (!(r >= 0 && r <= 1)) { setErr('WHT rate must be between 0 and 100%.'); return; }
    setSaving(true);
    setErr('');
    try {
      await onSave({
        id: c.id, name: c.name.trim(), kra_pin: c.kra_pin ?? null, id_number: c.id_number?.trim() || null,
        email: c.email?.trim() || null, phone: c.phone?.trim() || null,
        residency: c.residency ?? 'resident', service_type: c.service_type ?? 'professional', wht_rate: r,
        monthly_fee: c.monthly_fee ? Number(c.monthly_fee) : null, role_description: c.role_description?.trim() || null,
        bank_name: c.bank_name?.trim() || null, bank_branch: c.bank_branch?.trim() || null,
        bank_account_number: c.bank_account_number?.trim() || null,
        contract_start: c.contract_start || null, contract_end: c.contract_end || null,
        is_active: c.is_active ?? true, notes: c.notes?.trim() || null,
      });
    } catch (e: unknown) { setErr(errorMessage(e)); setSaving(false); }
  }

  const field = (label: string, el: ReactNode) => <div className="form-group" style={{ margin: 0 }}><label className="form-label">{label}</label>{el}</div>;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 680, maxHeight: '90vh', overflowY: 'auto' }}>
        <h3 className="modal-title">{c.id ? 'Edit consultant' : 'Add consultant'}</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
          {field('Name *', <input className="form-control" value={c.name ?? ''} onChange={e => set('name', e.target.value)} />)}
          {field('Role / assignment', <input className="form-control" value={c.role_description ?? ''} onChange={e => set('role_description', e.target.value)} placeholder="e.g. Finance consultant" />)}
          {field('KRA PIN', <input className="form-control" value={c.kra_pin ?? ''} onChange={e => set('kra_pin', e.target.value.toUpperCase())} />)}
          {field('ID / passport no.', <input className="form-control" value={c.id_number ?? ''} onChange={e => set('id_number', e.target.value)} />)}
          {field('Email', <input className="form-control" type="email" value={c.email ?? ''} onChange={e => set('email', e.target.value)} />)}
          {field('Phone', <input className="form-control" value={c.phone ?? ''} onChange={e => set('phone', e.target.value)} />)}
          {field('Residency', (
            <select className="form-control" value={c.residency ?? 'resident'} onChange={e => setTax(e.target.value as Residency, c.service_type ?? 'professional')}>
              <option value="resident">Resident in Kenya</option><option value="non_resident">Non-resident</option>
            </select>))}
          {field('Type of fee', (
            <select className="form-control" value={c.service_type ?? 'professional'} onChange={e => setTax(c.residency ?? 'resident', e.target.value as ServiceType)}>
              {Object.entries(SERVICE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>))}
          {field('WHT rate (%)', <input className="form-control" type="number" min={0} max={100} step="0.01" value={rate} onChange={e => setRate(e.target.value)} />)}
          {field('Monthly fee excl. VAT (KES)', <input className="form-control" type="number" min={0} step="0.01" value={c.monthly_fee ?? ''} onChange={e => set('monthly_fee', e.target.value === '' ? null : Number(e.target.value))} />)}
          {field('Contract start', <input className="form-control" type="date" value={c.contract_start ?? ''} onChange={e => set('contract_start', e.target.value || null)} />)}
          {field('Contract end', <input className="form-control" type="date" value={c.contract_end ?? ''} onChange={e => set('contract_end', e.target.value || null)} />)}
          {field('Bank', <input className="form-control" value={c.bank_name ?? ''} onChange={e => set('bank_name', e.target.value)} />)}
          {field('Branch', <input className="form-control" value={c.bank_branch ?? ''} onChange={e => set('bank_branch', e.target.value)} />)}
          {field('Account number', <input className="form-control" value={c.bank_account_number ?? ''} onChange={e => set('bank_account_number', e.target.value)} />)}
        </div>
        <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.9rem', cursor: 'pointer' }}>
          <input type="checkbox" checked={c.is_active ?? true} onChange={e => set('is_active', e.target.checked)} /> Active
        </label>
        <p style={{ fontSize: '0.78rem', color: '#64748b', margin: '0.5rem 0 0' }}>
          A non-resident may get a lower rate under a tax treaty — change the rate if so. If this person also has a staff
          login, it is taken off payroll automatically once linked.
        </p>
        {err && <div className="error-message" style={{ marginTop: '0.75rem' }}>{err}</div>}
        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button className="btn btn-outline" onClick={onClose} disabled={saving}>Cancel</button>
          <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}
