// Paper trail for away plans and per diem (Finance and audit):
//  * the Away Plan & Per Diem Authorisation form for one plan — who, where,
//    why, the per diem worked out, every approval with name/date/comment, how
//    it was paid, the change history (HR/auditors), and signature lines for the
//    payment voucher;
//  * the Per Diem Register for a period — every per diem with its approvals
//    and payment, with totals (print or CSV).
import { supabase } from '../lib/supabaseClient';
import { esc, letterhead, openPrintWindow, printShell } from './printDoc';
import { awayTypeLabel, STATUS_INFO, PER_DIEM_STATUS, type AwayStatus, type PerDiemStatus } from './awayPlanService';

export interface PlanRecord {
  id: string; user_id: string; employee_id: string | null; department_id: string | null;
  absence_type: string; destination: string | null; abroad: boolean; start_date: string; end_date: string; total_days: number;
  reason: string; handover_notes: string | null; emergency_contact: string | null;
  status: AwayStatus; approval_tier: string | null; source: string; assignment_id: string | null; is_retrospective: boolean;
  submitted_at: string; created_by: string | null;
  hod_id: string | null; hod_decision: string | null; hod_decision_at: string | null; hod_comments: string | null;
  hr_reviewer_id: string | null; hr_decision: string | null; hr_decision_at: string | null; hr_comments: string | null;
  finance_reviewer_id: string | null; finance_decision: string | null; finance_decision_at: string | null; finance_comments: string | null;
  estimated_cost: number; per_diem_days: number; per_diem_rate: number; per_diem_activity: string | null;
  per_diem_status: PerDiemStatus; per_diem_set_by: string | null; per_diem_set_at: string | null;
  per_diem_via_payroll: boolean; per_diem_run_id: string | null;
  per_diem_paid_method: string | null; per_diem_paid_ref: string | null; per_diem_paid_on: string | null;
  per_diem_paid_note: string | null; per_diem_paid_by: string | null; per_diem_paid_at: string | null;
}

const PLAN_COLUMNS = 'id, user_id, employee_id, department_id, absence_type, destination, abroad, start_date, end_date, total_days, ' +
  'reason, handover_notes, emergency_contact, status, approval_tier, source, assignment_id, is_retrospective, submitted_at, created_by, ' +
  'hod_id, hod_decision, hod_decision_at, hod_comments, hr_reviewer_id, hr_decision, hr_decision_at, hr_comments, ' +
  'finance_reviewer_id, finance_decision, finance_decision_at, finance_comments, estimated_cost, per_diem_days, per_diem_rate, ' +
  'per_diem_activity, per_diem_status, per_diem_set_by, per_diem_set_at, per_diem_via_payroll, per_diem_run_id, ' +
  'per_diem_paid_method, per_diem_paid_ref, per_diem_paid_on, per_diem_paid_note, per_diem_paid_by, per_diem_paid_at';

// ─── Helpers ─────────────────────────────────────────────────────────────────
const TZ = 'Africa/Nairobi';
const kes = (n: number) => 'KES ' + Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const d = (iso: string | null) => iso ? new Date(iso.length === 10 ? iso + 'T12:00:00' : iso).toLocaleDateString('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const dt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-GB', { timeZone: TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const PAID_METHOD: Record<string, string> = { cash: 'Cash', cheque: 'Cheque', mpesa: 'M-Pesa', bank_transfer: 'Bank transfer' };

/** Reference printed on the form, e.g. AWY-2026-12-3F9A1C2B */
export const planRef = (p: { id: string; start_date: string }) => `AWY-${p.start_date.slice(0, 7)}-${p.id.slice(0, 8).toUpperCase()}`;
export const perDiemAmount = (p: { per_diem_days: number; per_diem_rate: number }) => Number(p.per_diem_days || 0) * Number(p.per_diem_rate || 0);

async function namesFor(ids: (string | null | undefined)[]): Promise<Map<string, { name: string; no: string | null; job: string | null; dept: string | null }>> {
  const unique = Array.from(new Set(ids.filter(Boolean) as string[]));
  const map = new Map<string, { name: string; no: string | null; job: string | null; dept: string | null }>();
  if (unique.length === 0) return map;
  const { data } = await supabase.from('users_profile')
    .select('id, first_name, last_name, employee_id, job_title, department_id').in('id', unique);
  const depIds = Array.from(new Set(((data as Array<{ department_id: string | null }>) || []).map(p => p.department_id).filter(Boolean) as string[]));
  const deps = new Map<string, string>();
  if (depIds.length) {
    const { data: dd } = await supabase.from('departments').select('id, name').in('id', depIds);
    for (const x of (dd as Array<{ id: string; name: string }>) || []) deps.set(x.id, x.name);
  }
  for (const p of (data as Array<{ id: string; first_name: string; last_name: string; employee_id: string | null; job_title: string | null; department_id: string | null }>) || []) {
    map.set(p.id, { name: `${p.first_name} ${p.last_name}`.trim(), no: p.employee_id, job: p.job_title, dept: p.department_id ? deps.get(p.department_id) ?? null : null });
  }
  return map;
}

async function runMonths(runIds: (string | null)[]): Promise<Map<string, { label: string; status: string }>> {
  const ids = Array.from(new Set(runIds.filter(Boolean) as string[]));
  const map = new Map<string, { label: string; status: string }>();
  if (!ids.length) return map;
  const { data } = await supabase.from('payroll_runs').select('id, pay_period_year, pay_period_month, status').in('id', ids);
  for (const r of (data as Array<{ id: string; pay_period_year: number; pay_period_month: number; status: string }>) || []) {
    map.set(r.id, { label: `${MONTHS[r.pay_period_month - 1]} ${r.pay_period_year}`, status: r.status });
  }
  return map;   // empty for staff (payroll runs are not theirs to read)
}

function paymentText(p: PlanRecord, runs: Map<string, { label: string; status: string }>, names: Map<string, { name: string }>): string {
  if (perDiemAmount(p) <= 0) return 'No per diem';
  if (p.per_diem_status !== 'approved') return 'Not payable yet — ' + (PER_DIEM_STATUS[p.per_diem_status]?.label || p.per_diem_status);
  if (p.per_diem_via_payroll) {
    if (!p.per_diem_run_id) return 'Through payroll — in the next payroll run';
    const r = runs.get(p.per_diem_run_id);
    return r ? `Through payroll — ${r.label} run (${r.status.replace(/_/g, ' ')})` : 'Through payroll';
  }
  if (p.per_diem_paid_ref) {
    return `${PAID_METHOD[p.per_diem_paid_method ?? ''] ?? p.per_diem_paid_method} on ${d(p.per_diem_paid_on)}, ref ${esc(p.per_diem_paid_ref)}`
      + (p.per_diem_paid_by ? ` — recorded by ${esc(names.get(p.per_diem_paid_by)?.name ?? '')}` : '');
  }
  return 'Paid separately by Finance — payment not yet recorded';
}

// ─── One plan: the authorisation form ───────────────────────────────────────
export async function openAwayPlanForm(planId: string): Promise<void> {
  const win = window.open('', '_blank');           // open now (pop-up blockers), fill when ready
  if (!win) { alert('Allow pop-ups for this site to open the form.'); return; }
  win.document.write('<p style="font-family:Arial;padding:24px">Preparing the form…</p>');
  try {
    const { data, error } = await supabase.from('ooo_requests').select(PLAN_COLUMNS).eq('id', planId).single();
    if (error) throw error;
    const p = data as unknown as PlanRecord;
    const { data: { user } } = await supabase.auth.getUser();
    const [names, runs, event, history] = await Promise.all([
      namesFor([p.user_id, p.hod_id, p.hr_reviewer_id, p.finance_reviewer_id, p.per_diem_set_by, p.per_diem_paid_by, p.created_by, user?.id]),
      runMonths([p.per_diem_run_id]),
      p.assignment_id ? supabase.from('ooo_assignments').select('title').eq('id', p.assignment_id).maybeSingle() : Promise.resolve({ data: null }),
      // Change history: HR, super admin and auditors can read the audit log (100); others get nothing
      supabase.from('audit_logs').select('timestamp, action, actor_name, actor_role, changed_fields')
        .eq('table_name', 'ooo_requests').eq('record_id', planId).order('timestamp'),
    ]);
    const html = awayPlanFormHtml({
      p, names, runs, printedById: user?.id ?? null,
      eventTitle: (event as { data: { title?: string } | null }).data?.title,
      history: ((history as { data: HistoryRow[] | null }).data) || [],
    });
    win.document.open();
    win.document.write(html);
    win.document.close();
  } catch (e: unknown) {
    win.document.open();
    win.document.write(`<p style="font-family:Arial;padding:24px;color:#b91c1c">Could not prepare the form: ${esc((e as Error)?.message ?? e)}</p>`);
    win.document.close();
  }
}

export interface HistoryRow { timestamp: string; action: string; actor_name: string | null; actor_role: string | null; changed_fields: string[] | null }

/** The authorisation form's HTML (no data loading — see openAwayPlanForm). */
export function awayPlanFormHtml(o: {
  p: PlanRecord; names: Map<string, { name: string; no: string | null; job: string | null; dept: string | null }>;
  runs: Map<string, { label: string; status: string }>; eventTitle?: string; history: HistoryRow[]; printedById: string | null;
}): string {
  const { p, names, runs, eventTitle } = o;
  {
    const emp = names.get(p.user_id);
    const who = (id: string | null) => (id && names.get(id)?.name) || '—';
    const amount = perDiemAmount(p);
    const total = amount + Number(p.estimated_cost || 0);
    const steps: Array<[string, string, string, string, string]> = [   // step, by, decision, when, comment
      ['Submitted', p.source === 'team_event' ? `${who(p.created_by)} (team event)` : who(p.user_id), p.is_retrospective ? 'Recorded afterwards (emergency)' : 'Requested', dt(p.submitted_at), ''],
      ['HOD', who(p.hod_id), p.hod_decision ?? (p.status === 'pending' ? 'Waiting' : '—'), dt(p.hod_decision_at), p.hod_comments ?? ''],
    ];
    if ((p.approval_tier ?? 'hod_hr') !== 'hod' || p.hr_reviewer_id) {
      steps.push(['HR', who(p.hr_reviewer_id), p.hr_decision ?? (p.status === 'hod_approved' ? 'Waiting' : '—'), dt(p.hr_decision_at), p.hr_comments ?? '']);
    }
    if (amount > 0) steps.push(['Per diem set (HR)', who(p.per_diem_set_by), p.per_diem_activity ?? 'Set', dt(p.per_diem_set_at), '']);
    if (p.approval_tier === 'hod_hr_finance' || p.finance_reviewer_id || p.per_diem_status !== 'none') {
      steps.push(['Finance', who(p.finance_reviewer_id), p.finance_decision ?? (p.per_diem_status === 'awaiting_finance' || p.status === 'awaiting_finance' ? 'Waiting' : '—'), dt(p.finance_decision_at), p.finance_comments ?? '']);
    }
    if (p.per_diem_paid_ref) steps.push(['Paid (Finance)', who(p.per_diem_paid_by), `${PAID_METHOD[p.per_diem_paid_method ?? ''] ?? ''} ${esc(p.per_diem_paid_ref)}`, d(p.per_diem_paid_on), p.per_diem_paid_note ?? '']);

    const stepTime: Record<string, string | null> = {
      'Submitted': p.submitted_at, 'HOD': p.hod_decision_at, 'HR': p.hr_decision_at,
      'Per diem set (HR)': p.per_diem_set_at, 'Finance': p.finance_decision_at, 'Paid (Finance)': p.per_diem_paid_at,
    };
    const ordered = steps.map((st, i) => ({ st, i, t: stepTime[st[0]] ?? null }))
      .sort((a, b) => (a.t && b.t ? a.t.localeCompare(b.t) : a.t ? -1 : b.t ? 1 : a.i - b.i))
      .map(x => x.st);
    const hist = o.history;
    const ref = planRef(p);
    const statusLabel = STATUS_INFO[p.status]?.label ?? p.status;

    const body = `
${letterhead('AWAY PLAN & PER DIEM AUTHORISATION', [`Ref: <strong>${ref}</strong>`, `Status: <strong>${esc(statusLabel)}</strong>`])}

<h3>1. Employee</h3>
<table class="kv"><tr>
  <th>Name</th><td>${esc(emp?.name)}</td><th>Employee No.</th><td>${esc(emp?.no ?? p.employee_id)}</td></tr><tr>
  <th>Department</th><td>${esc(emp?.dept)}</td><th>Job title</th><td>${esc(emp?.job)}</td></tr>
</table>

<h3>2. Away plan</h3>
<table class="kv"><tr>
  <th>Type</th><td>${esc(awayTypeLabel(p.absence_type))}${p.source === 'team_event' ? ` — team event${eventTitle ? `: ${esc(eventTitle)}` : ''}` : ''}</td>
  <th>Where</th><td>${esc(p.destination)}${p.abroad ? ' <strong>(outside Kenya)</strong>' : ''}</td></tr><tr>
  <th>From</th><td>${d(p.start_date)}</td><th>To</th><td>${d(p.end_date)} &nbsp;(${p.total_days} day${Number(p.total_days) === 1 ? '' : 's'})</td></tr><tr>
  <th>Purpose</th><td colspan="3">${esc(p.reason)}</td></tr>${p.handover_notes ? `<tr>
  <th>Handover</th><td colspan="3">${esc(p.handover_notes)}</td></tr>` : ''}${p.emergency_contact ? `<tr>
  <th>Contact while away</th><td colspan="3">${esc(p.emergency_contact)}</td></tr>` : ''}
</table>

<h3>3. Per diem and costs</h3>
<table class="grid">
  <thead><tr><th>Item</th><th>Basis</th><th class="num">Amount</th></tr></thead>
  <tbody>
    <tr><td>Per diem${p.per_diem_activity ? ` — ${esc(p.per_diem_activity)}` : ''}</td>
        <td>${amount > 0 ? `${p.per_diem_days} day(s) × ${kes(p.per_diem_rate)}` : 'None'}</td><td class="num">${kes(amount)}</td></tr>
    <tr><td>Other costs (employee's estimate: transport, accommodation)</td><td>Estimate — settle against receipts</td><td class="num">${kes(p.estimated_cost)}</td></tr>
    <tr class="total"><td colspan="2">Total</td><td class="num">${kes(total)}</td></tr>
  </tbody>
</table>
<table class="kv"><tr>
  <th>Per diem status</th><td>${esc(PER_DIEM_STATUS[p.per_diem_status]?.label || (amount > 0 ? p.per_diem_status : 'No per diem'))}</td>
  <th>Payment</th><td>${paymentText(p, runs, names)}</td></tr>
</table>

<h3>4. Approvals (recorded in the FKF HR system)</h3>
<table class="grid">
  <thead><tr><th>Step</th><th>By</th><th>Decision</th><th>Date &amp; time</th><th>Comment</th></tr></thead>
  <tbody>${ordered.map(s => `<tr><td><strong>${s[0]}</strong></td><td>${esc(s[1])}</td><td>${esc(s[2])}</td><td>${s[3]}</td><td>${esc(s[4])}</td></tr>`).join('')}</tbody>
</table>

${hist.length ? `<h3>5. Change history (audit log)</h3>
<table class="grid small">
  <thead><tr><th>Date &amp; time</th><th>By</th><th>Role</th><th>Action</th><th>Fields changed</th></tr></thead>
  <tbody>${hist.map(h => `<tr><td>${dt(h.timestamp)}</td><td>${esc(h.actor_name ?? '—')}</td><td>${esc((h.actor_role ?? '').replace(/_/g, ' '))}</td><td>${esc(h.action)}</td><td>${esc((h.changed_fields ?? []).join(', '))}</td></tr>`).join('')}</tbody>
</table>` : ''}

<h3>${hist.length ? '6' : '5'}. Payment voucher &amp; acknowledgement</h3>
<table class="sign keep"><tr>
  <td><div class="line"></div>Received by (employee) — signature &amp; date</td>
  <td><div class="line"></div>Paid by (Finance) — signature &amp; date</td></tr><tr>
  <td><div class="line"></div>Voucher / cheque / M-Pesa ref.${p.per_diem_paid_ref ? `: <strong>${esc(p.per_diem_paid_ref)}</strong>` : ''}</td>
  <td><div class="line"></div>Authorised by — name, signature &amp; date</td></tr>
</table>
<p class="note">Attach receipts for other costs and a short trip report on return. Approvals in section 4 were made electronically in the FKF HR system and can be verified there against reference <strong>${ref}</strong>.</p>

<div class="foot">Ref ${ref} · System ID ${p.id} · Printed ${dt(new Date().toISOString())} by ${esc(who(o.printedById))}</div>`;

    const css = `
  h3 { font-size: 11.5px; text-transform: uppercase; letter-spacing: .6px; color: #111827; margin: 10px 0 4px; padding-bottom: 3px; border-bottom: 1px solid #d1d5db; }
  table { width: 100%; border-collapse: collapse; }
  table.kv th { width: 17%; text-align: left; font-weight: 600; color: #4b5563; padding: 3px 6px; vertical-align: top; font-size: 11px; }
  table.kv td { padding: 3px 6px; vertical-align: top; }
  table.kv tr { border-bottom: 1px solid #f1f5f9; }
  table.grid { margin-top: 2px; }
  table.grid th { background: #111827; color: #fff; text-align: left; padding: 5px 6px; font-size: 10.5px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  table.grid td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  table.grid .num, table.grid th.num { text-align: right; white-space: nowrap; }
  table.grid tr.total td { font-weight: 700; border-top: 2px solid #9ca3af; }
  table.small td, table.small th { font-size: 10px; }
  table.sign td { width: 50%; padding: 14px 12px 2px 0; font-size: 10px; color: #4b5563; }
  table.sign .line { border-bottom: 1px solid #111827; height: 22px; margin-bottom: 4px; }
  .note { margin-top: 6px; font-size: 10px; color: #4b5563; }
  .foot { margin-top: 8px; padding-top: 6px; border-top: 1px solid #e5e7eb; font-size: 9.5px; color: #6b7280; text-align: center; }`;

    return printShell({ title: `${ref} — ${emp?.name ?? 'Away plan'}`, body, css, kind: 'away-plan', defaultSize: 'A4', sizes: ['A4', 'Letter'] });
  }
}

// ─── Per diem register (Finance / audit) ────────────────────────────────────
export interface RegisterRow extends PlanRecord {
  ref: string; employee_name: string; employee_no: string | null; department: string | null; amount: number;
  set_by_name: string | null; finance_by_name: string | null; paid_by_name: string | null; payment: string;
}

export async function getPerDiemRegister(from: string, to: string): Promise<RegisterRow[]> {
  const { data, error } = await supabase.from('ooo_requests').select(PLAN_COLUMNS)
    .neq('per_diem_status', 'none').gte('start_date', from).lte('start_date', to)
    .order('start_date').order('submitted_at');
  if (error) throw error;
  const plans = (data as unknown as PlanRecord[]) || [];
  const [names, runs] = await Promise.all([
    namesFor(plans.flatMap(p => [p.user_id, p.per_diem_set_by, p.finance_reviewer_id, p.per_diem_paid_by])),
    runMonths(plans.map(p => p.per_diem_run_id)),
  ]);
  return plans.map(p => ({
    ...p,
    ref: planRef(p),
    employee_name: names.get(p.user_id)?.name ?? '—',
    employee_no: names.get(p.user_id)?.no ?? p.employee_id,
    department: names.get(p.user_id)?.dept ?? null,
    amount: perDiemAmount(p),
    set_by_name: p.per_diem_set_by ? names.get(p.per_diem_set_by)?.name ?? null : null,
    finance_by_name: p.finance_reviewer_id ? names.get(p.finance_reviewer_id)?.name ?? null : null,
    paid_by_name: p.per_diem_paid_by ? names.get(p.per_diem_paid_by)?.name ?? null : null,
    payment: paymentText(p, runs, names).replace(/<[^>]+>/g, ''),
  }));
}

const csvCell = (v: unknown) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export function perDiemRegisterCsv(rows: RegisterRow[]): string {
  const head = ['Ref', 'Employee', 'Employee No', 'Department', 'Type', 'Activity', 'Destination', 'Abroad', 'From', 'To', 'Days',
    'Rate (KES)', 'Per diem (KES)', 'Other costs est. (KES)', 'Per diem status', 'Set by (HR)', 'Set on', 'Finance decision', 'Finance by',
    'Finance on', 'Payment', 'Paid method', 'Paid ref', 'Paid on', 'System ID'];
  const lines = rows.map(r => [r.ref, r.employee_name, r.employee_no, r.department, awayTypeLabel(r.absence_type), r.per_diem_activity,
    r.destination, r.abroad ? 'Yes' : 'No', r.start_date, r.end_date, r.per_diem_days, Number(r.per_diem_rate).toFixed(2), r.amount.toFixed(2),
    Number(r.estimated_cost || 0).toFixed(2), r.per_diem_status, r.set_by_name, r.per_diem_set_at?.slice(0, 10), r.finance_decision,
    r.finance_by_name, r.finance_decision_at?.slice(0, 10), r.payment, PAID_METHOD[r.per_diem_paid_method ?? ''] ?? '', r.per_diem_paid_ref,
    r.per_diem_paid_on, r.id].map(csvCell).join(','));
  const sum = (f: (r: RegisterRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  lines.push(['TOTAL', '', '', '', '', '', '', '', '', '', sum(r => Number(r.per_diem_days)), '', sum(r => r.amount).toFixed(2),
    sum(r => Number(r.estimated_cost || 0)).toFixed(2)].map(csvCell).join(','));
  return [head.join(','), ...lines].join('\r\n');
}

export function openPerDiemRegister(rows: RegisterRow[], from: string, to: string, printedBy: string): void {
  const approved = rows.filter(r => r.per_diem_status === 'approved');
  const sum = (list: RegisterRow[]) => list.reduce((s, r) => s + r.amount, 0);
  const viaPayroll = approved.filter(r => r.per_diem_via_payroll);
  const separately = approved.filter(r => !r.per_diem_via_payroll);
  const unpaidSeparate = separately.filter(r => !r.per_diem_paid_ref);
  const body = `
${letterhead('PER DIEM REGISTER', [`${d(from)} – ${d(to)}`, `${rows.length} plan${rows.length === 1 ? '' : 's'}`])}
<table class="sum keep"><tr>
  <td><span>Approved</span><strong>${kes(sum(approved))}</strong>${approved.length} plans</td>
  <td><span>Through payroll</span><strong>${kes(sum(viaPayroll))}</strong>${viaPayroll.length} plans</td>
  <td><span>Paid separately</span><strong>${kes(sum(separately))}</strong>${separately.length} plans</td>
  <td><span>Separate, payment not recorded</span><strong>${kes(sum(unpaidSeparate))}</strong>${unpaidSeparate.length} plans</td>
  <td><span>Waiting / declined</span><strong>${kes(sum(rows.filter(r => r.per_diem_status !== 'approved')))}</strong>${rows.length - approved.length} plans</td>
</tr></table>
<table class="grid">
  <thead><tr><th>Ref</th><th>Employee</th><th>Activity / where</th><th>Dates</th><th class="num">Days × rate</th><th class="num">Per diem</th><th>Status</th><th>Approved (Finance)</th><th>Payment</th></tr></thead>
  <tbody>${rows.map(r => `<tr>
    <td class="mono">${r.ref}</td>
    <td>${esc(r.employee_name)}<div class="sub">${esc(r.employee_no)}${r.department ? ' · ' + esc(r.department) : ''}</div></td>
    <td>${esc(r.per_diem_activity ?? awayTypeLabel(r.absence_type))}<div class="sub">${esc(r.destination)}${r.abroad ? ' (abroad)' : ''}</div></td>
    <td>${d(r.start_date)}${r.end_date !== r.start_date ? ` – ${d(r.end_date)}` : ''}</td>
    <td class="num">${r.per_diem_days} × ${Number(r.per_diem_rate).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
    <td class="num">${kes(r.amount)}</td>
    <td>${esc(PER_DIEM_STATUS[r.per_diem_status]?.label || r.per_diem_status)}</td>
    <td>${esc(r.finance_by_name ?? '—')}<div class="sub">${d(r.finance_decision_at)}</div></td>
    <td>${esc(r.payment)}</td></tr>`).join('')}
    <tr class="total"><td colspan="5">Total (all listed)</td><td class="num">${kes(sum(rows))}</td><td colspan="3"></td></tr>
  </tbody>
</table>
<table class="sign keep"><tr>
  <td><div class="line"></div>Prepared by (HR) — name, signature &amp; date</td>
  <td><div class="line"></div>Checked by (Finance) — name, signature &amp; date</td>
  <td><div class="line"></div>Approved by — name, signature &amp; date</td></tr></table>
<div class="foot">Printed ${dt(new Date().toISOString())} by ${esc(printedBy)} from the FKF HR system. Each plan's authorisation form can be printed from the system using its reference.</div>`;
  const css = `
  table { width: 100%; border-collapse: collapse; }
  table.sum td { border: 1px solid #d1d5db; padding: 6px 8px; font-size: 10px; color: #4b5563; vertical-align: top; }
  table.sum span { display: block; text-transform: uppercase; letter-spacing: .4px; font-size: 9px; }
  table.sum strong { display: block; font-size: 13px; color: #111827; margin: 2px 0; }
  table.grid { margin-top: 10px; }
  table.grid th { background: #111827; color: #fff; text-align: left; padding: 5px 6px; font-size: 9.5px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  table.grid td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; vertical-align: top; font-size: 10px; }
  table.grid .num, table.grid th.num { text-align: right; white-space: nowrap; }
  table.grid tr.total td { font-weight: 700; border-top: 2px solid #9ca3af; }
  .sub { color: #6b7280; font-size: 9px; }
  .mono { font-family: Consolas, monospace; font-size: 9px; }
  table.sign td { width: 33%; padding: 24px 12px 4px 0; font-size: 10px; color: #4b5563; }
  table.sign .line { border-bottom: 1px solid #111827; height: 22px; margin-bottom: 4px; }
  .foot { margin-top: 12px; padding-top: 8px; border-top: 1px solid #e5e7eb; font-size: 9px; color: #6b7280; text-align: center; }`;
  openPrintWindow(printShell({ title: `Per Diem Register ${from} to ${to}`, body, css, kind: 'per-diem-register', defaultSize: 'A4' }));
}

export async function markPerDiemPaid(planId: string, method: string, ref: string, paidOn: string, note?: string) {
  const { error } = await supabase.rpc('away_per_diem_mark_paid', {
    p_id: planId, p_method: method, p_ref: ref, p_paid_on: paidOn, p_note: note || null,
  });
  if (error) throw error;
}
