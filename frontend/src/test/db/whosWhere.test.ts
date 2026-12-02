// 092_whos_where.sql: one row per staff member — where they are and why.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addLeaveType, addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, ceo: string, emp: string;
let inOffice: string, inField: string, signedOut: string, onLeave: string, away: string, pending: string, untracked: string, nothing: string, otherDept: string;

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
  UPDATE attendance_settings SET work_start_time = '23:59', late_threshold_minutes = 0;
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;

const nairobi = (plus = 0) => new Date(Date.now() + 3 * 3600_000 + plus * 86400_000);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const today = iso(nairobi());
const isWeekend = [0, 6].includes(nairobi().getUTCDay());
// next Wednesday (always a weekday, always in the future)
const nextWed = (() => { const d = nairobi(1); while (d.getUTCDay() !== 3) d.setUTCDate(d.getUTCDate() + 1); return iso(d); })();

const where = (uid: string, date: string | null = null) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM whos_where($1)`, [date])).then(r => r.rows);
const stateOf = (rows: Row[], uid: string) => rows.find(r => r.user_id === uid);
const plan = (uid: string, start: string, end: string, status: string, dest: string) => db.query(
  `INSERT INTO ooo_requests (user_id, employee_id, absence_type, start_date, end_date, total_days, reason, status, destination)
   SELECT id, employee_id, 'official_assignment', $2, $3, 1, 'Match', $4, $5 FROM users_profile WHERE id = $1`,
  [uid, start, end, status, dest]);

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '023_fix_ooo_fk_to_profiles.sql', '024_ooo_remove_leave_types.sql',
    '025_ooo_assignments.sql', '026_ooo_employee_cancel_policy.sql', '052_fix_ooo_grants.sql',
    '030_payroll_foundation.sql', '031_payroll_approval_roles.sql', '032_payroll_leave_integration.sql',
    '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql', '076_payslip_release.sql',
    '077_payroll_special_cases.sql', '078_salary_arrears.sql', '041_exit_management.sql', '079_final_dues.sql',
    '081_payroll_lines_deduction_columns.sql', '082_remove_employee_from_run.sql',
    'setup_attendance_system.sql', '022_field_assignments.sql', '037_attendance_rota.sql', '084_payroll_attendance.sql']);
  await db.exec(STUBS);
  for (const m of ['087_attendance_server_authority.sql', '088_attendance_sessions.sql', '089_attendance_review_hr_fallback.sql',
                   '090_away_plans.sql', '091_per_diem_by_hr.sql', '092_whos_where.sql']) await db.exec(migration(m));

  const dept = async (name: string) => (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  const comms = await dept('Communications');
  const fin = await dept('Finance');
  hr = await addUser(db, 'hr_admin');
  ceo = await addUser(db, 'ceo');
  hod = await addUser(db, 'hod', comms);
  emp = await addUser(db, 'employee', comms);
  inOffice = await addUser(db, 'employee', comms);
  inField = await addUser(db, 'employee', comms);
  signedOut = await addUser(db, 'employee', comms);
  onLeave = await addUser(db, 'employee', comms);
  away = await addUser(db, 'employee', comms);
  pending = await addUser(db, 'employee', comms);
  untracked = await addUser(db, 'employee', comms);
  nothing = await addUser(db, 'employee', comms);
  otherDept = await addUser(db, 'employee', fin);

  const signIn = (uid: string, mode: string, lat: number, lng: number, place: string | null) =>
    asUser(db, uid, (tx) => tx.query(`SELECT attendance_sign_in($1, $2, $3, NULL, 'selfies/x.jpg', NULL, NULL, NULL, $4, NULL)`,
      [mode, lat, lng, place]));
  await signIn(inOffice, 'office', -1.3003, 36.8, null);
  await signIn(inField, 'field', -1.2276, 36.8908, 'Kasarani, U-17 match');
  await signIn(signedOut, 'office', -1.3003, 36.8, null);
  await asUser(db, signedOut, (tx) => tx.query(`SELECT attendance_sign_out(-1.3003, 36.8)`));

  const lt = await addLeaveType(db, 'Annual');
  await db.query(`INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, total_days, reason, status)
                  VALUES ($1, $2, $3, $3, 1, 'Rest', 'approved')`, [onLeave, lt, today]);
  await plan(away, today, nextWed, 'hr_approved', 'Kisumu');
  await plan(pending, today, today, 'pending', 'Nakuru');
  await db.query(`UPDATE users_profile SET attendance_tracked = false WHERE id = $1`, [untracked]);
}, 90_000);

describe('today', () => {
  test('each person shows where they are and why', async () => {
    const rows = await where(hr);
    const s = (uid: string) => { const r = stateOf(rows, uid)!; return [r.state, r.detail]; };
    expect(s(inOffice)).toEqual(['office', 'Kandanda House']);
    expect(s(inField)).toEqual(['field', 'Kasarani, U-17 match']);
    expect(s(signedOut)).toEqual(['signed_out', 'Was in the office']);
    expect(s(onLeave)[0]).toBe('leave');
    expect(s(onLeave)[1]).toMatch(/^Annual until /);
    expect(s(away)[0]).toBe('away');
    expect(s(away)[1]).toMatch(/^field work \/ event — Kisumu \(until /);
    expect(stateOf(rows, inField)!.since).not.toBeNull();
    expect(stateOf(rows, inField)!.needs_review).toBe(true);    // field without a plan: HOD to confirm
  });

  test('nothing recorded: not in (or day off at the weekend); pending plans are noted', async () => {
    const rows = await where(hr);
    expect(stateOf(rows, nothing)!.state).toBe(isWeekend ? 'day_off' : 'not_in');
    const p = stateOf(rows, pending)!;
    expect(p.state).toBe(isWeekend ? 'day_off' : 'not_in');
    expect(p.plan_note).toBe('Away plan waiting for approval: Nakuru');
    expect(stateOf(rows, untracked)!.state).toBe(isWeekend ? 'day_off' : 'not_tracked');
  });
});

describe('another day', () => {
  test('a future weekday shows plans; a rota day off shows as day off', async () => {
    await db.query(`INSERT INTO staff_rota (user_id, rota_date, is_day_off) VALUES ($1, $2, true)`, [nothing, nextWed]);
    const rows = await where(hr, nextWed);
    expect(stateOf(rows, away)!.state).toBe('away');
    expect(stateOf(rows, inOffice)!.state).toBe('not_in');
    expect([stateOf(rows, nothing)!.state, stateOf(rows, nothing)!.detail]).toEqual(['day_off', 'Rota day off']);
  });
});

describe('who can see', () => {
  test('HR and the CEO see everyone; a HOD sees only their department', async () => {
    expect(stateOf(await where(hr), otherDept)).toBeDefined();
    expect(stateOf(await where(ceo), otherDept)).toBeDefined();
    const mine = await where(hod);
    expect(stateOf(mine, otherDept)).toBeUndefined();
    expect(stateOf(mine, inOffice)).toBeDefined();
  });

  test('staff cannot', async () => {
    await expect(where(emp)).rejects.toThrow(/Only HR, HODs/);
  });
});
