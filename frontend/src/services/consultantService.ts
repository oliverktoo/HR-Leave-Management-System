// Consultants paid a fee with withholding tax (migration 086) — not payroll.
// WHT and net are computed by the database; the pure helpers here are for
// previews, due dates and exports.
import { supabase } from '../lib/supabaseClient';
import { money } from './money';

export type Residency = 'resident' | 'non_resident';
export type ServiceType = 'professional' | 'management' | 'consultancy' | 'training' | 'contractual' | 'other';
export type PaymentStatus = 'draft' | 'approved' | 'paid' | 'cancelled';
export type PaymentAction = 'approve' | 'paid' | 'wht_remitted' | 'cancel';

export interface Consultant {
  id: string;
  name: string;
  kra_pin: string | null;
  id_number: string | null;
  email: string | null;
  phone: string | null;
  residency: Residency;
  service_type: ServiceType;
  wht_rate: number;
  monthly_fee: number | null;
  role_description: string | null;
  bank_name: string | null;
  bank_branch: string | null;
  bank_account_number: string | null;
  user_id: string | null;
  contract_start: string | null;
  contract_end: string | null;
  is_active: boolean;
  notes: string | null;
}

export interface ConsultantPayment {
  id: string;
  consultant_id: string;
  pay_period_year: number;
  pay_period_month: number;
  description: string;
  invoice_number: string | null;
  invoice_date: string | null;
  fee_amount: number;
  vat_amount: number;
  wht_rate: number;
  wht_amount: number;
  net_payable: number;
  status: PaymentStatus;
  prepared_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  paid_at: string | null;
  payment_reference: string | null;
  wht_remitted_at: string | null;
  wht_prn: string | null;
  notes: string | null;
  consultant?: Pick<Consultant, 'name' | 'kra_pin' | 'residency' | 'service_type' | 'bank_name' | 'bank_branch' | 'bank_account_number'>;
}

export const SERVICE_LABELS: Record<ServiceType, string> = {
  professional: 'Professional fees',
  management:   'Management fees',
  consultancy:  'Consultancy fees',
  training:     'Training fees',
  contractual:  'Contractual fees',
  other:        'Other',
};

/**
 * Default WHT rate (Income Tax Act, Third Schedule): residents 5% for management,
 * professional, consultancy and training fees, 3% for contractual fees;
 * non-residents 20% (a tax treaty may give a lower rate — it can be edited).
 */
export function defaultWhtRate(residency: Residency, service: ServiceType): number {
  if (residency === 'non_resident') return 0.20;
  return service === 'contractual' ? 0.03 : 0.05;
}

/** Same arithmetic as the database trigger: WHT on the fee only; VAT paid in full. */
export function computeConsultantPayment(fee: number, vat: number, rate: number) {
  const wht = money(fee * rate);
  return { wht, net: money(fee + vat - wht) };
}

/** WHT must reach KRA within 5 working days of payment (weekends skipped; public holidays not). */
export function whtDueDate(paidAt: string | Date): Date {
  const d = new Date(paidAt);
  d.setHours(12, 0, 0, 0);
  let left = 5;
  while (left > 0) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) left--;
  }
  return d;
}

// ─── Register ────────────────────────────────────────────────────────────────

export async function getConsultants(): Promise<Consultant[]> {
  const { data, error } = await supabase.from('consultants').select('*').order('is_active', { ascending: false }).order('name');
  if (error) throw error;
  return (data as Consultant[]) || [];
}

export async function saveConsultant(c: Partial<Consultant> & { name: string }): Promise<void> {
  const row = { ...c, kra_pin: c.kra_pin?.trim().toUpperCase() || null };
  const { error } = c.id
    ? await supabase.from('consultants').update(row).eq('id', c.id)
    : await supabase.from('consultants').insert(row);
  if (error) throw error;
}

// ─── Payments ────────────────────────────────────────────────────────────────

const PAYMENT_SELECT = '*, consultant:consultants(name, kra_pin, residency, service_type, bank_name, bank_branch, bank_account_number)';

export async function getConsultantPayments(year: number, month: number): Promise<ConsultantPayment[]> {
  const { data, error } = await supabase.from('consultant_payments').select(PAYMENT_SELECT)
    .eq('pay_period_year', year).eq('pay_period_month', month).order('prepared_at');
  if (error) throw error;
  return (data as unknown as ConsultantPayment[]) || [];
}

export async function addConsultantPayment(p: {
  consultant_id: string; year: number; month: number; fee: number; vat?: number; rate: number;
  description?: string; invoice_number?: string; invoice_date?: string;
}): Promise<void> {
  const { error } = await supabase.from('consultant_payments').insert({
    consultant_id: p.consultant_id, pay_period_year: p.year, pay_period_month: p.month,
    fee_amount: p.fee, vat_amount: p.vat ?? 0, wht_rate: p.rate,
    description: p.description?.trim() || 'Consultancy fee',
    invoice_number: p.invoice_number?.trim() || null, invoice_date: p.invoice_date || null,
  });
  if (error) throw error;
}

export async function updateDraftPayment(id: string, fields: Partial<Pick<ConsultantPayment,
  'fee_amount' | 'vat_amount' | 'wht_rate' | 'description' | 'invoice_number' | 'invoice_date'>>): Promise<void> {
  const { error } = await supabase.from('consultant_payments').update(fields).eq('id', id);
  if (error) throw error;
}

/** Create a draft for every active consultant with a monthly fee who has none (not cancelled) this month. */
export async function generateMonthlyFees(year: number, month: number): Promise<number> {
  const [consultants, existing] = await Promise.all([getConsultants(), getConsultantPayments(year, month)]);
  const have = new Set(existing.filter(p => p.status !== 'cancelled').map(p => p.consultant_id));
  const due = consultants.filter(c => c.is_active && (c.monthly_fee ?? 0) > 0 && !have.has(c.id));
  for (const c of due) {
    await addConsultantPayment({ consultant_id: c.id, year, month, fee: Number(c.monthly_fee), rate: Number(c.wht_rate) });
  }
  return due.length;
}

export async function consultantPaymentAction(id: string, action: PaymentAction, reference?: string): Promise<void> {
  const { error } = await supabase.rpc('consultant_payment_action', { p_id: id, p_action: action, p_reference: reference ?? null });
  if (error) throw error;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (rows: unknown[][]) => rows.map(r => r.map(csvCell).join(',')).join('\n');

/** WHT schedule for iTax: one row per paid payment. */
export function whtScheduleCsv(payments: ConsultantPayment[]): string {
  const rows = payments.filter(p => p.status === 'paid');
  return csv([
    ['Withholdee PIN', 'Withholdee Name', 'Residency', 'Nature of Transaction', 'Invoice Number', 'Invoice Date',
     'Date of Payment', 'Gross Amount (excl. VAT)', 'WHT Rate (%)', 'WHT Amount', 'KRA PRN'],
    ...rows.map(p => [
      p.consultant?.kra_pin ?? '', p.consultant?.name ?? '', p.consultant?.residency === 'non_resident' ? 'Non-resident' : 'Resident',
      SERVICE_LABELS[p.consultant?.service_type ?? 'other'], p.invoice_number ?? '', p.invoice_date ?? '',
      p.paid_at ? p.paid_at.slice(0, 10) : '', Number(p.fee_amount).toFixed(2),
      (Number(p.wht_rate) * 100).toFixed(2), Number(p.wht_amount).toFixed(2), p.wht_prn ?? '',
    ]),
  ]);
}

/** Bank transfer file for approved payments. */
export function consultantBankCsv(payments: ConsultantPayment[], label: string): string {
  const rows = payments.filter(p => p.status === 'approved');
  return csv([
    ['Payee', 'KRA PIN', 'Bank Name', 'Branch', 'Account Number', 'Amount (KES)', 'Currency', 'Narration'],
    ...rows.map(p => [
      p.consultant?.name ?? '', p.consultant?.kra_pin ?? '', p.consultant?.bank_name ?? '', p.consultant?.bank_branch ?? '',
      p.consultant?.bank_account_number ?? '', Number(p.net_payable).toFixed(2), 'KES',
      `FKF ${p.description} ${label}${p.invoice_number ? ' Inv ' + p.invoice_number : ''}`,
    ]),
  ]);
}
