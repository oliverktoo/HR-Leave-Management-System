import { errorMessage } from '../../utils/errorMessage';
import { useState, useEffect, useCallback, type CSSProperties } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  getPayrollRunById,
  getPayrollLines,
  computeAndSaveRun,
  advancePayrollRunStatus,
  getRemittances,
  markRemittanceDone,
  createRevision,
  returnRunToDraft,
  saveVariablePayForLine,
  generateBankFile,
  setPayslipsReleased,
  downloadCSV,
  payrollRunCsv,
  openPayslip,
  PayrollRun,
  PayrollLine,
  PayrollRemittance,
  VariablePayInput,
  formatKES,
  monthName,
  ApprovalAction,
  getRunExclusions,
  restorePayrollEmployee,
  type RunExclusion,
} from '../../services/payrollService';
import { RemoveLineModal } from './RemoveLineModal';
import { downloadCsvAsExcel } from '../../services/excelExport';
import { AttendanceModal } from './AttendanceModal';
import { FloatingScrollX } from '../FloatingScrollX';
import { useAuth } from '../../hooks/useAuth';
import { AdminSidebar } from '../admin/AdminSidebar';
import NotificationBell from '../notifications/NotificationBell';
import { ArrearsModal } from './ArrearsModal';
import { FinalDuesModal } from './FinalDuesModal';

// ─── Status flow ───────────────────────────────────────────────────────────────

const STATUS_FLOW: Record<string, { next: ApprovalAction; nextLabel: string; reject?: ApprovalAction; rejectLabel?: string } | null> = {
  draft:           { next: 'submit',          nextLabel: 'Submit for HR Review' },
  pending_hr:      { next: 'approve_hr',      nextLabel: 'Approve (HR)',      reject: 'reject_hr',      rejectLabel: 'Reject (HR)' },
  pending_finance: { next: 'approve_finance', nextLabel: 'Approve (Finance)', reject: 'reject_finance', rejectLabel: 'Reject (Finance)' },
  pending_ceo:     { next: 'approve_ceo',     nextLabel: 'Approve (CEO)',     reject: 'reject_ceo',     rejectLabel: 'Reject (CEO)' },
  approved:        { next: 'mark_paid',       nextLabel: 'Mark as Paid' },
};

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  draft:           { label: 'Draft',           color: '#94a3b8' },
  pending_hr:      { label: 'Pending HR',      color: '#f59e0b' },
  pending_finance: { label: 'Pending Finance', color: '#3b82f6' },
  pending_ceo:     { label: 'Pending CEO',     color: '#8b5cf6' },
  approved:        { label: 'Approved',        color: '#10b981' },
  rejected:        { label: 'Rejected',        color: '#ef4444' },
  paid:            { label: 'Paid',            color: '#059669' },
  superseded:      { label: 'Superseded',      color: '#6b7280' },
};

const REMITTANCE_LABELS: Record<string, string> = {
  paye:         'PAYE (KRA iTax)',
  nssf:         'NSSF',
  shif:         'SHIF/SHA',
  housing_levy: 'Housing Levy',
};

// ─── Variable pay edit modal ───────────────────────────────────────────────────

interface VarPayModalProps {
  line: PayrollLine;
  onSave: (lineId: string, vp: Partial<VariablePayInput>) => Promise<void>;
  onClose: () => void;
}

function VariablePayModal({ line, onSave, onClose }: VarPayModalProps) {
  const [overtimeHours,  setOvertimeHours]  = useState(line.overtime_hours  || 0);
  const [overtimeAmount, setOvertimeAmount] = useState(line.overtime_amount || 0);
  const [bonus,          setBonus]          = useState(line.bonus_amount    || 0);
  const [acting,         setActing]         = useState(line.acting_allowance || 0);
  const [perDiem,        setPerDiem]        = useState(line.per_diem_amount || 0);
  const [perDiemDays,    setPerDiemDays]    = useState(line.per_diem_days   || 0);
  const [bik,            setBik]            = useState(line.benefits_in_kind || 0);
  const [courtAmount,    setCourtAmount]    = useState(line.court_deduction_amount || 0);
  const [courtRef,       setCourtRef]       = useState(line.court_deduction_ref   || '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const name = line.profile ? `${line.profile.first_name} ${line.profile.last_name}` : line.employee_id || '';

  async function handleSave() {
    setSaving(true);
    setErr('');
    try {
      await onSave(line.id, {
        overtime_hours:       overtimeHours,
        overtime_amount:      overtimeAmount,
        bonus_amount:         bonus,
        acting_allowance:     acting,
        per_diem_amount:      perDiem,
        per_diem_days:        perDiemDays,
        benefits_in_kind:     bik,
        court_deduction_amount: courtAmount,
        court_deduction_ref:  courtRef,
      });
      onClose();
    } catch (e: unknown) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 500 }}>
        <h3 className="modal-title">Variable Pay — {name}</h3>
        <p style={{ color: '#64748b', fontSize: '0.85rem', marginBottom: '1rem' }}>
          SOP 6.2: Enter overtime, bonuses, allowances and court deductions for this period.
          These are applied on top of basic salary and fixed allowances.
        </p>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
          <div className="form-group">
            <label className="form-label">Overtime Hours</label>
            <input type="number" className="form-control" min={0} step={0.5}
              value={overtimeHours} onChange={e => setOvertimeHours(Number(e.target.value))} />
          </div>
          <div className="form-group">
            <label className="form-label">Overtime Amount (KES)</label>
            <input type="number" className="form-control" min={0}
              value={overtimeAmount} onChange={e => setOvertimeAmount(Number(e.target.value))} />
          </div>
          <div className="form-group">
            <label className="form-label">Performance Bonus (KES)</label>
            <input type="number" className="form-control" min={0}
              value={bonus} onChange={e => setBonus(Number(e.target.value))} />
          </div>
          <div className="form-group">
            <label className="form-label">Acting Allowance (KES)</label>
            <input type="number" className="form-control" min={0}
              value={acting} onChange={e => setActing(Number(e.target.value))} />
          </div>
          <div className="form-group">
            <label className="form-label">Per Diem (KES)</label>
            <input type="number" className="form-control" min={0}
              value={perDiem} onChange={e => setPerDiem(Number(e.target.value))} />
          </div>
          <div className="form-group">
            <label className="form-label">Days on official duty away</label>
            <input type="number" className="form-control" min={0} step={0.5}
              value={perDiemDays} onChange={e => setPerDiemDays(Number(e.target.value))}
              title="Days away from the usual place of work on official duty. Per diem up to the daily limit × these days is tax-free." />
          </div>
          <div className="form-group" style={{ gridColumn: '1 / -1' }}>
            <label className="form-label">Benefits in Kind (KES)</label>
            <input type="number" className="form-control" min={0}
              value={bik} onChange={e => setBik(Number(e.target.value))}
              title="Non-cash benefits (company car, housing, etc.). Tax-free when within the annual exemption; otherwise added to taxable income." />
          </div>
        </div>
        {perDiem > 0 && perDiemDays === 0 && (
          <div style={{ fontSize: '0.8rem', color: '#b45309', marginTop: 4 }}>
            No travel days entered — the whole per diem will be taxed as pay. Enter the days away on official duty for the tax-free part to apply.
          </div>
        )}

        <div style={{ borderTop: '1px solid #e2e8f0', marginTop: '0.75rem', paddingTop: '0.75rem' }}>
          <p style={{ fontSize: '0.8rem', color: '#64748b', marginBottom: '0.5rem' }}>Court-ordered deduction (if any)</p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
            <div className="form-group">
              <label className="form-label">Court Deduction (KES)</label>
              <input type="number" className="form-control" min={0}
                value={courtAmount} onChange={e => setCourtAmount(Number(e.target.value))} />
            </div>
            <div className="form-group">
              <label className="form-label">Court Order Ref.</label>
              <input type="text" className="form-control" placeholder="e.g. CMCC 123/2025"
                value={courtRef} onChange={e => setCourtRef(e.target.value)} />
            </div>
          </div>
        </div>

        {err && <div className="error-message" style={{ marginTop: '0.5rem' }}>{err}</div>}

        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button className="btn btn-outline" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving ? 'Saving…' : 'Save & Recompute'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Remittance mark-done modal ────────────────────────────────────────────────

interface RemittanceModalProps {
  remittance: PayrollRemittance;
  onSave: (id: string, ref: string, notes: string) => Promise<void>;
  onClose: () => void;
}

function RemittanceModal({ remittance, onSave, onClose }: RemittanceModalProps) {
  const [ref,   setRef]   = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  async function handleSave() {
    if (!ref.trim()) { setErr('Reference number is required'); return; }
    setSaving(true);
    setErr('');
    try {
      await onSave(remittance.id, ref.trim(), notes);
      onClose();
    } catch (e: unknown) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 420 }}>
        <h3 className="modal-title">Mark Remitted — {REMITTANCE_LABELS[remittance.remittance_type]}</h3>
        <p style={{ color: '#64748b', fontSize: '0.85rem', marginBottom: '1rem' }}>
          Amount: <strong>{formatKES(remittance.amount)}</strong> &nbsp;|&nbsp; Due: {remittance.due_date}
        </p>
        <div className="form-group">
          <label className="form-label">Portal / iTax Reference Number *</label>
          <input type="text" className="form-control" placeholder="e.g. PRN12345678"
            value={ref} onChange={e => setRef(e.target.value)} />
        </div>
        <div className="form-group" style={{ marginTop: '0.75rem' }}>
          <label className="form-label">Notes (optional)</label>
          <textarea className="form-control" rows={2}
            value={notes} onChange={e => setNotes(e.target.value)} />
        </div>
        {err && <div className="error-message">{err}</div>}
        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button className="btn btn-outline" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving ? 'Saving…' : 'Confirm Remittance'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Revision modal ────────────────────────────────────────────────────────────

interface RevisionModalProps {
  onConfirm: (notes: string) => Promise<void>;
  onClose: () => void;
}

function RevisionModal({ onConfirm, onClose }: RevisionModalProps) {
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  async function handleConfirm() {
    if (!notes.trim()) { setErr('Please describe what was corrected'); return; }
    setSaving(true);
    setErr('');
    try {
      await onConfirm(notes.trim());
    } catch (e: unknown) {
      setErr(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 420 }}>
        <h3 className="modal-title">Create Revised Run</h3>
        <p style={{ color: '#64748b', fontSize: '0.85rem', marginBottom: '1rem' }}>
          A new draft will be created with the same period. The rejected run will be marked superseded.
          Variable pay must be re-entered on the new draft.
        </p>
        <div className="form-group">
          <label className="form-label">Revision notes — what was corrected? *</label>
          <textarea className="form-control" rows={3}
            value={notes} onChange={e => setNotes(e.target.value)}
            placeholder="e.g. Corrected overtime for 3 staff; updated acting allowance for HOD" />
        </div>
        {err && <div className="error-message">{err}</div>}
        <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', marginTop: '1rem' }}>
          <button className="btn btn-outline" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={handleConfirm} disabled={saving}>
            {saving ? 'Creating…' : 'Create Revision'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Main component ────────────────────────────────────────────────────────────

/** Money columns: right-aligned, fixed-width digits so amounts line up. */
const NUM_CELL: CSSProperties = { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };

export function PayrollRunDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { profile } = useAuth();

  const [run,          setRun]          = useState<PayrollRun | null>(null);
  const [lines,        setLines]        = useState<PayrollLine[]>([]);
  const [remittances,  setRemittances]  = useState<PayrollRemittance[]>([]);
  const [loading,      setLoading]      = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [error,        setError]        = useState('');
  const [comments,     setComments]     = useState('');
  const [search,       setSearch]       = useState('');

  // Modals
  const [confirmAction,    setConfirmAction]    = useState<ApprovalAction | null>(null);
  const [editVarPayLine,   setEditVarPayLine]   = useState<PayrollLine | null>(null);
  const [arrearsLine,      setArrearsLine]      = useState<PayrollLine | null>(null);
  const [finalDuesLine,    setFinalDuesLine]    = useState<PayrollLine | null>(null);
  const [removeLine,       setRemoveLine]       = useState<PayrollLine | null>(null);
  const [attendanceLine,   setAttendanceLine]   = useState<PayrollLine | null>(null);
  const [exclusions,       setExclusions]       = useState<RunExclusion[]>([]);
  const [markRemittance,   setMarkRemittance]   = useState<PayrollRemittance | null>(null);
  const [showRevisionModal, setShowRevisionModal] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    try {
      const [r, ls] = await Promise.all([getPayrollRunById(id), getPayrollLines(id)]);
      setRun(r);
      setLines(ls);
      setExclusions(await getRunExclusions(id));
      if (r && ['approved', 'paid'].includes(r.status)) {
        const rems = await getRemittances(id);
        setRemittances(rems);
      }
    } catch (e: unknown) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  // ─── Actions ────────────────────────────────────────────────────────────────

  async function handleRecompute() {
    if (!id) return;
    setActionLoading(true);
    try { await computeAndSaveRun(id); await load(); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setActionLoading(false); }
  }

  async function handleRestore(ex: RunExclusion) {
    if (!id) return;
    if (!window.confirm(`Add ${ex.name} back to this run? Their pay is recomputed for the month.`)) return;
    setActionLoading(true);
    setError('');
    try { await restorePayrollEmployee(id, ex.user_id); await load(); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setActionLoading(false); }
  }

  async function handleAction(action: ApprovalAction) {
    if (!id) return;
    setActionLoading(true);
    setError('');
    try {
      const updated = await advancePayrollRunStatus(id, action, comments || undefined);
      setRun(updated);
      setConfirmAction(null);
      setComments('');
      if (['approved', 'paid'].includes(updated.status)) {
        const rems = await getRemittances(id);
        setRemittances(rems);
      }
    } catch (e: unknown) { setError(errorMessage(e)); }
    finally { setActionLoading(false); }
  }

  async function handleSaveVariablePay(lineId: string, vp: Partial<VariablePayInput>) {
    await saveVariablePayForLine(lineId, vp);
    await load();
  }

  async function handleMarkRemittance(remId: string, ref: string, notes: string) {
    await markRemittanceDone(remId, ref, notes);
    if (id) {
      const rems = await getRemittances(id);
      setRemittances(rems);
    }
  }

  async function handleCreateRevision(notes: string) {
    if (!id) return;
    const newRun = await createRevision(id, notes);
    navigate(`/payroll/runs/${newRun.id}`);
  }

  async function handleSetPayslipsReleased(release: boolean) {
    if (!id || !run) return;
    const period = `${monthName(run.pay_period_month)} ${run.pay_period_year}`;
    const ok = window.confirm(release
      ? `Release ${period} payslips? Every employee on this run will be able to view their payslip and will get a notification.`
      : `Withdraw ${period} payslips? Employees will no longer be able to view them until you release again.`);
    if (!ok) return;
    setActionLoading(true);
    setError('');
    try { setRun(await setPayslipsReleased(id, release)); }
    catch (e: unknown) { setError(errorMessage(e)); }
    finally { setActionLoading(false); }
  }

  function handleDownloadRun(fmt: 'csv' | 'xlsx' = 'csv') {
    if (!run) return;
    const stamp = `${run.pay_period_year}_${String(run.pay_period_month).padStart(2, '0')}`;
    const tag = run.status === 'draft' ? '_DRAFT' : `_${run.status}`;
    const csv = payrollRunCsv(lines, run), name = `FKF_Payroll_${stamp}${tag}.csv`;
    if (fmt === 'xlsx') downloadCsvAsExcel(csv, name, 'Payroll');
    else downloadCSV(csv, name);
  }

  function handleDownloadBankFile(fmt: 'csv' | 'xlsx' = 'csv') {
    if (!run) return;
    const csv = generateBankFile(lines, `${monthName(run.pay_period_month)} ${run.pay_period_year}`);
    const name = `FKF_Payroll_${run.pay_period_year}_${String(run.pay_period_month).padStart(2, '0')}_bank.csv`;
    if (fmt === 'xlsx') downloadCsvAsExcel(csv, name, 'Bank payments');
    else downloadCSV(csv, name);
  }

  // ─── Derived state ───────────────────────────────────────────────────────────

  if (loading) return <div className="loading-spinner">Loading run…</div>;
  if (error && !run) return <div className="error-message">{error}</div>;
  if (!run) return null;

  const st      = STATUS_LABELS[run.status] ?? { label: run.status, color: '#94a3b8' };
  const flow    = STATUS_FLOW[run.status];
  const role    = profile?.role ?? '';
  const canAct  = role === 'hr_admin' || role === 'super_admin' || role === 'finance' || role === 'ceo';
  const isDraft = run.status === 'draft';
  const isApprovedOrPaid = ['approved', 'paid'].includes(run.status);
  const isHrAdmin = ['hr_admin', 'super_admin'].includes(role) ||
    ['hr_admin', 'super_admin'].includes((profile as { secondary_role?: string } | null)?.secondary_role ?? '');
  const payslipsReleasedAt = run.payslips_distributed_at ? new Date(run.payslips_distributed_at) : null;

  const filtered = lines.filter(l => {
    if (!search) return true;
    const name = `${l.profile?.first_name ?? ''} ${l.profile?.last_name ?? ''}`.toLowerCase();
    return name.includes(search.toLowerCase()) || (l.employee_id ?? '').toLowerCase().includes(search.toLowerCase());
  });

  const hasVariablePay = lines.some(l =>
    (l.overtime_amount || 0) > 0 || (l.bonus_amount || 0) > 0 ||
    (l.acting_allowance || 0) > 0 || (l.per_diem_amount || 0) > 0
  );

  const hasAttendance = lines.some(l => l.att_tracked != null);
  const flaggedLines = lines.filter(l => (Number(l.att_unexplained_days) || 0) > 0);

  const today = new Date().toISOString().split('T')[0];
  const pendingRemittances  = remittances.filter(r => r.status !== 'remitted');
  const remittedRemittances = remittances.filter(r => r.status === 'remitted');

  return (
    <div className="admin-layout">
      <AdminSidebar />
      <div className="admin-main" style={{ padding: '2rem' }}>

        {/* ── Header ── */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: '1.5rem', flexWrap: 'wrap', gap: '0.75rem' }}>
          <div>
            <button className="btn btn-sm btn-outline" onClick={() => navigate('/payroll/dashboard')} style={{ marginBottom: '0.5rem' }}>
              ← Back
            </button>
            <h1 style={{ margin: '0 0 0.35rem' }}>
              {monthName(run.pay_period_month)} {run.pay_period_year} Payroll
              {run.revision_number > 1 && (
                <span style={{ marginLeft: 8, fontSize: '0.8rem', background: '#fef3c7', color: '#92400e', padding: '2px 8px', borderRadius: 4 }}>
                  Rev {run.revision_number}
                </span>
              )}
            </h1>
            <span className="status-badge" style={{ background: st.color + '22', color: st.color, border: `1px solid ${st.color}44` }}>
              {st.label}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
            {/* Recompute (draft only) */}
            {isDraft && canAct && (
              <button className="btn btn-outline" onClick={handleRecompute} disabled={actionLoading}>
                {actionLoading ? 'Computing…' : '↻ Recompute'}
              </button>
            )}

            {/* Whole run as a spreadsheet — any status, drafts included */}
            {canAct && lines.length > 0 && (
              <>
              <button className="btn btn-outline" onClick={() => handleDownloadRun('xlsx')}
                title="Every employee's earnings and deductions, with totals — Excel file, amounts to the cent">
                ⬇ Download{isDraft ? ' draft' : ''} (Excel)
              </button>
              <button className="btn btn-outline" onClick={() => handleDownloadRun('csv')} title="The same as CSV">CSV</button>
              </>
            )}

            {/* Bank file download (approved / paid) */}
            {isApprovedOrPaid && (
              <>
              <button className="btn btn-outline" onClick={() => handleDownloadBankFile('csv')}
                title="For uploading to the bank. Upload it as it is — opening and re-saving it in Excel drops the cents">
                ⬇ Bank File (CSV)
              </button>
              <button className="btn btn-outline" onClick={() => handleDownloadBankFile('xlsx')} title="To view or check, with amounts to the cent">Excel</button>
              </>
            )}

            {/* Back to draft, keeping everything (not yet approved) */}
            {isHrAdmin && ['pending_hr', 'pending_finance', 'pending_ceo', 'rejected'].includes(run.status) && (
              <button className="btn btn-outline" disabled={actionLoading}
                title="Return this run to draft to correct and recompute it. Everything entered on it is kept; approvals start again."
                onClick={async () => {
                  const reason = window.prompt('Why is this run going back to draft? (Finance and the CEO will be told)', '');
                  if (reason === null) return;
                  setActionLoading(true);
                  setError('');
                  try { await returnRunToDraft(run.id, reason); await load(); }
                  catch (e: unknown) { setError(errorMessage(e)); }
                  finally { setActionLoading(false); }
                }}>
                ↩ Back to draft
              </button>
            )}

            {/* Create revision (rejected) */}
            {run.status === 'rejected' && canAct && (
              <button className="btn btn-outline" style={{ color: '#f59e0b', borderColor: '#f59e0b' }}
                onClick={() => setShowRevisionModal(true)}>
                ↩ Create Revision
              </button>
            )}

            {/* Approval / rejection */}
            {flow && canAct && (
              <button className="btn btn-primary" onClick={() => setConfirmAction(flow.next)} disabled={actionLoading}>
                {flow.nextLabel}
              </button>
            )}
            {flow?.reject && canAct && flow.rejectLabel && (
              <button className="btn btn-outline" style={{ color: '#ef4444', borderColor: '#ef4444' }}
                onClick={() => setConfirmAction(flow.reject!)} disabled={actionLoading}>
                {flow.rejectLabel}
              </button>
            )}

            <NotificationBell />
          </div>
        </div>

        {error && <div className="error-message" style={{ marginBottom: '1rem' }}>{error}</div>}

        {/* ── Payslip release (approved / paid) ── */}
        {isApprovedOrPaid && (
          <div style={{
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap',
            background: payslipsReleasedAt ? '#ecfdf5' : '#fffbeb',
            border: `1px solid ${payslipsReleasedAt ? '#a7f3d0' : '#fde68a'}`,
            borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1.25rem', fontSize: '0.875rem',
          }}>
            <div style={{ color: payslipsReleasedAt ? '#065f46' : '#92400e' }}>
              {payslipsReleasedAt
                ? <><strong>Payslips released</strong> on {payslipsReleasedAt.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })} — staff can view them under My Payslips.</>
                : <><strong>Payslips not yet released</strong> — staff cannot see this month's payslips until you release them.</>}
            </div>
            {isHrAdmin && (
              payslipsReleasedAt ? (
                <button className="btn btn-sm btn-outline" onClick={() => handleSetPayslipsReleased(false)} disabled={actionLoading}>
                  Withdraw payslips
                </button>
              ) : (
                <button className="btn btn-sm btn-primary" onClick={() => handleSetPayslipsReleased(true)} disabled={actionLoading}>
                  📨 Release payslips to staff
                </button>
              )
            )}
          </div>
        )}

        {/* ── Totals summary ── */}
        {/* Own layout (not the shared .stat-card, which lays label and value side by side) */}
        <div style={{
          // wide enough for "Ksh 99,999,999.00" — cards wrap to a new row rather than cut amounts
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))',
          gap: '0.75rem', marginBottom: '1.5rem',
        }}>
          {[
            { label: 'Employees',          value: String(lines.length) },
            { label: 'Gross pay',          value: run.total_gross                 ? formatKES(run.total_gross)                 : '—' },
            { label: 'PAYE',               value: run.total_paye                  ? formatKES(run.total_paye)                  : '—' },
            { label: 'NSSF (employee)',    value: run.total_nssf_employee         ? formatKES(run.total_nssf_employee)         : '—' },
            { label: 'SHA / SHIF',         value: run.total_sha                   ? formatKES(run.total_sha)                   : '—' },
            { label: 'Housing Levy',       value: run.total_housing_levy_employee ? formatKES(run.total_housing_levy_employee) : '—' },
            { label: 'Net pay',            value: run.total_net                   ? formatKES(run.total_net)                   : '—', strong: true },
          ].map(s => (
            <div key={s.label} style={{
              background: s.strong ? '#ecfdf5' : '#fff',
              border: `1px solid ${s.strong ? '#a7f3d0' : '#e5e7eb'}`,
              borderRadius: 10, padding: '0.85rem 1rem', minWidth: 0,
            }}>
              <div style={{ fontSize: '0.72rem', fontWeight: 600, letterSpacing: '0.04em', textTransform: 'uppercase', color: s.strong ? '#047857' : '#64748b' }}>
                {s.label}
              </div>
              <div style={{
                marginTop: 4, fontSize: '1.15rem', fontWeight: 700, color: s.strong ? '#065f46' : '#0f172a',
                fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere',
              }}>
                {s.value}
              </div>
            </div>
          ))}
        </div>

        {/* ── Variable pay hint (draft mode) ── */}
        {isDraft && (
          <div style={{ background: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1.25rem', fontSize: '0.85rem', color: '#1e40af' }}>
            <strong>SOP Day 24 — Data Input:</strong> Click <em>Edit Variable Pay</em> on any employee row to enter overtime, bonuses, acting allowances, per diems or court deductions.
            These are applied on top of fixed salary. When done, submit for HR Review.
          </div>
        )}

        {/* ── Unexplained absences to review (draft mode) ── */}
        {isDraft && flaggedLines.length > 0 && (
          <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '0.75rem 1rem', marginBottom: '1.25rem', fontSize: '0.85rem', color: '#92400e' }}>
            <strong>Attendance:</strong> {flaggedLines.length} employee{flaggedLines.length === 1 ? ' has' : 's have'} scheduled
            working days with no clock-in, leave or OOO. Click the amber attendance figure on each line to review.
            Pay only changes if you mark days unpaid.
          </div>
        )}

        {/* ── Employee payroll lines ── */}
        <div className="card" style={{ marginBottom: '1.5rem' }}>
          <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
            <h2 className="card-title" style={{ flex: 1 }}>Employee Lines ({lines.length})</h2>
            <input className="form-control" style={{ maxWidth: 240 }} placeholder="Search employee…"
              value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <FloatingScrollX>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Employee</th>
                  {hasAttendance && <th style={{ whiteSpace: 'nowrap' }} title="Days present / scheduled · hours clocked">Attendance</th>}
                  <th style={NUM_CELL}>Basic</th>
                  {hasVariablePay && <th style={NUM_CELL}>Variable</th>}
                  <th style={NUM_CELL}>Gross</th>
                  <th style={NUM_CELL}>NSSF</th>
                  <th style={NUM_CELL}>SHA</th>
                  <th style={NUM_CELL}>Housing</th>
                  <th style={NUM_CELL}>PAYE</th>
                  <th style={NUM_CELL}>Net Pay</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 && (
                  <tr><td colSpan={11} style={{ textAlign: 'center', color: '#94a3b8' }}>No employees found</td></tr>
                )}
                {filtered.map(line => {
                  const variableTotal = (line.overtime_amount || 0) + (line.bonus_amount || 0) +
                    (line.acting_allowance || 0) + (line.per_diem_amount || 0);
                  return (
                    <tr key={line.id} style={line.is_override ? { background: 'var(--warning-bg, #fef3c7)' } : undefined}>
                      <td>
                        <div>
                          <strong>{line.profile?.first_name} {line.profile?.last_name}</strong>
                          {line.is_override && <span style={{ marginLeft: 6, fontSize: '0.7rem', color: '#f59e0b' }}>✎ Override</span>}
                        </div>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{line.employee_id}</div>
                        {line.profile && (line.profile.payroll_active === false || line.profile.is_active === false) && (
                          <div style={{ fontSize: '0.7rem', color: '#dc2626' }}
                            title="This employee is no longer on payroll (or their account is deactivated). Remove them unless this is their final month.">
                            ⚠ {line.profile.is_active === false ? 'Account deactivated' : 'Payroll switched off'}
                          </div>
                        )}
                        {(line.leave_days > 0 || line.ooo_days > 0) && (
                          <div style={{ fontSize: '0.7rem', color: '#f59e0b' }}>
                            {line.leave_days > 0 && `${line.leave_days}d leave `}
                            {line.ooo_days > 0 && `${line.ooo_days}d unpaid away`}
                          </div>
                        )}
                      </td>
                      {hasAttendance && (
                        <td style={{ whiteSpace: 'nowrap', fontSize: '0.8rem' }}>
                          {line.att_tracked == null ? <span style={{ color: '#94a3b8' }}>—</span>
                            : !line.att_tracked ? <span style={{ color: '#94a3b8' }} title="This employee does not clock in">Not tracked</span>
                            : (
                              <button type="button" onClick={() => setAttendanceLine(line)}
                                title="View attendance"
                                style={{
                                  background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left',
                                  color: (Number(line.att_unexplained_days) || 0) > 0 ? '#b45309' : '#334155',
                                  fontVariantNumeric: 'tabular-nums',
                                }}>
                                {Number(line.att_present_days) || 0}/{Number(line.att_scheduled_days) || 0} d · {Math.round((Number(line.att_hours_clocked) || 0) * 10) / 10} h
                                {(Number(line.att_unexplained_days) || 0) > 0 && (
                                  <div style={{ fontWeight: 600 }}>
                                    ⚠ {Number(line.att_unexplained_days)} unexplained
                                    {(Number(line.att_unpaid_days) || 0) > 0 && ` · ${Number(line.att_unpaid_days)} unpaid`}
                                  </div>
                                )}
                              </button>
                            )}
                          {(Number(line.pre_hire_days) || 0) > 0 && (
                            <div style={{ color: '#64748b' }}>Joined mid-month: {Number(line.pre_hire_days)} d unpaid</div>
                          )}
                        </td>
                      )}
                      <td style={NUM_CELL}>{formatKES(line.basic_salary)}</td>
                      {hasVariablePay && (
                        <td style={{ ...NUM_CELL, color: variableTotal > 0 ? '#059669' : '#94a3b8', fontSize: '0.85rem' }}>
                          {variableTotal > 0 ? `+${formatKES(variableTotal)}` : '—'}
                        </td>
                      )}
                      <td style={NUM_CELL}>{formatKES(line.gross_pay)}</td>
                      <td style={NUM_CELL}>{formatKES(line.nssf_tier1 + line.nssf_tier2)}</td>
                      <td style={NUM_CELL}>{formatKES(line.sha_amount)}</td>
                      <td style={NUM_CELL}>{formatKES(line.housing_levy_employee)}</td>
                      <td style={NUM_CELL}>{formatKES(line.paye_amount)}</td>
                      <td style={NUM_CELL}><strong>{formatKES(line.net_pay)}</strong></td>
                      <td>
                        <div style={{ display: 'flex', gap: '0.4rem' }}>
                          {isDraft && (
                            <button className="btn btn-sm btn-outline" onClick={() => setEditVarPayLine(line)}>
                              Variable Pay
                            </button>
                          )}
                          {isDraft && isHrAdmin && (
                            <button className="btn btn-sm btn-outline" onClick={() => setArrearsLine(line)}
                              title="Back pay for earlier months">
                              Arrears{(line.arrears_amount || 0) > 0 ? ' ✓' : ''}
                            </button>
                          )}
                          {isDraft && isHrAdmin && (
                            <button className="btn btn-sm btn-outline" onClick={() => setFinalDuesLine(line)}
                              title="Leaver's final pay: leave, notice, severance, gratuity">
                              Final dues{((line.leave_pay || 0) + (line.notice_pay || 0) + (line.severance_pay || 0)
                                + (line.gratuity_amount || 0) + (line.compensation_amount || 0)) > 0 ? ' ✓' : ''}
                            </button>
                          )}
                          <button className="btn btn-sm btn-outline"
                            onClick={() => openPayslip(line, run)}
                            title="View payslip">
                            Payslip
                          </button>
                          {isDraft && isHrAdmin && (
                            <button className="btn btn-sm btn-outline" style={{ color: '#dc2626', borderColor: '#fecaca' }}
                              onClick={() => setRemoveLine(line)} title="Remove this employee from the run">
                              Remove
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </FloatingScrollX>
        </div>

        {/* ── Employees removed from this run ── */}
        {exclusions.length > 0 && (
          <div className="card" style={{ marginBottom: '1.5rem' }}>
            <div className="card-header">
              <h2 className="card-title">Removed from this run ({exclusions.length})</h2>
            </div>
            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr><th>Employee</th><th>Reason</th><th>Removed</th><th></th></tr>
                </thead>
                <tbody>
                  {exclusions.map(ex => (
                    <tr key={ex.user_id}>
                      <td>
                        <strong>{ex.name}</strong>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{ex.employee_id}</div>
                        {!ex.payroll_active && <div style={{ fontSize: '0.7rem', color: '#dc2626' }}>Payroll switched off</div>}
                      </td>
                      <td style={{ fontSize: '0.85rem' }}>{ex.reason}</td>
                      <td style={{ fontSize: '0.8rem', color: '#64748b', whiteSpace: 'nowrap' }}>
                        {new Date(ex.excluded_at).toLocaleDateString('en-KE', { dateStyle: 'medium' })}
                      </td>
                      <td>
                        {isDraft && isHrAdmin && (
                          <button className="btn btn-sm btn-outline" onClick={() => handleRestore(ex)}
                            disabled={actionLoading || !ex.payroll_active}
                            title={ex.payroll_active ? 'Add back to this run'
                              : 'Turn payroll back on in Employee Payroll Profiles first'}>
                            Add back
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* ── Remittance tracking (approved / paid) ── */}
        {isApprovedOrPaid && remittances.length > 0 && (
          <div className="card" style={{ marginBottom: '1.5rem' }}>
            <div className="card-header">
              <h2 className="card-title">Statutory Remittances</h2>
              <p style={{ fontSize: '0.8rem', color: '#64748b', margin: '0.25rem 0 0' }}>
                SOP Step 6: All statutory deductions must be remitted by the 9th of the following month.
              </p>
            </div>
            <div style={{ padding: '0 1rem 1rem' }}>
              {pendingRemittances.length > 0 && (
                <>
                  <h4 style={{ fontSize: '0.85rem', color: '#64748b', margin: '1rem 0 0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Pending</h4>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px,1fr))', gap: '0.75rem' }}>
                    {pendingRemittances.map(r => {
                      const isOverdue = r.due_date < today;
                      return (
                        <div key={r.id} style={{
                          border: `1px solid ${isOverdue ? '#fca5a5' : '#e2e8f0'}`,
                          borderRadius: 8,
                          padding: '0.875rem',
                          background: isOverdue ? '#fff1f2' : '#fff',
                        }}>
                          <div style={{ fontWeight: 600, marginBottom: 4 }}>{REMITTANCE_LABELS[r.remittance_type]}</div>
                          <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#1e293b', marginBottom: 4 }}>{formatKES(r.amount)}</div>
                          <div style={{ fontSize: '0.75rem', color: isOverdue ? '#dc2626' : '#64748b' }}>
                            Due: {r.due_date} {isOverdue && '⚠ OVERDUE'}
                          </div>
                          {(role === 'finance' || role === 'hr_admin' || role === 'super_admin') && (
                            <button className="btn btn-sm btn-primary" style={{ marginTop: '0.5rem', width: '100%' }}
                              onClick={() => setMarkRemittance(r)}>
                              Mark as Remitted
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {remittedRemittances.length > 0 && (
                <>
                  <h4 style={{ fontSize: '0.85rem', color: '#64748b', margin: '1rem 0 0.5rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Remitted</h4>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px,1fr))', gap: '0.75rem' }}>
                    {remittedRemittances.map(r => (
                      <div key={r.id} style={{ border: '1px solid #bbf7d0', borderRadius: 8, padding: '0.875rem', background: '#f0fdf4' }}>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>{REMITTANCE_LABELS[r.remittance_type]}</div>
                        <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#166534', marginBottom: 4 }}>{formatKES(r.amount)}</div>
                        <div style={{ fontSize: '0.75rem', color: '#16a34a' }}>✓ Remitted {r.remitted_at ? new Date(r.remitted_at).toLocaleDateString('en-KE') : ''}</div>
                        {r.reference_number && (
                          <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Ref: {r.reference_number}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* ── Employer cost summary ── */}
        {run.total_nssf_employer && (
          <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: '0.875rem 1rem', marginBottom: '1.5rem', fontSize: '0.85rem' }}>
            <strong>Employer Contributions (not deducted from employees):</strong>&nbsp;
            NSSF Employer: {run.total_nssf_employer ? formatKES(run.total_nssf_employer) : '—'}&nbsp;|&nbsp;
            Housing Levy Employer: {run.total_housing_levy_employer ? formatKES(run.total_housing_levy_employer) : '—'}
          </div>
        )}

      </div>

      {/* ── Variable pay edit modal ── */}
      {editVarPayLine && (
        <VariablePayModal
          line={editVarPayLine}
          onSave={handleSaveVariablePay}
          onClose={() => setEditVarPayLine(null)}
        />
      )}

      {arrearsLine && (
        <ArrearsModal
          line={arrearsLine}
          onSaved={load}
          onClose={() => setArrearsLine(null)}
        />
      )}

      {finalDuesLine && (
        <FinalDuesModal
          line={finalDuesLine}
          onSaved={load}
          onClose={() => setFinalDuesLine(null)}
        />
      )}

      {attendanceLine && (
        <AttendanceModal
          line={attendanceLine}
          canEdit={isDraft && isHrAdmin}
          onSaved={load}
          onClose={() => setAttendanceLine(null)}
        />
      )}

      {removeLine && (
        <RemoveLineModal
          line={removeLine}
          period={`${monthName(run.pay_period_month)} ${run.pay_period_year}`}
          onRemoved={load}
          onClose={() => setRemoveLine(null)}
        />
      )}

      {/* ── Remittance mark-done modal ── */}
      {markRemittance && (
        <RemittanceModal
          remittance={markRemittance}
          onSave={handleMarkRemittance}
          onClose={() => setMarkRemittance(null)}
        />
      )}

      {/* ── Revision modal ── */}
      {showRevisionModal && (
        <RevisionModal
          onConfirm={handleCreateRevision}
          onClose={() => setShowRevisionModal(false)}
        />
      )}

      {/* ── Approval confirm modal ── */}
      {confirmAction && (
        <div className="modal-overlay" onClick={() => setConfirmAction(null)}>
          <div className="modal-content" onClick={e => e.stopPropagation()} style={{ maxWidth: 420 }}>
            <h3 className="modal-title">Confirm Action</h3>
            <p style={{ marginBottom: '1rem', color: '#64748b' }}>
              {confirmAction.includes('reject') ? 'Please provide a reason for rejection.' : 'Add optional comments before proceeding.'}
            </p>
            <textarea className="form-control" rows={3} placeholder="Comments (optional)"
              value={comments} onChange={e => setComments(e.target.value)}
              style={{ marginBottom: '1rem' }} />
            <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
              <button className="btn btn-outline" onClick={() => setConfirmAction(null)}>Cancel</button>
              <button
                className={`btn ${confirmAction.includes('reject') ? 'btn-danger' : 'btn-primary'}`}
                onClick={() => handleAction(confirmAction)}
                disabled={actionLoading}
              >
                {actionLoading ? 'Processing…' : 'Confirm'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
