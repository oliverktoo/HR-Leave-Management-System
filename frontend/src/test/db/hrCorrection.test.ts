// 096_attendance_hr_correction.sql: HR corrections change the sessions, so the
// worked hours follow (reported: corrected times did not change the hours).
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hr2: string, emp: string, multi: string, legacy: string;

const NEAR = { lat: -1.3003, lng: 36.8 };
const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  INSERT INTO system_settings VALUES (1, NULL);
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
const at = (hhmm: string, d = today) => `${d}T${hhmm}:00+03:00`;

const signIn = (uid: string, mode = 'office', place: string | null = null) => asUser(db, uid, (tx) => tx.query(
  `SELECT attendance_sign_in($1, $2, $3, NULL, 'selfies/x.jpg', NULL, NULL, NULL, $4, NULL)`, [mode, NEAR.lat, NEAR.lng, place]));
const signOut = (uid: string) => asUser(db, uid, (tx) => tx.query(`SELECT attendance_sign_out($1, $2)`, [NEAR.lat, NEAR.lng]));
const correct = (by: string, id: unknown, inAt: string, outAt: string | null, reason = 'Forgot to sign in on time', status: string | null = null) =>
  asUser(db, by, (tx) => tx.query<Row>(`SELECT * FROM attendance_correct_day($1, $2, $3, $4, $5)`, [id, inAt, outAt, status, reason]))
    .then(r => r.rows[0]);
const dayOf = async (uid: string) => (await db.query<Row>(`SELECT * FROM attendance_records WHERE user_id = $1 AND date = $2`, [uid, today])).rows[0];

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
                   '090_away_plans.sql', '091_per_diem_by_hr.sql', '094_signin_cannot_be_bypassed.sql',
                   '095_keep_presession_day.sql', '096_attendance_hr_correction.sql']) await db.exec(migration(m));
  const dept = (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ('ICT') RETURNING id`)).rows[0].id;
  hr = await addUser(db, 'hr_admin');
  hr2 = await addUser(db, 'hr_admin');
  emp = await addUser(db, 'employee', dept);
  multi = await addUser(db, 'employee', dept);
  legacy = await addUser(db, 'employee', dept);
}, 90_000);

describe('a day with one session', () => {
  test('correcting the times changes the worked hours (the reported problem)', async () => {
    await signIn(emp);
    await signOut(emp);
    const before = await dayOf(emp);
    expect(Number(before.work_hours)).toBeLessThan(0.1);
    const after = await correct(hr, before.id, at('08:00'), at('17:00'));
    expect(Number(after.work_hours)).toBe(9);
    expect(after.notes).toMatch(/Corrected by .*: Forgot to sign in on time/);
    const s = (await db.query<Row>(`SELECT review_decision FROM attendance_sessions WHERE user_id = $1`, [emp])).rows[0];
    expect(s.review_decision).toBe('approved');
    const n = (await db.query<Row>(`SELECT message FROM notifications WHERE user_id = $1 AND title = 'Your attendance was corrected'`, [emp])).rows;
    expect(n[0].message).toMatch(/08:00 – 17:00, 9(\.00)? h/);
  });

  test('a later recalculation keeps the corrected times', async () => {
    const d = await dayOf(emp);
    await db.query(`SELECT att_refresh_day($1)`, [d.id]);
    expect(Number((await dayOf(emp)).work_hours)).toBe(9);
  });

  test('status can be corrected too', async () => {
    const d = await dayOf(emp);
    expect((await correct(hr, d.id, at('08:00'), at('17:00'), 'Was at a meeting first', 'present')).status).toBe('present');
  });
});

describe('a day with several sessions', () => {
  test('sign-in moves the first session, sign-out the last; the hours add up', async () => {
    await signIn(multi);
    await signOut(multi);
    await signIn(multi, 'field', 'Nyayo, U-17 match');
    await signOut(multi);
    const d = await dayOf(multi);
    // put the sessions at 09:00–12:00 and 14:00–16:00 first
    const ids = (await db.query<{ id: string }>(`SELECT id FROM attendance_sessions WHERE record_id = $1 ORDER BY started_at`, [d.id])).rows;
    await db.query(`UPDATE attendance_sessions SET started_at = $2, ended_at = $3 WHERE id = $1`, [ids[0].id, at('09:00'), at('12:00')]);
    await db.query(`UPDATE attendance_sessions SET started_at = $2, ended_at = $3, needs_review = false WHERE id = $1`, [ids[1].id, at('14:00'), at('16:00')]);
    const after = await correct(hr, d.id, at('08:00'), at('17:00'));
    expect(Number(after.work_hours)).toBe(7);          // 08:00–12:00 + 14:00–17:00
  });

  test('a sign-in after the first session ended is refused with the time', async () => {
    const d = await dayOf(multi);
    await expect(correct(hr, d.id, at('12:30'), at('17:00'))).rejects.toThrow(/before the first session ended \(12:00\)/);
  });
});

describe('rules', () => {
  test('a day from before sessions: the day itself is corrected', async () => {
    await db.query(`INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, check_out_time, date, status)
                    SELECT id, employee_id, 'X', $2, $3, $4, 'present' FROM users_profile WHERE id = $1`,
                   [legacy, at('10:00'), at('11:00'), today]);
    const d = await dayOf(legacy);
    expect(Number((await correct(hr, d.id, at('08:30'), at('16:30'))).work_hours)).toBe(8);
  });

  test('only HR; not your own day; a reason; times on the day', async () => {
    const d = await dayOf(emp);
    await expect(correct(emp, d.id, at('08:00'), at('17:00'))).rejects.toThrow(/Only HR/);
    await expect(correct(hr, d.id, at('08:00'), at('17:00'), ' ')).rejects.toThrow(/reason/);
    await expect(correct(hr, d.id, at('08:00'), at('07:00'))).rejects.toThrow(/after sign-in/);
    await expect(correct(hr, d.id, `2020-01-01T08:00:00+03:00`, null)).rejects.toThrow(/must be on/);
    await signIn(hr);
    const mine = await dayOf(hr);
    await expect(correct(hr, mine.id, at('08:00'), at('17:00'))).rejects.toThrow(/Another HR person/);
    expect(Number((await correct(hr2, mine.id, at('08:00'), at('17:00'))).work_hours)).toBe(9);   // closes the open session
  });
});
