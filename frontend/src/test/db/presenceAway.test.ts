// 097_presence_away_detection.sql: someone signed in as Office who is seen away
// from the office for 30 minutes is flagged for the HOD; the old 20:00 job and
// the phone-trusting presence functions are retired.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hod: string, emp: string, errand: string, noGps: string, fieldEmp: string, halfClosed: string;

const NEAR = { lat: -1.3003, lng: 36.8 };      // ~33 m from the office
const FAR = { lat: -1.2276, lng: 36.8908 };    // ~13 km away
const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  INSERT INTO system_settings VALUES (1, NULL);
  CREATE TABLE IF NOT EXISTS office_locations (
    id serial PRIMARY KEY, name varchar(100) NOT NULL, latitude numeric(10,8) NOT NULL, longitude numeric(11,8) NOT NULL,
    radius integer NOT NULL DEFAULT 100, is_active boolean DEFAULT true);
  INSERT INTO office_locations (name, latitude, longitude, radius) VALUES ('Kandanda House', -1.3, 36.8, 100);
  ALTER TABLE attendance_records
    ADD COLUMN IF NOT EXISTS selfie_url text, ADD COLUMN IF NOT EXISTS face_match_score float,
    ADD COLUMN IF NOT EXISTS face_verified_auto boolean, ADD COLUMN IF NOT EXISTS last_office_presence timestamptz,
    ADD COLUMN IF NOT EXISTS auto_checked_out boolean NOT NULL DEFAULT false;
  UPDATE attendance_settings SET work_start_time = '23:59', late_threshold_minutes = 0;
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
  CREATE OR REPLACE FUNCTION public.update_last_office_presence(p_user_id uuid, p_date date) RETURNS void
    LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
  GRANT EXECUTE ON FUNCTION public.update_last_office_presence(uuid, date) TO authenticated;
`;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;

const signIn = (uid: string, mode = 'office', place: string | null = null, at = NEAR) => asUser(db, uid, (tx) => tx.query(
  `SELECT attendance_sign_in($1, $2, $3, 10, 'selfies/x.jpg', NULL, NULL, NULL, $4, NULL)`, [mode, at.lat, at.lng, place]));
const ping = (uid: string, at: { lat: number; lng: number } | null, accuracy: number | null = 15) =>
  asUser(db, uid, (tx) => tx.query<{ r: Record<string, unknown> }>(`SELECT attendance_presence_ping($1, $2, $3) AS r`,
    [at?.lat ?? null, at?.lng ?? null, accuracy])).then(r => r.rows[0].r);
const sess = async (uid: string) => (await db.query<Row>(
  `SELECT * FROM attendance_sessions WHERE user_id = $1 ORDER BY started_at DESC LIMIT 1`, [uid])).rows[0];
const day = async (uid: string) => (await db.query<Row>(`SELECT * FROM attendance_records WHERE user_id = $1`, [uid])).rows[0];
const notes = async (uid: string, title: string) =>
  (await db.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND title = $2`, [uid, title])).rows.length;
const backdateAway = (uid: string, minutes: number) =>
  db.query(`UPDATE attendance_sessions SET away_since = now() - make_interval(mins => $2) WHERE user_id = $1 AND ended_at IS NULL`, [uid, minutes]);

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
  hod = await addUser(db, 'hod', dept);
  emp = await addUser(db, 'employee', dept);
  errand = await addUser(db, 'employee', dept);
  noGps = await addUser(db, 'employee', dept);
  fieldEmp = await addUser(db, 'employee', dept);
  halfClosed = await addUser(db, 'employee', dept);

  // A day the old 20:00 job half-closed: sign-out on the day, session still open
  await signIn(halfClosed);
  await db.query(`UPDATE attendance_records SET check_out_time = now(), auto_checked_out = true WHERE user_id = $1`, [halfClosed]);

  await db.exec(migration('097_presence_away_detection.sql'));
}, 90_000);

describe('at the office', () => {
  test('a ping at the office updates "last seen"', async () => {
    await signIn(emp);
    expect((await ping(emp, NEAR)).state).toBe('at_office');
    const s = await sess(emp);
    expect(s.last_seen_at).not.toBeNull();
    expect((await day(emp)).last_office_presence).not.toBeNull();
  });
});

describe('away from the office', () => {
  test('first seen away: noted, not flagged yet', async () => {
    const r = await ping(emp, FAR);
    expect([r.state, r.flagged]).toEqual(['away', false]);
    const s = await sess(emp);
    expect([s.away_flagged, s.needs_review, Number(s.away_distance_m) > 10_000]).toEqual([false, false, true]);
  });

  test('still away after 30 minutes: flagged, hours held, HOD and employee told', async () => {
    await backdateAway(emp, 31);
    const r = await ping(emp, FAR);
    expect([r.state, r.flagged]).toEqual(['away', true]);
    const s = await sess(emp);
    expect([s.away_flagged, s.needs_review]).toEqual([true, true]);
    expect(s.review_reason).toMatch(/Away from the office since \d\d:\d\d \(1[23](\.\d)? km away\) while signed in as Office; last seen at the office \d\d:\d\d/);
    expect((await day(emp)).needs_review).toBe(true);
    expect(await notes(hod, 'Left the office while signed in')).toBe(1);
    expect(await notes(emp, 'Are you still at work?')).toBe(1);
  });

  test('flagged once only', async () => {
    await ping(emp, FAR);
    expect(await notes(hod, 'Left the office while signed in')).toBe(1);
  });

  test('back within 30 minutes (an errand): nothing flagged', async () => {
    await signIn(errand);
    await ping(errand, FAR);
    await backdateAway(errand, 20);
    expect((await ping(errand, NEAR)).state).toBe('at_office');
    const s = await sess(errand);
    expect([s.away_since, s.away_flagged, s.needs_review]).toEqual([null, false, false]);
  });

  test('poor GPS proves nothing', async () => {
    expect((await ping(errand, FAR, 900)).state).toBe('inconclusive');
    expect((await sess(errand)).away_since).toBeNull();
  });
});

describe('other cases', () => {
  test('no location: "still at the office? yes" is recorded as such', async () => {
    await signIn(noGps);
    expect((await ping(noGps, null)).state).toBe('confirmed_no_location');
    expect((await sess(noGps)).confirmed_no_location_at).not.toBeNull();
  });

  test('field and remote sessions are not checked against the office', async () => {
    await signIn(fieldEmp, 'field', 'Nyayo, U-17 match', FAR);
    expect((await ping(fieldEmp, FAR)).state).toBe('not_office');
    expect((await sess(fieldEmp)).away_since).toBeNull();
  });

  test('not signed in: nothing to check', async () => {
    expect((await ping(hod, NEAR)).state).toBe('not_signed_in');
  });

  test('a day half-closed by the old 20:00 job is reopened so the finish time can be given', async () => {
    expect((await day(halfClosed)).check_out_time).toBeNull();
  });

  test('the old phone-trusting presence function is closed', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(`SELECT update_last_office_presence($1, current_date)`, [hod])))
      .rejects.toThrow(/permission denied/);
  });
});
