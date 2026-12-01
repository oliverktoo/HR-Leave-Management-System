// 085_employee_numbers.sql: EMP… numbers become FKF…, HR can correct a number,
// and every copy of the number (payroll lines, attendance, …) follows.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, emp: string, mayeku: string;

const numberOf = async (id: string) => (await db.query<{ e: string }>(
  `SELECT employee_id e FROM users_profile WHERE id = $1`, [id])).rows[0].e;

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '030_payroll_foundation.sql', 'setup_attendance_system.sql', '069_staff_card_lookup.sql']);
  hr = await addUser(db, 'hr_admin');
  emp = await addUser(db, 'employee');
  mayeku = await addUser(db, 'employee');
  // Created by the old live create_user_admin, before 085
  await db.query(`UPDATE users_profile SET employee_id = 'EMP769960' WHERE id = $1`, [mayeku]);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES (2026, 11, 'draft') RETURNING id`);
  await db.query(`INSERT INTO payroll_lines (run_id, user_id, employee_id) VALUES ($1, $2, 'EMP769960')`, [rows[0].id, mayeku]);
  await db.query(
    `INSERT INTO attendance_records (user_id, employee_id, employee_name, date) VALUES ($1, 'EMP769960', 'Elisha', '2026-11-02')`, [mayeku]);
  await db.exec(readFileSync(resolve(__dirname, '../../../../supabase/085_employee_numbers.sql'), 'utf8'));
}, 60_000);

describe('back-fill', () => {
  test('EMP769960 becomes FKF769960 on the profile and on every copy', async () => {
    expect(await numberOf(mayeku)).toBe('FKF769960');
    const { rows: pl } = await db.query(`SELECT employee_id FROM payroll_lines WHERE user_id = $1`, [mayeku]);
    const { rows: ar } = await db.query(`SELECT employee_id FROM attendance_records WHERE user_id = $1`, [mayeku]);
    expect(pl).toEqual([{ employee_id: 'FKF769960' }]);
    expect(ar).toEqual([{ employee_id: 'FKF769960' }]);
  });
});

describe('staff card lookup', () => {
  test('the card moves to the new number; the old number no longer verifies', async () => {
    const { rows } = await db.query<{ employee_id: string }>(
      `SELECT employee_id FROM staff_card_lookup WHERE employee_id IN ('EMP769960', 'FKF769960') ORDER BY 1`);
    expect(rows).toEqual([{ employee_id: 'FKF769960' }]);
  });

  test('no card is left for a number nobody has', async () => {
    const { rows } = await db.query(
      `SELECT employee_id FROM staff_card_lookup c
        WHERE NOT EXISTS (SELECT 1 FROM users_profile p WHERE p.employee_id = c.employee_id)`);
    expect(rows).toEqual([]);
  });
});

describe('new profiles', () => {
  test('an EMP number given at creation is turned into an FKF number', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO auth.users (id, email) VALUES (uuid_generate_v4(), 'new@fkf.ke') RETURNING id`);
    const { rows: p } = await db.query<{ e: string }>(
      `INSERT INTO users_profile (id, employee_id, first_name, last_name, email, role)
       VALUES ($1, 'EMP123456', 'New', 'Hire', 'new@fkf.ke', 'employee') RETURNING employee_id e`, [rows[0].id]);
    expect(p[0].e).toBe('FKF123456');
  });

  test('if the matching FKF number is taken, a free one is used', async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO auth.users (id, email) VALUES (uuid_generate_v4(), 'clash@fkf.ke') RETURNING id`);
    const { rows: p } = await db.query<{ e: string }>(
      `INSERT INTO users_profile (id, employee_id, first_name, last_name, email, role)
       VALUES ($1, 'EMP769960', 'Clash', 'Case', 'clash@fkf.ke', 'employee') RETURNING employee_id e`, [rows[0].id]);
    expect(p[0].e).toMatch(/^FKF\d{6}$/);
    expect(p[0].e).not.toBe('FKF769960');
  });
});

describe('set_employee_number', () => {
  const setNumber = (uid: string, target: string, value: string) => asUser(db, uid, (tx) =>
    tx.query(`SELECT set_employee_number($1, $2)`, [target, value]));

  test('only HR admin / super admin', async () => {
    await expect(setNumber(emp, emp, 'FKF000001')).rejects.toThrow(/Only HR admin/);
  });

  test('rejects badly formed or duplicate numbers', async () => {
    await expect(setNumber(hr, emp, 'x')).rejects.toThrow(/3–20 letters/);
    await expect(setNumber(hr, emp, 'FKF769960')).rejects.toThrow(/already in use/);
  });

  test('HR corrects a number; copies follow', async () => {
    await setNumber(hr, mayeku, 'fkf555001');
    expect(await numberOf(mayeku)).toBe('FKF555001');
    const { rows } = await db.query(`SELECT employee_id FROM payroll_lines WHERE user_id = $1`, [mayeku]);
    expect(rows).toEqual([{ employee_id: 'FKF555001' }]);
    const { rows: cards } = await db.query(`SELECT employee_id FROM staff_card_lookup WHERE employee_id LIKE 'FKF5550%' OR employee_id = 'FKF769960'`);
    expect(cards).toEqual([{ employee_id: 'FKF555001' }]);
  });

  test('the internal rename cannot be called directly', async () => {
    await expect(asUser(db, hr, (tx) => tx.query(`SELECT rename_employee_number('FKF555001', 'X1')`)))
      .rejects.toThrow(/permission denied/);
  });
});
