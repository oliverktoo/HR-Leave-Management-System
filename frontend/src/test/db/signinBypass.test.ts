// 094_signin_cannot_be_bypassed.sql: office sign-in always checks location,
// a selfie is always needed, a second sign-in adds a session, and nobody
// (HR included) can write their own attendance directly.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, emp: string, other: string;

const NEAR = { lat: -1.3003, lng: 36.8 };      // ~33 m from the office
const FAR = { lat: -1.2276, lng: 36.8908 };    // ~13 km away
const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  INSERT INTO system_settings VALUES (1, false);           -- the setting is OFF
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
const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

const signIn = (uid: string, mode: string, p: { lat?: number | null; lng?: number | null; selfie?: string | null; place?: string } = {}) =>
  asUser(db, uid, (tx) => tx.query<Row>(
    `SELECT * FROM attendance_sign_in($1, $2, $3, NULL, $4, NULL, NULL, NULL, $5, NULL)`,
    [mode, p.lat === undefined ? NEAR.lat : p.lat, p.lng === undefined ? NEAR.lng : p.lng,
     p.selfie === undefined ? 'selfies/x.jpg' : p.selfie, p.place ?? null])).then(r => r.rows[0]);
const signOut = (uid: string) => asUser(db, uid, (tx) => tx.query(`SELECT attendance_sign_out($1, $2)`, [FAR.lat, FAR.lng]));

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '023_fix_ooo_fk_to_profiles.sql', '024_ooo_remove_leave_types.sql',
    '025_ooo_assignments.sql', '026_ooo_employee_cancel_policy.sql', '052_fix_ooo_grants.sql',
    '030_payroll_foundation.sql', '031_payroll_approval_roles.sql', '032_payroll_leave_integration.sql',
    '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql', '076_payslip_release.sql',
    '077_payroll_special_cases.sql', '078_salary_arrears.sql', '041_exit_management.sql', '079_final_dues.sql',
    '081_payroll_lines_deduction_columns.sql', '082_remove_employee_from_run.sql',
    'setup_attendance_system.sql', '037_attendance_rota.sql']);
  await db.exec(STUBS);
  for (const m of ['087_attendance_server_authority.sql', '088_attendance_sessions.sql', '089_attendance_review_hr_fallback.sql',
                   '090_away_plans.sql', '091_per_diem_by_hr.sql', '094_signin_cannot_be_bypassed.sql']) await db.exec(migration(m));
  const dept = (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ('Communications') RETURNING id`)).rows[0].id;
  hr = await addUser(db, 'hr_admin');
  emp = await addUser(db, 'employee', dept);
  other = await addUser(db, 'employee', dept);
}, 90_000);

describe('office sign-in checks the location even with the setting off', () => {
  test('away from the office is refused, with a pointer to Field', async () => {
    await expect(signIn(emp, 'office', FAR)).rejects.toThrow(/sign in at the office.*or choose Field/);
  });
  test('no location is refused', async () => {
    await expect(signIn(emp, 'office', { lat: null, lng: null })).rejects.toThrow(/location is needed/);
  });
  test('a selfie is required', async () => {
    await expect(signIn(emp, 'office', { selfie: null })).rejects.toThrow(/selfie is required/);
    await expect(signIn(emp, 'office', { selfie: '  ' })).rejects.toThrow(/selfie is required/);
  });
  test('at the office it works', async () => {
    expect((await signIn(emp, 'office')).location).toMatch(/^Kandanda House/);
  });
});

describe('a second sign-in the same day adds a session', () => {
  test('the morning session is kept', async () => {
    await signOut(emp);
    await signIn(emp, 'field', { ...FAR, place: 'Nyayo, U-17 match' });
    const s = (await db.query<Row>(`SELECT mode, ended_at IS NULL AS open FROM attendance_sessions WHERE user_id = $1 ORDER BY started_at`, [emp])).rows;
    expect(s).toEqual([{ mode: 'office', open: false }, { mode: 'field', open: true }]);
    expect((await db.query(`SELECT 1 FROM attendance_records WHERE user_id = $1 AND date = $2`, [emp, today])).rows).toHaveLength(1);
  });
});

describe('nobody writes their own attendance directly', () => {
  test('HR cannot insert, change or delete their own record', async () => {
    await expect(asUser(db, hr, (tx) => tx.query(
      `INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, date, status)
       VALUES ($1, 'X', 'HR', now(), $2, 'present')`, [hr, today]))).rejects.toThrow(/Sign in and out with the Sign In button/);
    await signIn(hr, 'office');
    await expect(asUser(db, hr, (tx) => tx.query(
      `UPDATE attendance_records SET check_in_time = now() - interval '3 hours' WHERE user_id = $1`, [hr]))).rejects.toThrow(/Sign In button/);
    await expect(asUser(db, hr, (tx) => tx.query(`DELETE FROM attendance_records WHERE user_id = $1`, [hr]))).rejects.toThrow(/Sign In button/);
    await expect(asUser(db, hr, (tx) => tx.query(`DELETE FROM attendance_sessions WHERE user_id = $1`, [hr]))).rejects.toThrow(/Sign In button|permission denied/);
  });

  test('HR can still correct someone else\'s record', async () => {
    await signIn(other, 'office');
    await asUser(db, hr, (tx) => tx.query(`UPDATE attendance_records SET notes = 'Corrected by HR' WHERE user_id = $1`, [other]));
    expect((await db.query<Row>(`SELECT notes FROM attendance_records WHERE user_id = $1`, [other])).rows[0].notes).toBe('Corrected by HR');
  });

  test('staff cannot write directly at all (nothing changes)', async () => {
    const r = await asUser(db, other, (tx) => tx.query(
      `UPDATE attendance_records SET check_in_time = now() - interval '5 hours' WHERE user_id = $1`, [other]))
      .catch((e: Error) => e);
    if (!(r instanceof Error)) expect(r.affectedRows ?? 0).toBe(0);
    await expect(asUser(db, other, (tx) => tx.query(
      `INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, date, status)
       VALUES ($1, 'X', 'Y', now(), '2026-01-05', 'present')`, [other]))).rejects.toThrow(/Sign In button|row-level|permission denied/);
  });
});
