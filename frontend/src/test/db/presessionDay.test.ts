// 095_keep_presession_day.sql: a day begun before sessions existed keeps its
// first part when the person signs in again (and days already hit are repaired).
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hit: string, later: string, reviewer: string;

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
    ADD COLUMN IF NOT EXISTS face_verified_auto boolean, ADD COLUMN IF NOT EXISTS last_office_presence timestamptz;
  UPDATE attendance_settings SET work_start_time = '23:59', late_threshold_minutes = 0;
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;
const today = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

const signIn = (uid: string) => asUser(db, uid, (tx) => tx.query<Row>(
  `SELECT * FROM attendance_sign_in('office', $1, $2, NULL, 'selfies/x.jpg', NULL, NULL, NULL, NULL, NULL)`, [NEAR.lat, NEAR.lng]))
  .then(r => r.rows[0]);
const signOut = (uid: string) => asUser(db, uid, (tx) => tx.query(`SELECT attendance_sign_out($1, $2)`, [NEAR.lat, NEAR.lng]));
// A morning made the old way: a day record only (created 6 h ago, signed out 2 h ago)
const legacyMorning = (uid: string, seen: string | null = null) => db.query(
  `INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, check_out_time, date, status,
                                   location, selfie_url, created_at, last_office_presence)
   SELECT id, employee_id, 'X', now() - interval '6 hours', now() - interval '2 hours', $2, 'present',
          'Kandanda House (10 m)', 'selfies/morning.jpg', now() - interval '6 hours', ${seen ?? 'NULL'}
   FROM users_profile WHERE id = $1`, [uid, today]);
const day = async (uid: string) => (await db.query<Row>(`SELECT * FROM attendance_records WHERE user_id = $1 AND date = $2`, [uid, today])).rows[0];
const sessions = async (uid: string) => (await db.query<Row>(
  `SELECT mode, needs_review, notes, ended_at IS NULL AS open FROM attendance_sessions WHERE user_id = $1 ORDER BY started_at`, [uid])).rows;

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
  const dept = (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ('ICT') RETURNING id`)).rows[0].id;
  reviewer = await addUser(db, 'hr_admin');
  hit = await addUser(db, 'employee', dept);
  later = await addUser(db, 'employee', dept);
}, 90_000);

describe('a day already hit (before 095) is repaired', () => {
  test('before the fix, signing in again loses the morning (what happened on 2 Dec)', async () => {
    await legacyMorning(hit, `now() - interval '2 hours 30 minutes'`);
    await signIn(hit);
    await signOut(hit);
    const d = await day(hit);
    expect(new Date(d.check_in_time as string).getTime()).toBeGreaterThan(Date.now() - 60_000);   // morning gone
  });

  test('095 puts the morning back as a session to review, ending when last seen at the office', async () => {
    await db.exec(migration('095_keep_presession_day.sql'));
    const s = await sessions(hit);
    expect(s.map(x => [x.notes === 'Restored by 095', x.needs_review])).toEqual([[true, true], [false, false]]);
    const d = await day(hit);
    expect(new Date(d.check_in_time as string).getTime()).toBeLessThan(Date.now() - 5 * 3600_000);   // morning back
    expect(d.needs_review).toBe(true);
    const restored = (await db.query<Row>(`SELECT ended_at FROM attendance_sessions WHERE notes = 'Restored by 095'`)).rows[0];
    expect(Math.round((Date.now() - new Date(restored.ended_at as string).getTime()) / 60_000)).toBe(150);   // last seen
  });

  test('running 095 again restores nothing twice', async () => {
    await db.exec(migration('095_keep_presession_day.sql'));
    expect((await sessions(hit)).filter(x => x.notes === 'Restored by 095')).toHaveLength(1);
  });

  test('a reviewer enters the real finish and the morning counts', async () => {
    const id = (await day(hit)).id;
    const finish = new Date(Date.now() - 2 * 3600_000).toISOString();
    await asUser(db, reviewer, (tx) => tx.query(`SELECT attendance_review($1, true, $2)`, [id, finish]));
    const d = await day(hit);
    expect(d.needs_review).toBe(false);
    expect(Number(d.work_hours)).toBeGreaterThanOrEqual(4);
  });
});

describe('after 095, a pre-session day keeps its first part', () => {
  test('signing in again adds a session and the morning stays', async () => {
    await legacyMorning(later);
    await signIn(later);
    const s = await sessions(later);
    expect(s.map(x => [x.notes, x.open])).toEqual([['Signed in before sessions were introduced', false], [null, true]]);
    const d = await day(later);
    expect(new Date(d.check_in_time as string).getTime()).toBeLessThan(Date.now() - 5 * 3600_000);
    await signOut(later);
    expect(Number((await day(later)).work_hours)).toBeGreaterThanOrEqual(4);
  });
});
