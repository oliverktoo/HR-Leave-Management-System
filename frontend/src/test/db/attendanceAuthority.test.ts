// 087_attendance_server_authority.sql: the server decides sign-in time, date,
// lateness and location; staff cannot write attendance directly; missed
// sign-outs are declared and reviewed by the HOD or HR.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, hod: string, otherHod: string, emp: string, emp2: string, emp3: string, offlineEmp: string;

// Office at (-1.3000, 36.8000), radius 100 m. ~33 m away = inside; ~2.2 km away = outside.
const NEAR = { lat: -1.3003, lng: 36.8 };
const FAR = { lat: -1.32, lng: 36.8 };

// Supabase pieces the real setup scripts create (storage-dependent, so stubbed here)
const STUBS = `
  CREATE TABLE IF NOT EXISTS system_settings (id int PRIMARY KEY, enforce_geofence boolean);
  INSERT INTO system_settings VALUES (1, true);
  CREATE TABLE IF NOT EXISTS office_locations (
    id serial PRIMARY KEY, name varchar(100) NOT NULL, latitude numeric(10,8) NOT NULL, longitude numeric(11,8) NOT NULL,
    radius integer NOT NULL DEFAULT 100, is_active boolean DEFAULT true);
  INSERT INTO office_locations (name, latitude, longitude, radius) VALUES ('Kandanda House', -1.3, 36.8, 100);
  INSERT INTO office_locations (name, latitude, longitude, radius, is_active) VALUES ('Old office', -1.32, 36.8, 100, false);
  ALTER TABLE attendance_records
    ADD COLUMN IF NOT EXISTS selfie_url text, ADD COLUMN IF NOT EXISTS face_match_score float,
    ADD COLUMN IF NOT EXISTS face_verified_auto boolean, ADD COLUMN IF NOT EXISTS coords text;
  UPDATE attendance_settings SET work_start_time = '00:00', late_threshold_minutes = 0;  -- everyone is "late"
`;

const signIn = (uid: string, p: { lat?: number; lng?: number; acc?: number; selfie?: string | null; offlineAt?: string } = {}) =>
  asUser(db, uid, (tx) => tx.query<Record<string, unknown>>(
    `SELECT * FROM attendance_sign_in($1, $2, $3, $4, NULL, NULL, NULL, $5)`,
    [p.lat ?? null, p.lng ?? null, p.acc ?? null, p.selfie === undefined ? 'selfies/x.jpg' : p.selfie, p.offlineAt ?? null]))
    .then(r => r.rows[0]);
const signOut = (uid: string, p: { lat?: number; lng?: number } = {}) =>
  asUser(db, uid, (tx) => tx.query<Record<string, unknown>>(
    `SELECT * FROM attendance_sign_out($1, $2, NULL, NULL)`, [p.lat ?? null, p.lng ?? null])).then(r => r.rows[0]);
const review = (uid: string, id: string, approve: boolean) => asUser(db, uid, (tx) =>
  tx.query<Record<string, unknown>>(`SELECT * FROM attendance_review($1, $2)`, [id, approve])).then(r => r.rows[0]);

beforeAll(async () => {
  db = await createLeaveDb(['setup_attendance_system.sql', '037_attendance_rota.sql']);
  await db.exec(STUBS);
  await db.exec(`CREATE OR REPLACE FUNCTION public.server_clock_in(p_employee_id text, p_employee_name text, p_date date, p_status text)
                 RETURNS void LANGUAGE sql AS $$ SELECT $$;`);   // stand-in for the old function (051)
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  await db.exec(readFileSync(resolve(__dirname, '../../../../supabase/087_attendance_server_authority.sql'), 'utf8'));

  const dept = async (name: string) => (await db.query<{ id: string }>(
    `INSERT INTO departments (name) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  const comms = await dept('Communications'), finance = await dept('Finance');
  hr = await addUser(db, 'hr_admin');
  hod = await addUser(db, 'hod', comms);
  otherHod = await addUser(db, 'hod', finance);
  emp = await addUser(db, 'employee', comms);
  emp2 = await addUser(db, 'employee', comms);
  emp3 = await addUser(db, 'employee', comms);
  offlineEmp = await addUser(db, 'employee', comms);
}, 60_000);

describe('staff cannot write attendance directly', () => {
  test('insert refused', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(
      `INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, date)
       VALUES ($1, 'X', 'X', now() - interval '9 hours', current_date)`, [emp]))).rejects.toThrow(/row-level security/);
  });

  test('the old sign-in function is retired', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(`SELECT server_clock_in('X', 'X', current_date, 'present')`)))
      .rejects.toThrow(/permission denied/);
  });
});

describe('sign in', () => {
  test('a selfie is required', async () => {
    await expect(signIn(emp, { ...NEAR, selfie: null })).rejects.toThrow(/selfie is required/);
  });

  test('location is required while geofencing is on', async () => {
    await expect(signIn(emp)).rejects.toThrow(/location is needed/);
  });

  test('too far from the office: refused, with the distance (inactive offices ignored)', async () => {
    await expect(signIn(emp, FAR)).rejects.toThrow(/You are 22\d\d m from Kandanda House/);
  });

  test('at the office: the server sets date, time, office and lateness', async () => {
    const r = await signIn(emp, NEAR);
    expect(r.check_in_office_id).toBe(1);
    expect(Number(r.check_in_distance_m)).toBeLessThan(50);
    expect(r.location).toMatch(/^Kandanda House \(\d+ m\)$/);
    expect(r.status).toBe('late');                       // start 00:00, no grace
    expect(Math.abs(new Date(String(r.check_in_time)).getTime() - Date.now())).toBeLessThan(60_000);
  });

  test('a rota day off is never "late"', async () => {
    await db.query(`INSERT INTO staff_rota (user_id, rota_date, is_day_off)
                    VALUES ($1, (now() AT TIME ZONE 'Africa/Nairobi')::date, true)`, [emp2]);
    expect((await signIn(emp2, NEAR)).status).toBe('present');
  });

  test('cannot sign in twice', async () => {
    await expect(signIn(emp, NEAR)).rejects.toThrow(/already signed in/);
  });

  test('staff still cannot edit their own row', async () => {
    const res = await asUser(db, emp, (tx) => tx.query(
      `UPDATE attendance_records SET check_in_time = now() - interval '12 hours' WHERE user_id = $1`, [emp]));
    expect(res.affectedRows).toBe(0);
  });
});

describe('offline sign-in', () => {
  test('keeps the phone time, needs no selfie, and is marked for review', async () => {
    const at = new Date(Date.now() - 30 * 60_000).toISOString();
    const r = await signIn(offlineEmp, { selfie: null, offlineAt: at });
    // stored to the second
    expect(Math.abs(new Date(String(r.check_in_time)).getTime() - new Date(at).getTime())).toBeLessThan(1_000);
    expect([r.is_offline_sync, r.needs_review]).toEqual([true, true]);
  });

  test('older than 24 hours is refused', async () => {
    await expect(signIn(emp3, { selfie: null, offlineAt: new Date(Date.now() - 30 * 3600_000).toISOString() }))
      .rejects.toThrow(/within 24 hours/);
  });

  test('its hours only count after review', async () => {
    const r = await signOut(offlineEmp, NEAR);
    expect(r.work_hours).toBeNull();
  });
});

describe('sign out', () => {
  test('allowed away from the office — noted, not blocked', async () => {
    const r = await signOut(emp, FAR);
    expect(r.check_out_away).toBe(true);
    expect(String(r.notes)).toMatch(/Signed out away from the office \(22\d\d m from Kandanda House\)/);
    expect(Number(r.work_hours)).toBeGreaterThanOrEqual(0);
  });

  test('not signed in: refused', async () => {
    await expect(signOut(emp3)).rejects.toThrow(/not signed in today/);
  });
});

describe('missed sign-out', () => {
  let yesterdayId = '';
  beforeAll(async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO attendance_records (user_id, employee_id, employee_name, check_in_time, date, status)
       VALUES ($1, 'FKF', 'Emp Three', ((now() AT TIME ZONE 'Africa/Nairobi')::date - 1 + time '08:00') AT TIME ZONE 'Africa/Nairobi',
               (now() AT TIME ZONE 'Africa/Nairobi')::date - 1, 'present') RETURNING id`, [emp3]);
    yesterdayId = rows[0].id;
  });
  const declare = (uid: string, hour: string, reason = 'Phone battery died') => asUser(db, uid, (tx) => tx.query(
    `SELECT * FROM attendance_declare_finish($1, ((now() AT TIME ZONE 'Africa/Nairobi')::date - 1 + $2::time) AT TIME ZONE 'Africa/Nairobi', $3)`,
    [yesterdayId, hour, reason])).then(r => r.rows[0] as Record<string, unknown>);

  test('not signed in today but an earlier day is still open: asked to sort that first', async () => {
    await expect(signOut(emp3, NEAR)).rejects.toThrow(/did not sign out on an earlier day/);
    await signIn(emp3, NEAR);   // signing in today is still allowed
  });

  test('only the employee, with a reason, and a time after sign-in on the same day', async () => {
    await expect(declare(emp, '17:00')).rejects.toThrow(/not found/);
    await expect(declare(emp3, '17:00', ' ')).rejects.toThrow(/why/);
    await expect(declare(emp3, '07:00')).rejects.toThrow(/later than your sign-in/);
  });

  test('declared: waiting for review, hours not counted yet', async () => {
    const r = await declare(emp3, '17:00');
    expect([r.needs_review, r.work_hours]).toEqual([true, null]);
    expect(String(r.review_reason)).toMatch(/Missed sign-out/);
  });

  test('reviewers: not the employee, not another department\'s HOD', async () => {
    await expect(review(emp3, yesterdayId, true)).rejects.toThrow(/own attendance/);
    await expect(review(otherHod, yesterdayId, true)).rejects.toThrow(/Only HR or the employee's HOD/);
  });

  test('their HOD approves: 9 hours counted', async () => {
    const r = await review(hod, yesterdayId, true);
    expect([r.needs_review, r.review_decision, Number(r.work_hours)]).toEqual([false, 'approved', 9]);
  });

  test('HR rejects an offline sign-in: absent, no hours', async () => {
    const { rows } = await db.query<{ id: string }>(`SELECT id FROM attendance_records WHERE user_id = $1`, [offlineEmp]);
    const r = await review(hr, rows[0].id, false);
    expect([r.status, Number(r.work_hours), r.review_decision]).toEqual(['absent', 0, 'rejected']);
  });
});

describe('reminder and HR corrections', () => {
  test('everyone still signed in today gets a reminder', async () => {
    const { rows } = await db.query<{ n: number }>(`SELECT remind_open_sign_ins() n`);
    expect(rows[0].n).toBeGreaterThanOrEqual(2);   // emp2 and emp3 are still signed in
    const { rows: notes } = await db.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND title = 'Still signed in'`, [emp2]);
    expect(notes).toHaveLength(1);
  });

  test('HR can still correct a record directly', async () => {
    const res = await asUser(db, hr, (tx) => tx.query(
      `UPDATE attendance_records SET notes = 'Corrected by HR' WHERE user_id = $1`, [emp2]));
    expect(res.affectedRows).toBe(1);
  });
});
