// 103_overtime_to_payroll.sql: approved overtime is priced into the payroll
// run; nobody approves their own; staff can't change approvals.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, emp: string, emp2: string;
let runId: string;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;
const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  CREATE TABLE IF NOT EXISTS office_locations (id serial PRIMARY KEY, name varchar(100) NOT NULL, latitude numeric(10,8) NOT NULL,
    longitude numeric(11,8) NOT NULL, radius integer NOT NULL DEFAULT 100, is_active boolean DEFAULT true);
  ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS selfie_url text, ADD COLUMN IF NOT EXISTS face_match_score float,
    ADD COLUMN IF NOT EXISTS face_verified_auto boolean;
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;
// A Wednesday and a Saturday in the past month (always inside the run's month below)
const now = new Date(Date.now() + 3 * 3600_000);
const runYear = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
const runMonth = now.getUTCMonth() === 0 ? 12 : now.getUTCMonth();          // last month
const dayOfLastMonth = (dow: number) => {                                    // first such weekday of last month
  const d = new Date(Date.UTC(runYear, runMonth - 1, 1));
  while (d.getUTCDay() !== dow) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const WED = dayOfLastMonth(3), SAT = dayOfLastMonth(6);

const submit = (uid: string, date: string, start: string, end: string, type = 'weekday') =>
  asUser(db, uid, (tx) => tx.query<Row>(
    `INSERT INTO overtime_requests (user_id, employee_id, date, start_time, end_time, reason, overtime_type)
     SELECT id, employee_id, $2, $3, $4, 'Match day ticketing', $5 FROM users_profile WHERE id = $1 RETURNING *`,
    [uid, date, start, end, type])).then(r => r.rows[0]);
const decide = (uid: string, id: unknown, approve: boolean, comment: string | null = null) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM overtime_decide($1, $2, $3)`, [id, approve, comment])).then(r => r.rows[0]);
const claim = (uid = hr) => asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM claim_payroll_overtime($1)`, [runId])).then(r => r.rows);

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '030_payroll_foundation.sql', '031_payroll_approval_roles.sql',
    '032_payroll_leave_integration.sql', '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql',
    '076_payslip_release.sql', '077_payroll_special_cases.sql', '078_salary_arrears.sql', '041_exit_management.sql',
    '079_final_dues.sql', '081_payroll_lines_deduction_columns.sql', '082_remove_employee_from_run.sql',
    'setup_attendance_system.sql', '022_field_assignments.sql', '037_attendance_rota.sql', '084_payroll_attendance.sql',
    '062_overtime.sql']);
  await db.exec(STUBS);
  for (const m of ['087_attendance_server_authority.sql', '088_attendance_sessions.sql', '089_attendance_review_hr_fallback.sql',
                   '103_overtime_to_payroll.sql']) await db.exec(migration(m));
  const dept = (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ('Competitions') RETURNING id`)).rows[0].id;
  hr = await addUser(db, 'hr_admin');
  hod = await addUser(db, 'hod', dept);
  emp = await addUser(db, 'employee', dept);
  emp2 = await addUser(db, 'employee', dept);
  await db.query(`UPDATE users_profile SET basic_salary = 97500 WHERE id IN ($1, $2)`, [emp, emp2]);   // 97,500 / 195 = 500 an hour
  runId = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES ($1, $2, 'draft') RETURNING id`,
    [runYear, runMonth])).rows[0].id;
}, 90_000);

describe('requests', () => {
  test('staff cannot submit an approved request or change one afterwards', async () => {
    const r = await asUser(db, emp, (tx) => tx.query<Row>(
      `INSERT INTO overtime_requests (user_id, employee_id, date, start_time, end_time, reason, hod_status, hr_status)
       SELECT id, employee_id, $2, '17:00', '19:00', 'Sneaky approval', 'approved', 'approved' FROM users_profile WHERE id = $1 RETURNING *`,
      [emp, WED])).then(x => x.rows[0]);
    expect([r.status, r.hod_status, r.hr_status]).toEqual(['pending', 'pending', 'pending']);
    const upd = await asUser(db, emp, (tx) => tx.query(`UPDATE overtime_requests SET hr_status = 'approved' WHERE id = $1`, [r.id])).catch((e: Error) => e);
    expect(upd instanceof Error ? upd.message : 'no error').toMatch(/permission denied/);
    await asUser(db, emp, (tx) => tx.query(`SELECT overtime_cancel($1)`, [r.id]));
    expect((await db.query<Row>(`SELECT status FROM overtime_requests WHERE id = $1`, [r.id])).rows[0].status).toBe('cancelled');
  });

  test('the date decides weekend overtime', async () => {
    expect((await submit(emp, SAT, '09:00', '13:00', 'weekday')).overtime_type).toBe('weekend');
  });
});

describe('approvals', () => {
  test('HOD then HR; nobody approves their own; HR waits for the HOD', async () => {
    const r = await submit(emp, WED, '17:00', '20:00');
    await expect(decide(hr, r.id, true)).rejects.toThrow(/waiting for the employee's HOD/);
    expect((await decide(hod, r.id, true)).status).toBe('hod_approved');
    expect((await decide(hr, r.id, true)).status).toBe('approved');
    const own = await submit(hod, WED, '18:00', '20:00');
    await expect(decide(hod, own.id, true)).rejects.toThrow(/your own overtime/);
    await expect(decide(hod, (await submit(emp2, WED, '17:00', '18:00')).id, false, '')).rejects.toThrow(/reason/);
  });
});

describe('into payroll', () => {
  test('approved overtime is priced into the run: hours × basic/195 × multiplier', async () => {
    const sat = (await db.query<{ id: string }>(`SELECT id FROM overtime_requests WHERE user_id = $1 AND overtime_type = 'weekend'`, [emp])).rows[0].id;
    await decide(hod, sat, true); await decide(hr, sat, true);
    const rows = await claim();
    const mine = rows.find(r => r.user_id === emp)!;
    // weekday 3 h × 500 × 1.5 = 2,250; Saturday 4 h × 500 × 2 = 4,000
    expect([Number(mine.hours), Number(mine.amount), mine.requests]).toEqual([7, 6250, 2]);
    const priced = (await db.query<Row>(`SELECT hourly_rate, rate_multiplier, overtime_amount FROM overtime_requests WHERE id = $1`, [sat])).rows[0];
    expect([Number(priced.hourly_rate), Number(priced.rate_multiplier), Number(priced.overtime_amount)]).toEqual([500, 2, 4000]);
  });

  test('recompute gives the same; only HR computes', async () => {
    expect(Number((await claim()).find(r => r.user_id === emp)!.amount)).toBe(6250);
    await expect(claim(hod)).rejects.toThrow(/Only HR/);
  });

  test('taking someone off the run releases their overtime for the next run', async () => {
    await db.query(`INSERT INTO payroll_run_exclusions (run_id, user_id, reason) VALUES ($1, $2, 'Next month')`, [runId, emp]);
    const left = (await db.query(`SELECT 1 FROM overtime_requests WHERE included_in_payroll_run = $1 AND user_id = $2`, [runId, emp])).rows;
    expect(left).toHaveLength(0);
  });
});
