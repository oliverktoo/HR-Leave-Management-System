// 090_away_plans.sql: away plans with tiered approval, team events, sign-in
// during a plan, and per diem into payroll.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addLeaveType, addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, emp: string, emp2: string, emp3: string, finance: string, outsider: string;
let comms: string;

const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  INSERT INTO system_settings VALUES (1, true);
  CREATE TABLE IF NOT EXISTS office_locations (
    id serial PRIMARY KEY, name varchar(100) NOT NULL, latitude numeric(10,8) NOT NULL, longitude numeric(11,8) NOT NULL,
    radius integer NOT NULL DEFAULT 100, is_active boolean DEFAULT true);
  INSERT INTO office_locations (name, latitude, longitude, radius) VALUES ('Kandanda House', -1.3, 36.8, 100);
  ALTER TABLE attendance_records
    ADD COLUMN IF NOT EXISTS selfie_url text, ADD COLUMN IF NOT EXISTS face_match_score float,
    ADD COLUMN IF NOT EXISTS face_verified_auto boolean;
  UPDATE attendance_settings SET work_start_time = '00:01', late_threshold_minutes = 0;  -- everyone is late…
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');

type Row = Record<string, unknown>;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = () => iso(new Date(Date.now() + 3 * 3600_000));   // Nairobi date
const plusDays = (n: number) => iso(new Date(Date.now() + 3 * 3600_000 + n * 86400_000));

interface PlanInput { type?: string; start: string; end?: string; dest?: string; abroad?: boolean; cost?: number }
const submit = (uid: string, p: PlanInput) => asUser(db, uid, (tx) => tx.query<Row>(
  `SELECT * FROM away_plan_submit($1, $2, $3, $4, 'Official business', $5, NULL, NULL, $6)`,
  [p.type ?? 'official_assignment', p.start, p.end ?? p.start, p.dest ?? 'Kasarani', p.abroad ?? false,
   p.cost ?? 0])).then(r => r.rows[0]);
// HR sets per diem: an activity from the rates list, or a custom rate
const setPD = (uid: string, id: unknown, rateId: string | null, days: number, rate: number | null = null) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM away_plan_set_per_diem($1, $2, $3, $4)`, [id, rateId, days, rate]))
    .then(r => r.rows[0]);
const decide = (uid: string, id: unknown, approve: boolean, comments: string | null = null,
                extra: { days?: number; rate?: number; viaPayroll?: boolean } = {}) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM away_plan_decide($1, $2, $3, $4, $5, $6)`,
    [id, approve, comments, extra.days ?? null, extra.rate ?? null, extra.viaPayroll ?? null])).then(r => r.rows[0]);
const toDecide = (uid: string) => asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM away_plans_to_decide()`)).then(r => r.rows);
const notes = async (uid: string, title: string) =>
  (await db.query<{ message: string }>(`SELECT message FROM notifications WHERE user_id = $1 AND title = $2`, [uid, title])).rows;
const status = async (id: unknown) => (await db.query<{ status: string }>(`SELECT status FROM ooo_requests WHERE id = $1`, [id])).rows[0].status;

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '023_fix_ooo_fk_to_profiles.sql', '024_ooo_remove_leave_types.sql',
    '025_ooo_assignments.sql', '026_ooo_employee_cancel_policy.sql', '052_fix_ooo_grants.sql',
    '030_payroll_foundation.sql', '031_payroll_approval_roles.sql', '032_payroll_leave_integration.sql',
    '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql', '076_payslip_release.sql',
    '077_payroll_special_cases.sql', '078_salary_arrears.sql', '041_exit_management.sql', '079_final_dues.sql',
    '081_payroll_lines_deduction_columns.sql', '082_remove_employee_from_run.sql',
    'setup_attendance_system.sql', '037_attendance_rota.sql']);
  await db.exec(STUBS);
  for (const m of ['087_attendance_server_authority.sql', '088_attendance_sessions.sql',
                   '089_attendance_review_hr_fallback.sql', '090_away_plans.sql', '091_per_diem_by_hr.sql', '101_per_diem_payment_record.sql']) await db.exec(migration(m));
  const dept = async (name: string) => (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  comms = await dept('Communications');
  const other = await dept('Competitions');
  hr = await addUser(db, 'hr_admin');
  finance = await addUser(db, 'finance');
  hod = await addUser(db, 'hod', comms);
  emp = await addUser(db, 'employee', comms);
  emp2 = await addUser(db, 'employee', comms);
  emp3 = await addUser(db, 'employee', comms);
  outsider = await addUser(db, 'employee', other);
  await addUser(db, 'hod', other);
}, 90_000);

describe('who approves', () => {
  test('1 day in Kenya, no costs: HOD only, and HR is told', async () => {
    const p = await submit(emp, { start: plusDays(3) });
    expect([p.approval_tier, p.status, Number(p.total_days)]).toEqual(['hod', 'pending', 1]);
    expect(await notes(hod, 'Away plan to approve')).toHaveLength(1);
    const after = await decide(hod, p.id, true);
    expect(after.status).toBe('hr_approved');
    expect(await notes(hr, 'Away plan approved by HOD')).toHaveLength(1);
    expect(await notes(emp, 'Away plan approved')).toHaveLength(1);
  });

  test('several days or training: HOD, then HR', async () => {
    const p = await submit(emp, { type: 'training', start: plusDays(10), end: plusDays(12), dest: 'Kasarani' });
    expect(p.approval_tier).toBe('hod_hr');
    await expect(decide(hr, p.id, true)).rejects.toThrow(/waiting for the HOD/);   // HOD is at work
    expect((await decide(hod, p.id, true)).status).toBe('hod_approved');
    expect((await toDecide(hr)).map(r => r.id)).toContain(p.id);
    expect((await decide(hr, p.id, true)).status).toBe('hr_approved');
  });

  test('per diem (set by HR) or abroad: HOD, HR, then Finance, who may correct the per diem', async () => {
    let p = await submit(emp2, { type: 'official_travel', start: plusDays(20), end: plusDays(22), dest: 'Kisumu' });
    expect(p.approval_tier).toBe('hod_hr');
    p = await setPD(hr, p.id, null, 3, 6000);
    expect([p.approval_tier, p.per_diem_status, p.per_diem_activity]).toEqual(['hod_hr_finance', 'awaiting_finance', 'Custom rate']);
    expect(await notes(emp2, 'Per diem set by HR')).toHaveLength(1);
    await decide(hod, p.id, true);
    await expect(decide(finance, p.id, true)).rejects.toThrow(/waiting for HR/);
    expect((await decide(hr, p.id, true)).status).toBe('awaiting_finance');
    expect(await notes(finance, 'Away plan to approve (Finance)')).toHaveLength(1);
    const done = await decide(finance, p.id, true, null, { days: 2, rate: 5000 });
    expect([done.status, done.per_diem_status, Number(done.per_diem_days), Number(done.per_diem_rate)]).toEqual(['hr_approved', 'approved', 2, 5000]);
    const abroad = await submit(emp3, { start: plusDays(30), dest: 'Kampala', abroad: true });
    expect(abroad.approval_tier).toBe('hod_hr_finance');
  });

  test('nobody approves their own plan; declining needs a reason', async () => {
    const p = await submit(hod, { start: plusDays(40) });
    await expect(decide(hod, p.id, true)).rejects.toThrow(/your own plan/);
    // the HOD's own plan: HR steps in (there is no other HOD)
    expect((await toDecide(hr)).find(r => r.id === p.id)?.my_step).toBe('hod_by_hr');
    await expect(decide(hr, p.id, false, '')).rejects.toThrow(/reason/);
    expect((await decide(hr, p.id, false, 'Clashes with the AGM')).status).toBe('hod_rejected');
    expect((await notes(hod, 'Away plan declined'))[0].message).toMatch(/Clashes with the AGM/);
  });

  test('HOD on leave: HR decides, and that covers the HR step', async () => {
    const lt = await addLeaveType(db, 'Annual-away');
    await db.query(`INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, total_days, reason, status)
                    VALUES ($1, $2, current_date - 1, current_date + 1, 3, 'Away', 'approved')`, [hod, lt]);
    const p = await submit(emp3, { type: 'training', start: plusDays(50), end: plusDays(51) });
    expect(await notes(hr, 'Away plan to approve')).toHaveLength(2);   // HOD's away, so HR is asked (1st was the HOD's own plan)
    expect((await decide(hr, p.id, true)).status).toBe('hr_approved');
    await db.query(`DELETE FROM leave_requests WHERE user_id = $1`, [hod]);
  });
});

describe('rules for submitting', () => {
  test('plans are made before the day; emergencies up to 3 days after', async () => {
    await expect(submit(emp3, { start: plusDays(-1) })).rejects.toThrow(/before the day/);
    const e = await submit(emp3, { type: 'emergency', start: plusDays(-2), end: plusDays(-2), dest: 'Nakuru hospital' });
    expect([e.is_retrospective, e.is_urgent]).toEqual([true, true]);
    await expect(submit(emp3, { type: 'emergency', start: plusDays(-5) })).rejects.toThrow(/within 3 days/);
  });

  test('no overlapping plans', async () => {
    await expect(submit(emp, { start: plusDays(11) })).rejects.toThrow(/already have an away plan/);
  });

  test('no direct writes; you can cancel your own plan', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(
      `UPDATE ooo_requests SET status = 'hr_approved' WHERE user_id = $1`, [emp]))).rejects.toThrow(/permission denied/);
    const p = await submit(emp, { start: plusDays(70) });
    await asUser(db, emp, (tx) => tx.query(`SELECT away_plan_cancel($1)`, [p.id]));
    expect(await status(p.id)).toBe('cancelled');
  });
});

describe('team events', () => {
  let ev: string;
  test('a HOD puts people on an event: approved at once, and they are told', async () => {
    ev = (await asUser(db, hod, (tx) => tx.query<{ id: string }>(
      `SELECT away_event_save(NULL, 'U-17 trials', 'official_assignment', $1, $2, 'Nyayo', NULL, false, 0, $3) AS id`,
      [plusDays(80), plusDays(81), [emp, emp2]]))).rows[0].id;
    const plans = (await db.query<Row>(`SELECT user_id, status, source FROM ooo_requests WHERE assignment_id = $1 ORDER BY user_id`, [ev])).rows;
    expect(plans.map(p => p.status)).toEqual(['hr_approved', 'hr_approved']);
    expect(await notes(emp, 'You are on a team event')).toHaveLength(1);
  });

  test('a HOD can only add their own department', async () => {
    await expect(asUser(db, hod, (tx) => tx.query(
      `SELECT away_event_save(NULL, 'Cup final', 'official_assignment', $1, $1, 'Kasarani', NULL, false, 0, $2)`,
      [plusDays(90), [outsider]]))).rejects.toThrow(/only add people from your department/);
    await expect(asUser(db, hod, (tx) => tx.query(
      `SELECT away_event_save(NULL, 'Cup final', 'official_assignment', $1, $1, 'Kasarani', NULL, false, 0, $2)`,
      [plusDays(90), [hod]]))).rejects.toThrow(/Add yourself with your own away plan/);
  });

  test('taking someone off cancels their plan; they cannot cancel it themselves', async () => {
    const mine = (await db.query<{ id: string }>(`SELECT id FROM ooo_requests WHERE assignment_id = $1 AND user_id = $2`, [ev, emp])).rows[0].id;
    await expect(asUser(db, emp, (tx) => tx.query(`SELECT away_plan_cancel($1)`, [mine]))).rejects.toThrow(/Ask them to take you off/);
    await asUser(db, hod, (tx) => tx.query(
      `SELECT away_event_save($1, 'U-17 trials', 'official_assignment', $2, $3, 'Nyayo', NULL, false, 0, $4)`,
      [ev, plusDays(80), plusDays(81), [emp2]]));
    expect(await status(mine)).toBe('cancelled');
  });

  test('only HR sets an event per diem; such an event waits for Finance only', async () => {
    await expect(asUser(db, hod, (tx) => tx.query(
      `SELECT away_event_save(NULL, 'Coaching clinic', 'training', $1, $2, 'Mombasa', NULL, false, 4000, $3)`,
      [plusDays(100), plusDays(102), [emp3]]))).rejects.toThrow(/Per diem is set by HR/);
    const id = (await asUser(db, hr, (tx) => tx.query<{ id: string }>(
      `SELECT away_event_save(NULL, 'Coaching clinic', 'training', $1, $2, 'Mombasa', NULL, false, 4000, $3) AS id`,
      [plusDays(100), plusDays(102), [emp3]]))).rows[0].id;
    const p = (await db.query<Row>(`SELECT id, status, per_diem_days FROM ooo_requests WHERE assignment_id = $1`, [id])).rows[0];
    expect([p.status, Number(p.per_diem_days)]).toEqual(['awaiting_finance', 3]);
    expect((await toDecide(finance)).map(r => r.id)).toContain(p.id);
    expect((await decide(finance, p.id, true)).status).toBe('hr_approved');
  });
});

describe('signing in while away', () => {
  test('a Field sign-in on an approved plan needs no confirmation, is not late, and takes the plan\'s place', async () => {
    const p = await submit(emp3, { start: today(), dest: 'Kasarani stadium' });
    await decide(hod, p.id, true);
    const day = (await asUser(db, emp3, (tx) => tx.query<Row>(
      `SELECT * FROM attendance_sign_in('field', -1.2276, 36.8908, NULL, 'selfies/x.jpg', NULL, NULL, NULL, NULL, NULL)`))).rows[0];
    expect([day.needs_review, day.status]).toEqual([false, 'present']);
    const s = (await db.query<Row>(`SELECT place, needs_review FROM attendance_sessions WHERE user_id = $1`, [emp3])).rows[0];
    expect([s.place, s.needs_review]).toEqual(['Kasarani stadium', false]);
    expect(await notes(hod, 'Field sign-in to confirm')).toHaveLength(0);
  });

  test('without a plan, Field still needs the HOD', async () => {
    const day = (await asUser(db, emp2, (tx) => tx.query<Row>(
      `SELECT * FROM attendance_sign_in('field', -1.2276, 36.8908, NULL, 'selfies/x.jpg', NULL, NULL, NULL, 'Nyayo', NULL)`))).rows[0];
    expect(day.needs_review).toBe(true);
  });
});

describe('per diem into payroll', () => {
  test('approved per diem goes into the run for the month the plan ends, once', async () => {
    const end = new Date(plusDays(22));
    const run = (await db.query<{ id: string }>(
      `INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [end.getUTCFullYear(), end.getUTCMonth() + 1])).rows[0].id;
    const claim = async () => (await asUser(db, hr, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_per_diem($1)`, [run]))).rows;
    const rows = await claim();
    const mine = rows.find(r => r.user_id === emp2)!;
    expect([Number(mine.days), Number(mine.amount), mine.plans]).toEqual([2, 10000, 1]);
    expect((await claim()).find(r => r.user_id === emp2)).toEqual(mine);   // recompute: same
    // a second run for the same month does not pay it again
    await db.query(`UPDATE payroll_runs SET status = 'approved' WHERE id = $1`, [run]);
    const run2 = (await db.query<{ id: string }>(
      `INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [end.getUTCFullYear() + 1, end.getUTCMonth() + 1])).rows[0].id;
    const again = (await asUser(db, hr, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_per_diem($1)`, [run2]))).rows;
    expect(again.find(r => r.user_id === emp2)).toBeUndefined();
  });

  test('only HR computes payroll; per diem marked "paid separately" stays out', async () => {
    const run = (await db.query<{ id: string }>(`SELECT id FROM payroll_runs WHERE status = 'draft' LIMIT 1`)).rows[0].id;
    await expect(asUser(db, finance, (tx) => tx.query(`SELECT * FROM claim_payroll_per_diem($1)`, [run]))).rejects.toThrow(/Only HR/);
    const p = await submit(emp, { type: 'official_travel', start: plusDays(5), end: plusDays(6), dest: 'Eldoret' });
    await setPD(hr, p.id, null, 2, 3000);
    await decide(hod, p.id, true); await decide(hr, p.id, true);
    expect((await decide(finance, p.id, true, 'Paid in cash', { viaPayroll: false })).per_diem_via_payroll).toBe(false);
    const end = new Date(plusDays(6));
    const run3 = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [end.getUTCFullYear() + 2, end.getUTCMonth() + 1])).rows[0].id;
    const rows = (await asUser(db, hr, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_per_diem($1)`, [run3]))).rows;
    expect(rows.find(r => r.user_id === emp)).toBeUndefined();
  });

  test('someone taken off the run keeps their per diem for the next run', async () => {
    const end = new Date(plusDays(102));   // emp3's coaching clinic, 3 × 4,000
    // earlier tests' draft runs (in later years) already claimed it; close them
    await db.query(`UPDATE payroll_runs SET status = 'approved' WHERE status = 'draft'`);
    await db.query(`UPDATE ooo_requests SET per_diem_run_id = NULL WHERE user_id = $1`, [emp3]);
    const run = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [end.getUTCFullYear() + 3, end.getUTCMonth() + 1])).rows[0].id;
    const claimed = (await asUser(db, hr, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_per_diem($1)`, [run]))).rows;
    expect(Number(claimed.find(r => r.user_id === emp3)!.amount)).toBe(12000);
    await db.query(`INSERT INTO payroll_run_exclusions (run_id, user_id, reason) VALUES ($1, $2, 'Joins next month')`, [run, emp3]);
    const held = (await db.query<{ n: number }>(`SELECT count(*)::int n FROM ooo_requests WHERE per_diem_run_id = $1 AND user_id = $2`, [run, emp3])).rows[0].n;
    expect(held).toBe(0);
    const again = (await asUser(db, hr, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_per_diem($1)`, [run]))).rows;
    expect(again.find(r => r.user_id === emp3)).toBeUndefined();
  });
});

describe('HR sets per diem from the rates list', () => {
  let rateId: string;
  test('only HR keeps the rates list; everyone can read it', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(
      `INSERT INTO per_diem_rates (activity, rate) VALUES ('Match commissioner', 5000)`))).rejects.toThrow(/row-level security|permission/);
    rateId = (await asUser(db, hr, (tx) => tx.query<{ id: string }>(
      `INSERT INTO per_diem_rates (activity, rate) VALUES ('Match commissioner', 5000) RETURNING id`))).rows[0].id;
    const seen = (await asUser(db, emp, (tx) => tx.query<Row>(`SELECT activity, rate FROM per_diem_rates`))).rows;
    expect(seen.map(r => [r.activity, Number(r.rate)])).toEqual([['Match commissioner', 5000]]);
  });

  test('staff cannot set per diem; HR cannot exceed the plan days or set their own', async () => {
    const p = await submit(emp, { start: plusDays(120) });
    await expect(setPD(emp, p.id, rateId, 1)).rejects.toThrow(/Only HR sets per diem/);
    await expect(setPD(hr, p.id, rateId, 2)).rejects.toThrow(/cannot be more than the 1 day/);
    const mine = await submit(hr, { start: plusDays(120) });
    await expect(setPD(hr, mine.id, rateId, 1)).rejects.toThrow(/Another HR person/);
  });

  test('added after the HOD approved a 1-day plan: plan stays approved, Finance confirms the per diem, then payroll pays it', async () => {
    const p = await submit(emp3, { start: plusDays(130), dest: 'Machakos' });
    await decide(hod, p.id, true);
    const set = await setPD(hr, p.id, rateId, 1);
    expect([set.status, set.per_diem_status, set.per_diem_activity, Number(set.per_diem_rate)])
      .toEqual(['hr_approved', 'awaiting_finance', 'Match commissioner', 5000]);
    expect(await notes(finance, 'Per diem to approve (Finance)')).toHaveLength(1);

    const end = new Date(plusDays(130));
    await db.query(`UPDATE payroll_runs SET status = 'approved' WHERE status = 'draft'`);
    const run = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
      [end.getUTCFullYear() + 5, end.getUTCMonth() + 1])).rows[0].id;
    // claims, then tells whether this plan is in the run
    const claim = async () => { await asUser(db, hr, (tx) => tx.query(`SELECT * FROM claim_payroll_per_diem($1)`, [run]));
      return (await db.query<{ r: string | null }>(`SELECT per_diem_run_id r FROM ooo_requests WHERE id = $1`, [p.id])).rows[0].r; };
    expect(await claim()).toBeNull();                    // not until Finance approves

    expect((await toDecide(finance)).find(r => r.id === p.id)?.my_step).toBe('finance');
    const ok = await decide(finance, p.id, true);
    expect([ok.status, ok.per_diem_status]).toEqual(['hr_approved', 'approved']);
    expect(await notes(emp3, 'Per diem approved')).toHaveLength(1);
    expect(await claim()).toBe(run);
  });

  test('Finance declining only the per diem keeps the plan approved', async () => {
    const p = await submit(emp2, { start: plusDays(140) });
    await decide(hod, p.id, true);
    await setPD(hr, p.id, rateId, 1);
    const no = await decide(finance, p.id, false, 'Not a per diem activity');
    expect([no.status, no.per_diem_status]).toEqual(['hr_approved', 'rejected']);
  });

  test('removing per diem from a plan waiting only for Finance approves it', async () => {
    const p = await submit(emp, { type: 'training', start: plusDays(150), end: plusDays(151) });
    await setPD(hr, p.id, rateId, 2);
    await decide(hod, p.id, true);
    expect((await decide(hr, p.id, true)).status).toBe('awaiting_finance');
    const cleared = await setPD(hr, p.id, null, 0);
    expect([cleared.status, cleared.per_diem_status]).toEqual(['hr_approved', 'none']);
  });
});

describe('recording per diem paid separately (101)', () => {
  test('Finance records the voucher; the employee is told; payroll-paid per diem is refused', async () => {
    const p = await submit(emp2, { type: 'official_travel', start: plusDays(160), end: plusDays(161), dest: 'Nyeri' });
    await setPD(hr, p.id, null, 2, 4000);
    await decide(hod, p.id, true); await decide(hr, p.id, true);
    await decide(finance, p.id, true, null, { viaPayroll: false });
    const pay = (uid: string, method = 'mpesa', ref = 'sk12abc', on: string = today()) =>
      asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM away_per_diem_mark_paid($1, $2, $3, $4, 'Paid at Kasarani')`,
        [p.id, method, ref, on])).then(r => r.rows[0]);
    await expect(pay(hr)).rejects.toThrow(/Only Finance/);
    await expect(pay(finance, 'mpesa', ' ')).rejects.toThrow(/reference/);
    await expect(pay(finance, 'mpesa', 'SK12ABC', plusDays(3))).rejects.toThrow(/not in the future/);
    const done = await pay(finance);
    expect([done.per_diem_paid_method, done.per_diem_paid_ref, done.per_diem_paid_by]).toEqual(['mpesa', 'SK12ABC', finance]);
    expect((await notes(emp2, 'Per diem paid'))[0].message).toMatch(/KES 8,000\.00 .*mpesa .*reference SK12ABC/);

    const viaPayroll = await submit(emp3, { type: 'official_travel', start: plusDays(170), end: plusDays(170), dest: 'Thika' });
    await setPD(hr, viaPayroll.id, null, 1, 3000);
    await decide(hod, viaPayroll.id, true); await decide(hr, viaPayroll.id, true); await decide(finance, viaPayroll.id, true);
    await expect(asUser(db, finance, (tx) => tx.query(`SELECT away_per_diem_mark_paid($1, 'cash', 'V-001', current_date)`, [viaPayroll.id])))
      .rejects.toThrow(/paid through payroll/);
  });
});
