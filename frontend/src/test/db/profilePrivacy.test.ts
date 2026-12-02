// 098_profile_privacy.sql: staff cannot read colleagues' salary, bank, tax or
// face data; HR/finance/CEO/auditors and the person themselves can.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, finance: string, hod: string, emp: string, colleague: string;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;

const read = (uid: string, sql: string, params: unknown[] = []) =>
  asUser(db, uid, (tx) => tx.query<Row>(sql, params)).then(r => r.rows);

beforeAll(async () => {
  db = await createLeaveDb(['030_payroll_foundation.sql', '031_payroll_approval_roles.sql', '057_payroll_sop_compliance.sql',
    '077_payroll_special_cases.sql', '093_insurance_relief_self_paid.sql']);
  await db.exec(`ALTER TABLE users_profile ADD COLUMN IF NOT EXISTS kra_pin text, ADD COLUMN IF NOT EXISTS bank_account_number text,
                 ADD COLUMN IF NOT EXISTS bank_name text, ADD COLUMN IF NOT EXISTS nssf_number text`);
  const dept = (await db.query<{ id: string }>(`INSERT INTO departments (name) VALUES ('ICT') RETURNING id`)).rows[0].id;
  hr = await addUser(db, 'hr_admin');
  finance = await addUser(db, 'finance');
  hod = await addUser(db, 'hod', dept);
  emp = await addUser(db, 'employee', dept);
  colleague = await addUser(db, 'employee', dept);
  await db.query(`UPDATE users_profile SET basic_salary = 150000, kra_pin = 'A000000001X', bank_account_number = '0123456789',
                  face_descriptor = '[0.1]'::jsonb WHERE id IN ($1, $2)`, [emp, colleague]);
  await db.exec(migration('098_profile_privacy.sql'));
}, 90_000);

describe('the profile table itself', () => {
  test('staff can still read names, department and role of colleagues', async () => {
    const rows = await read(emp, `SELECT first_name, last_name, department_id, role FROM users_profile WHERE id = $1`, [colleague]);
    expect(rows).toHaveLength(1);
  });

  test('nobody can read salary, bank or tax columns directly — not even HR', async () => {
    for (const uid of [emp, hr]) {
      await expect(read(uid, `SELECT basic_salary FROM users_profile`)).rejects.toThrow(/permission denied/);
      await expect(read(uid, `SELECT bank_account_number FROM users_profile`)).rejects.toThrow(/permission denied/);
      await expect(read(uid, `SELECT kra_pin FROM users_profile`)).rejects.toThrow(/permission denied/);
      await expect(read(uid, `SELECT face_descriptor FROM users_profile`)).rejects.toThrow(/permission denied/);
      await expect(read(uid, `SELECT * FROM users_profile`)).rejects.toThrow(/permission denied/);
    }
  });

  test('HR can still change salary and bank details', async () => {
    await asUser(db, hr, (tx) => tx.query(`UPDATE users_profile SET basic_salary = 160000, bank_name = 'KCB' WHERE id = $1`, [emp]));
    const r = (await db.query<Row>(`SELECT basic_salary, bank_name FROM users_profile WHERE id = $1`, [emp])).rows[0];
    expect([Number(r.basic_salary), r.bank_name]).toEqual([160000, 'KCB']);
  });
});

describe('users_profile_safe', () => {
  const salaryOf = async (viewer: string, of: string) =>
    (await read(viewer, `SELECT basic_salary, kra_pin, bank_account_number, face_descriptor, first_name FROM users_profile_safe WHERE id = $1`, [of]))[0];

  test('a colleague\'s salary, bank, PIN and face data are blank; the name is not', async () => {
    const r = await salaryOf(emp, colleague);
    expect([r.basic_salary, r.kra_pin, r.bank_account_number, r.face_descriptor]).toEqual([null, null, null, null]);
    expect(r.first_name).toBe('User');
  });

  test('your own are visible', async () => {
    const r = await salaryOf(emp, emp);
    expect([Number(r.basic_salary), r.kra_pin, r.bank_account_number]).toEqual([160000, 'A000000001X', '0123456789']);
  });

  test('a HOD does not see their staff\'s pay', async () => {
    expect((await salaryOf(hod, emp)).basic_salary).toBeNull();
  });

  test('HR and Finance see everyone\'s', async () => {
    expect(Number((await salaryOf(hr, colleague)).basic_salary)).toBe(150000);
    expect((await salaryOf(finance, colleague)).bank_account_number).toBe('0123456789');
  });

  test('select * works through the view', async () => {
    const rows = await read(emp, `SELECT * FROM users_profile_safe`);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.filter(r => r.basic_salary != null).map(r => r.id)).toEqual([emp]);
  });
});

describe('payroll views', () => {
  test('the ghost-worker and headcount views are for HR/finance only', async () => {
    await expect(read(emp, `SELECT * FROM v_ghost_worker_check`)).resolves.toEqual([]);
    await expect(read(emp, `SELECT * FROM v_payroll_headcount`)).resolves.toEqual([]);
    expect((await read(hr, `SELECT * FROM v_ghost_worker_check`)).length).toBeGreaterThan(0);
  });

  test('no other readable view exposes a sensitive column', async () => {
    const leaks = (await db.query(`
      SELECT DISTINCT u.view_name FROM information_schema.view_column_usage u
      WHERE u.table_schema = 'public' AND u.table_name = 'users_profile'
        AND u.column_name = ANY (public.profile_private_columns())
        AND u.view_name NOT IN ('users_profile_safe', 'v_ghost_worker_check_all', 'v_payroll_headcount_all')
        AND has_table_privilege('authenticated', format('public.%I', u.view_name), 'SELECT')`)).rows;
    expect(leaks).toEqual([]);
  });

  test('running 098 again is safe', async () => {
    await db.exec(migration('098_profile_privacy.sql'));
    expect((await salaryOf_(emp, colleague))).toBeNull();
  });
});

const salaryOf_ = async (viewer: string, of: string) =>
  (await read(viewer, `SELECT basic_salary FROM users_profile_safe WHERE id = $1`, [of]))[0].basic_salary;
