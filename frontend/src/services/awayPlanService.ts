// Away plans (migration 090) — where staff will be instead of the office.
// Stored in ooo_requests; every change goes through a database function.
import { supabase } from '../lib/supabaseClient';

export type AwayType = 'official_assignment' | 'official_travel' | 'training' | 'emergency' | 'other';
export type AwayTier = 'hod' | 'hod_hr' | 'hod_hr_finance';
export type PerDiemStatus = 'none' | 'awaiting_finance' | 'approved' | 'rejected';
export type AwayStatus = 'pending' | 'hod_approved' | 'awaiting_finance' | 'hr_approved'
  | 'hod_rejected' | 'hr_rejected' | 'finance_rejected' | 'cancelled';

export const AWAY_TYPES: { value: AwayType; label: string; hint: string }[] = [
  { value: 'official_assignment', label: 'Field work / event', hint: 'Match, tournament, county visit, meeting outside the office' },
  { value: 'official_travel', label: 'Travel', hint: 'Official trip away from Nairobi or abroad' },
  { value: 'training', label: 'Training', hint: 'Course, workshop, seminar' },
  { value: 'emergency', label: 'Emergency', hint: 'Something urgent — can be recorded up to 3 days after' },
  { value: 'other', label: 'Other official business', hint: '' },
];
export const awayTypeLabel = (t: string) => AWAY_TYPES.find(x => x.value === t)?.label ?? t;

export interface AwayPlan {
  id: string;
  user_id: string;
  absence_type: AwayType;
  destination: string | null;
  abroad: boolean;
  start_date: string;
  end_date: string;
  total_days: number;
  reason: string;
  handover_notes: string | null;
  emergency_contact: string | null;
  per_diem_days: number;
  per_diem_rate: number;
  estimated_cost: number;
  per_diem_via_payroll: boolean;
  per_diem_run_id: string | null;
  per_diem_status: PerDiemStatus;
  per_diem_rate_id: string | null;
  per_diem_activity: string | null;
  approval_tier: AwayTier | null;
  status: AwayStatus;
  is_retrospective: boolean;
  source: 'request' | 'team_event';
  assignment_id: string | null;
  submitted_at: string;
  hod_comments: string | null;
  hr_comments: string | null;
  finance_comments: string | null;
}

export interface PlanToDecide extends Omit<AwayPlan, 'per_diem_run_id' | 'assignment_id' | 'finance_comments' | 'per_diem_rate_id'> {
  employee_name: string;
  employee_no: string | null;
  department: string | null;
  my_step: 'hod' | 'hod_by_hr' | 'hr' | 'finance';
}

/** Mirrors the database rule (away_plan_tier) so the form can show who approves. */
export function previewTier(p: { type: AwayType; start: string; end: string; abroad: boolean; cost: number }): AwayTier {
  if (p.abroad || p.cost > 0) return 'hod_hr_finance';
  if ((p.end && p.start && p.end > p.start) || p.type === 'official_travel' || p.type === 'training') return 'hod_hr';
  return 'hod';
}
export const TIER_STEPS: Record<AwayTier, string[]> = {
  hod: ['HOD'],
  hod_hr: ['HOD', 'HR'],
  hod_hr_finance: ['HOD', 'HR', 'Finance'],
};

export const STATUS_INFO: Record<AwayStatus, { label: string; color: string; bg: string }> = {
  pending:          { label: 'Waiting for HOD',     color: '#92400e', bg: '#fef3c7' },
  hod_approved:     { label: 'Waiting for HR',      color: '#92400e', bg: '#fef3c7' },
  awaiting_finance: { label: 'Waiting for Finance', color: '#92400e', bg: '#fef3c7' },
  hr_approved:      { label: 'Approved',            color: '#065f46', bg: '#d1fae5' },
  hod_rejected:     { label: 'Declined by HOD',     color: '#991b1b', bg: '#fee2e2' },
  hr_rejected:      { label: 'Declined by HR',      color: '#991b1b', bg: '#fee2e2' },
  finance_rejected: { label: 'Declined by Finance', color: '#991b1b', bg: '#fee2e2' },
  cancelled:        { label: 'Cancelled',           color: '#475569', bg: '#f1f5f9' },
};

export const STEP_LABEL: Record<PlanToDecide['my_step'], string> = {
  hod: 'As HOD',
  hod_by_hr: 'For the HOD (away / none / 2+ days)',
  hr: 'HR',
  finance: 'Finance',
};

export const kes = (n: number) => 'KES ' + Number(n || 0).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
export const dayLabel = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-KE', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
export const dateRange = (a: string, b: string) => a === b ? dayLabel(a) : `${dayLabel(a)} – ${dayLabel(b)}`;

export interface SubmitInput {
  type: AwayType; start: string; end: string; destination: string; reason: string; abroad: boolean;
  handover?: string; emergencyContact?: string; estimatedCost?: number;
}

export async function submitAwayPlan(i: SubmitInput): Promise<AwayPlan> {
  const { data, error } = await supabase.rpc('away_plan_submit', {
    p_type: i.type, p_start: i.start, p_end: i.end, p_destination: i.destination, p_reason: i.reason,
    p_abroad: i.abroad, p_handover: i.handover || null, p_emergency_contact: i.emergencyContact || null,
    p_estimated_cost: i.estimatedCost || 0,
  });
  if (error) throw error;
  return data as AwayPlan;
}

export async function getMyAwayPlans(): Promise<AwayPlan[]> {
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) throw new Error('Not authenticated');
  const { data, error } = await supabase.from('ooo_requests').select('*')
    .eq('user_id', user.id).order('start_date', { ascending: false }).limit(200);
  if (error) throw error;
  return (data as AwayPlan[]) || [];
}

export async function cancelAwayPlan(id: string): Promise<void> {
  const { error } = await supabase.rpc('away_plan_cancel', { p_id: id });
  if (error) throw error;
}

export async function getPlansToDecide(): Promise<PlanToDecide[]> {
  const { data, error } = await supabase.rpc('away_plans_to_decide');
  if (error) throw error;
  return (data as PlanToDecide[]) || [];
}

export async function decideAwayPlan(id: string, approve: boolean, comments?: string,
  finance?: { perDiemDays?: number; perDiemRate?: number; viaPayroll?: boolean }): Promise<AwayPlan> {
  const { data, error } = await supabase.rpc('away_plan_decide', {
    p_id: id, p_approve: approve, p_comments: comments || null,
    p_per_diem_days: finance?.perDiemDays ?? null, p_per_diem_rate: finance?.perDiemRate ?? null,
    p_via_payroll: finance?.viaPayroll ?? null,
  });
  if (error) throw error;
  return data as AwayPlan;
}

/** Plans that overlap a date range (RLS: own, department for HODs, everyone for HR/CEO/Finance). */
export async function getApprovedPlansBetween(from: string, to: string): Promise<AwayPlan[]> {
  const { data, error } = await supabase.from('ooo_requests').select('*')
    .eq('status', 'hr_approved').lte('start_date', to).gte('end_date', from).order('start_date');
  if (error) throw error;
  return (data as AwayPlan[]) || [];
}

// ─── Team events ─────────────────────────────────────────────────────────────

export interface TeamEvent {
  id: string; title: string; description: string | null; assignment_type: AwayType;
  start_date: string; end_date: string; location: string | null; abroad: boolean; per_diem_rate: number;
  created_by: string; status: 'open' | 'closed' | 'cancelled';
  people: { user_id: string; status: AwayStatus }[];
}

export async function getTeamEvents(): Promise<TeamEvent[]> {
  const since = new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10);
  const { data, error } = await supabase.from('ooo_assignments').select('*')
    .gte('end_date', since).neq('status', 'cancelled').order('start_date');
  if (error) throw error;
  const events = (data as Omit<TeamEvent, 'people'>[]) || [];
  if (events.length === 0) return [];
  const { data: plans, error: e2 } = await supabase.from('ooo_requests')
    .select('assignment_id, user_id, status').in('assignment_id', events.map(e => e.id)).neq('status', 'cancelled');
  if (e2) throw e2;
  return events.map(e => ({
    ...e,
    people: ((plans as { assignment_id: string; user_id: string; status: AwayStatus }[]) || [])
      .filter(p => p.assignment_id === e.id).map(p => ({ user_id: p.user_id, status: p.status })),
  }));
}

export interface EventInput {
  title: string; type: AwayType; start: string; end: string; location: string; description?: string;
  abroad: boolean; perDiemRate: number; people: string[];
}

export async function saveTeamEvent(eventId: string | null, i: EventInput): Promise<string> {
  const { data, error } = await supabase.rpc('away_event_save', {
    p_event_id: eventId, p_title: i.title, p_type: i.type, p_start: i.start, p_end: i.end,
    p_location: i.location, p_description: i.description || null, p_abroad: i.abroad,
    p_per_diem_rate: i.perDiemRate || 0, p_people: i.people,
  });
  if (error) throw error;
  return data as string;
}

export async function cancelTeamEvent(eventId: string): Promise<void> {
  const { error } = await supabase.rpc('away_event_cancel', { p_event_id: eventId });
  if (error) throw error;
}

// ─── Per diem (set by HR, migration 091) ─────────────────────────────────────

export const PER_DIEM_STATUS: Record<PerDiemStatus, { label: string; color: string }> = {
  none:             { label: '',                          color: '#94a3b8' },
  awaiting_finance: { label: 'waiting for Finance',       color: '#b45309' },
  approved:         { label: 'approved by Finance',       color: '#059669' },
  rejected:         { label: 'declined by Finance',       color: '#dc2626' },
};

export interface PerDiemRate { id: string; activity: string; abroad: boolean; rate: number; notes: string | null; is_active: boolean; updated_at: string }

export async function getPerDiemRates(activeOnly = false): Promise<PerDiemRate[]> {
  let q = supabase.from('per_diem_rates').select('*').order('abroad').order('activity');
  if (activeOnly) q = q.eq('is_active', true);
  const { data, error } = await q;
  if (error) throw error;
  return (data as PerDiemRate[]) || [];
}

export async function savePerDiemRate(r: { id?: string; activity: string; abroad: boolean; rate: number; notes?: string | null; is_active?: boolean }) {
  const row = { activity: r.activity, abroad: r.abroad, rate: r.rate, notes: r.notes || null, is_active: r.is_active ?? true };
  const { error } = r.id
    ? await supabase.from('per_diem_rates').update(row).eq('id', r.id)
    : await supabase.from('per_diem_rates').insert(row);
  if (error) throw error;
}

export interface PlanForPerDiem {
  id: string; user_id: string; employee_name: string; employee_no: string | null; department: string | null;
  absence_type: AwayType; destination: string | null; abroad: boolean; start_date: string; end_date: string; total_days: number;
  reason: string; status: AwayStatus; source: 'request' | 'team_event'; estimated_cost: number;
  per_diem_days: number; per_diem_rate: number; per_diem_rate_id: string | null; per_diem_activity: string | null; per_diem_status: PerDiemStatus;
}

export async function getPlansForPerDiem(): Promise<PlanForPerDiem[]> {
  const { data, error } = await supabase.rpc('away_plans_for_per_diem');
  if (error) throw error;
  return (data as PlanForPerDiem[]) || [];
}

/** HR: rateId = activity from the rates list (its rate unless rate given); no rateId = custom rate; days 0 removes. */
export async function setPerDiem(planId: string, rateId: string | null, days: number, rate?: number | null): Promise<AwayPlan> {
  const { data, error } = await supabase.rpc('away_plan_set_per_diem', {
    p_id: planId, p_rate_id: rateId, p_days: days, p_rate: rate ?? null,
  });
  if (error) throw error;
  return data as AwayPlan;
}
