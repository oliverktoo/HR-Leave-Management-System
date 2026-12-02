// 089_attendance_review_hr_fallback.sql: HR takes over attendance review when
// the HOD is on leave, there is no HOD, it's the HOD's own attendance, or the
// HOD hasn't decided within 2 working days.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addLeaveType, addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, emp: string, emp2: string, finEmp: string;

const STADIUM = { lat: -1.2276, lng: 36.8908 };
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
const fieldSignIn = (uid: string) =>
  asUser(db, uid, (tx) => tx.query<Row>(
    `SELECT * FROM attendance_sign_in('field', $1, $2, NULL, 'selfies/x.jpg', NULL, NULL, NULL, 'Kasarani', NULL)`,
    [STADIUM.lat, STADIUM.lng])).then(r => r.rows[0]);
const routing = async (uid: string) => {
  const rows = (await asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM attendance_review_routing()`))).rows;
  const byUser: Record<string, Row> = {};
  for (const r of rows) {
    const u = (await db.query<{ user_id: string }>(`SELECT user_id FROM attendance_records WHERE id = $1`, [r.record_id])).rows[0].user_id;
    byUser[u] = r;
  }
  return byUser;
};
const notes = async (uid: string, title: string) =>
  (await db.query<{ message: string }>(`SELECT message FROM notifications WHERE user_id = $1 AND title = $2`, [uid, title])).rows;

beforeAll(async () => {
  db = await createLeaveDb(['setup_attendance_system.sql', '037_attendance_rota.sql']);
  await db.exec(STUBS);
  await db.exec(migration('087_attendance_server_authority.sql'));
  await db.exec(migration('088_attendance_sessions.sql'));
  await db.exec(migration('089_attendance_review_hr_fallback.sql'));
  const dept = async (name: string) => (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  const comms = await dept('Communications');
  const fin = await dept('Finance');          // no HOD
  hr = await addUser(db, 'hr_admin');
  hod = await addUser(db, 'hod', comms);
  emp = await addUser(db, 'employee', comms);
  emp2 = await addUser(db, 'employee', comms);
  finEmp = await addUser(db, 'employee', fin);
}, 60_000);

describe('who decides', () => {
  test('field work with an HOD at work stays with the HOD', async () => {
    await fieldSignIn(emp);
    const r = (await routing(hr))[emp];
    expect([r.route, r.route_reason]).toEqual(['hod', 'Waiting for the HOD']);
    expect(await notes(hr, 'Field sign-in to confirm (no HOD available)')).toHaveLength(0);
  });

  test('no HOD in the department: goes to HR, and HR is told at sign-in', async () => {
    await fieldSignIn(finEmp);
    const r = (await routing(hr))[finEmp];
    expect([r.route, r.route_reason]).toEqual(['hr', 'No HOD for this department']);
    expect(await notes(hr, 'Field sign-in to confirm (no HOD available)')).toHaveLength(1);
  });

  test("the HOD's own field work goes to HR", async () => {
    await fieldSignIn(hod);
    const r = (await routing(hr))[hod];
    expect([r.route, r.route_reason]).toEqual(['hr', "This is the HOD's own attendance"]);
  });

  test('HOD on approved leave: goes to HR, and HR is told at sign-in', async () => {
    const lt = await addLeaveType(db);
    await db.query(
      `INSERT INTO leave_requests (user_id, leave_type_id, start_date, end_date, total_days, reason, status)
       VALUES ($1, $2, current_date - 1, current_date + 1, 3, 'Away', 'approved')`, [hod, lt]);
    await fieldSignIn(emp2);
    expect(await notes(hr, 'Field sign-in to confirm (no HOD available)')).toHaveLength(3);  // finance, the HOD's own, this one
    const r = await routing(hr);
    expect([r[emp].route, r[emp].route_reason]).toEqual(['hr', 'HOD on leave']);
    await db.query(`DELETE FROM leave_requests WHERE user_id = $1`, [hod]);
    expect((await routing(hr))[emp].route).toBe('hod');
  });

  test('not decided within 2 working days: goes to HR', async () => {
    // a Monday two weeks back: always more than 2 weekdays ago
    await db.query(`UPDATE attendance_records SET date = date_trunc('week', current_date)::date - 14 WHERE user_id = $1`, [emp2]);
    await db.query(`UPDATE attendance_sessions SET date = date_trunc('week', current_date)::date - 14 WHERE user_id = $1`, [emp2]);
    const r = (await routing(hr))[emp2];
    expect(r.route).toBe('hr');
    expect(r.route_reason).toMatch(/^HOD hasn't decided in \d+ working days$/);
  });

  test('an HOD sees only their department in the routing', async () => {
    const seen = Object.keys(await routing(hod)).sort();
    expect(seen).toEqual([emp, emp2, hod].sort());
  });
});

describe('deciding and reminders', () => {
  test('HR decides for the HOD, and the HOD is told', async () => {
    const id = (await db.query<{ id: string }>(`SELECT id FROM attendance_records WHERE user_id = $1`, [emp])).rows[0].id;
    await asUser(db, hr, (tx) => tx.query(`SELECT attendance_review($1, true)`, [id]));
    const told = await notes(hod, 'Attendance decided by HR');
    expect(told).toHaveLength(1);
    expect(told[0].message).toMatch(/approved .*attendance for .* on your behalf/);
  });

  test('the HOD deciding does not notify themselves', async () => {
    const id = (await db.query<{ id: string }>(`SELECT id FROM attendance_records WHERE user_id = $1`, [emp2])).rows[0].id;
    await asUser(db, hod, (tx) => tx.query(`SELECT attendance_review($1, false)`, [id]));
    expect(await notes(hod, 'Attendance decided by HR')).toHaveLength(1);
  });

  test('morning reminder: HR gets the items that need HR', async () => {
    await db.query(`SELECT remind_pending_attendance_reviews()`);
    const hrNote = await notes(hr, 'Attendance needs HR');
    expect(hrNote).toHaveLength(1);
    expect(hrNote[0].message).toMatch(/^2 attendance items/);     // finEmp (no HOD) and the HOD's own
    expect(await notes(hod, 'Attendance to review')).toHaveLength(0);  // nothing of theirs left
  });
});
