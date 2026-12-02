// 088_attendance_sessions.sql: Office / Field / Remote sign-in modes, several
// sessions a day, HOD confirmation of field work, remote-work permission.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, otherHod: string, emp: string, fieldEmp: string, remoteEmp: string;
let comms = '';

const NEAR = { lat: -1.3003, lng: 36.8 };      // ~33 m from the office
const STADIUM = { lat: -1.2276, lng: 36.8908 }; // ~13 km away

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
  UPDATE attendance_settings SET work_start_time = '23:59', late_threshold_minutes = 0;  -- nobody is late
  CREATE OR REPLACE FUNCTION public.server_clock_in(a text) RETURNS void LANGUAGE sql AS $$ SELECT $$;
`;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');

type Row = Record<string, unknown>;
const signIn = (uid: string, mode: string, p: { lat?: number; lng?: number; place?: string; selfie?: string | null } = {}) =>
  asUser(db, uid, (tx) => tx.query<Row>(
    `SELECT * FROM attendance_sign_in($1, $2, $3, NULL, $4, NULL, NULL, NULL, $5, NULL)`,
    [mode, p.lat ?? null, p.lng ?? null, p.selfie === undefined ? 'selfies/x.jpg' : p.selfie, p.place ?? null]))
    .then(r => r.rows[0]);
const signOut = (uid: string, p: { lat?: number; lng?: number } = {}) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM attendance_sign_out($1, $2)`, [p.lat ?? null, p.lng ?? null]))
    .then(r => r.rows[0]);
const sessions = async (uid: string) => (await db.query<Row>(
  `SELECT mode, place, needs_review, review_decision, ended_at IS NULL AS open FROM attendance_sessions WHERE user_id = $1 ORDER BY started_at`, [uid])).rows;
// Move a user's sessions back in time so durations are measurable
const shift = (uid: string, sql: string) => db.query(sql, [uid]);

beforeAll(async () => {
  db = await createLeaveDb(['setup_attendance_system.sql', '037_attendance_rota.sql']);
  await db.exec(STUBS);
  await db.exec(migration('087_attendance_server_authority.sql'));
  await db.exec(migration('088_attendance_sessions.sql'));
  const dept = async (name: string) => (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  comms = await dept('Communications');
  const fin = await dept('Finance');
  hr = await addUser(db, 'hr_admin');
  hod = await addUser(db, 'hod', comms);
  otherHod = await addUser(db, 'hod', fin);
  emp = await addUser(db, 'employee', comms);
  fieldEmp = await addUser(db, 'employee', comms);
  remoteEmp = await addUser(db, 'employee', comms);
}, 60_000);

describe('office mode and several sessions a day', () => {
  test('office sign-in creates the day and its first session', async () => {
    const day = await signIn(emp, 'office', NEAR);
    expect([day.status, day.check_out_time, day.location]).toEqual(['present', null, expect.stringMatching(/^Kandanda House/)]);
    expect(await sessions(emp)).toEqual([{ mode: 'office', place: null, needs_review: false, review_decision: null, open: true }]);
  });

  test('cannot start a second session while one is open', async () => {
    await expect(signIn(emp, 'office', NEAR)).rejects.toThrow(/already signed in/);
  });

  test('office, then field the same afternoon: the day sums the sessions that count', async () => {
    // morning office session: 08:00–12:30 (4.5 h)
    await shift(emp, `UPDATE attendance_sessions SET started_at = now() - interval '6 hours' WHERE user_id = $1`);
    await signOut(emp, NEAR);
    await shift(emp, `UPDATE attendance_sessions SET ended_at = started_at + interval '4.5 hours' WHERE user_id = $1`);
    await db.query(`SELECT att_refresh_day(id) FROM attendance_records WHERE user_id = $1`, [emp]);
    let day = (await db.query<Row>(`SELECT * FROM attendance_records WHERE user_id = $1`, [emp])).rows[0];
    expect(Number(day.work_hours)).toBe(4.5);
    expect(day.check_out_time).not.toBeNull();

    // afternoon field session: open → the day is "signed in" again
    day = await signIn(emp, 'field', { ...STADIUM, place: 'Kasarani, venue inspection' });
    expect(day.check_out_time).toBeNull();
    expect(Number(day.work_hours)).toBe(4.5);          // field hours wait for the HOD
    const { rows } = await db.query(`SELECT count(*)::int n FROM attendance_records WHERE user_id = $1`, [emp]);
    expect(rows[0]).toEqual({ n: 1 });                  // still one day record
  });
});

describe('field mode', () => {
  test('needs GPS and a short "where and what"', async () => {
    await expect(signIn(fieldEmp, 'field', { place: 'Nyayo' })).rejects.toThrow(/location is needed/);
    await expect(signIn(fieldEmp, 'field', { ...STADIUM, place: ' ' })).rejects.toThrow(/where you are/);
  });

  test('works far from the office; the HOD is told straight away', async () => {
    const day = await signIn(fieldEmp, 'field', { ...STADIUM, place: 'Nyayo, U-17 match' });
    expect([day.needs_review, day.review_reason]).toEqual([true, 'Field: Nyayo, U-17 match — confirm']);
    const { rows } = await db.query<Row>(`SELECT user_id, message FROM notifications WHERE title = 'Field sign-in to confirm'`);
    expect(rows.map(r => r.user_id)).toContain(hod);
    expect(rows.map(r => r.user_id)).not.toContain(otherHod);
    expect(rows.filter(r => r.user_id === hod).map(r => String(r.message)))
      .toContainEqual(expect.stringMatching(/signed in for field work: Nyayo, U-17 match/));
  });

  test('hours count once the HOD confirms', async () => {
    await shift(fieldEmp, `UPDATE attendance_sessions SET started_at = now() - interval '3 hours' WHERE user_id = $1`);
    await signOut(fieldEmp, STADIUM);
    let day = (await db.query<Row>(`SELECT * FROM attendance_records WHERE user_id = $1`, [fieldEmp])).rows[0];
    expect(day.work_hours).toBeNull();
    await expect(asUser(db, otherHod, (tx) => tx.query(`SELECT attendance_review($1, true)`, [day.id]))).rejects.toThrow(/HOD/);
    day = (await asUser(db, hod, (tx) => tx.query<Row>(`SELECT * FROM attendance_review($1, true)`, [day.id]))).rows[0];
    expect([day.needs_review, Number(day.work_hours)]).toEqual([false, 3]);
  });

  test('office sign-in far away suggests Field', async () => {
    await expect(signIn(hr, 'office', STADIUM)).rejects.toThrow(/choose Field/);
  });
});

describe('remote mode', () => {
  test('refused without a standing permission', async () => {
    await expect(signIn(remoteEmp, 'remote')).rejects.toThrow(/permission from your HOD/);
  });

  test('only HR or their HOD can grant it — not themselves, not another department\'s HOD', async () => {
    const grant = (uid: string) => asUser(db, uid, (tx) => tx.query(`SELECT set_remote_work_permission($1, true, 'Tue & Thu')`, [remoteEmp]));
    await expect(grant(remoteEmp)).rejects.toThrow(/your own/);
    await expect(grant(otherHod)).rejects.toThrow(/Only HR or the employee's HOD/);
    await grant(hod);
    const { rows } = await db.query(`SELECT remote_work_allowed, remote_work_note FROM users_profile WHERE id = $1`, [remoteEmp]);
    expect(rows[0]).toEqual({ remote_work_allowed: true, remote_work_note: 'Tue & Thu' });
  });

  test('with permission: signs in from anywhere, counts straight away', async () => {
    const day = await signIn(remoteEmp, 'remote', STADIUM);
    expect([day.location, day.needs_review]).toEqual(['Remote', false]);
  });

  test('staff cannot give themselves permission by editing their profile', async () => {
    await expect(asUser(db, fieldEmp, (tx) => tx.query(
      `UPDATE users_profile SET remote_work_allowed = true WHERE id = $1`, [fieldEmp]))).rejects.toThrow();
  });
});

describe('selfie, sessions visibility, reminders', () => {
  test('a selfie is required in every mode', async () => {
    await expect(signIn(otherHod, 'office', { ...NEAR, selfie: null })).rejects.toThrow(/selfie is required/);
  });

  test('staff see only their own sessions; their HOD sees the department', async () => {
    const own = await asUser(db, fieldEmp, (tx) => tx.query<Row>(`SELECT user_id FROM attendance_sessions`));
    expect(new Set(own.rows.map(r => r.user_id))).toEqual(new Set([fieldEmp]));
    const dept = await asUser(db, hod, (tx) => tx.query<Row>(`SELECT DISTINCT user_id FROM attendance_sessions`));
    expect(dept.rows.length).toBeGreaterThanOrEqual(3);
    const other = await asUser(db, otherHod, (tx) => tx.query<Row>(`SELECT 1 FROM attendance_sessions`));
    expect(other.rows).toEqual([]);
  });

  test('sessions cannot be written directly', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(`UPDATE attendance_sessions SET needs_review = false WHERE user_id = $1`, [emp])))
      .rejects.toThrow(/permission denied/);
  });

  test('morning reminder goes to the HOD with items waiting', async () => {
    const { rows } = await db.query<{ n: number }>(`SELECT remind_pending_attendance_reviews() n`);
    expect(rows[0].n).toBe(1);   // emp's Kasarani field session is still waiting
    const { rows: notes } = await db.query<Row>(`SELECT user_id, message FROM notifications WHERE title = 'Attendance to review'`);
    expect(notes).toEqual([{ user_id: hod, message: expect.stringMatching(/^1 attendance item in your department is waiting/) }]);
  });
});
