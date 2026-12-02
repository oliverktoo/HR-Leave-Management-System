// 099_payroll_return_to_draft.sql: HR sends a run that is not yet approved back
// to draft, keeping everything on it.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, finance: string, ceo: string, emp: string;
const migration = (f: string) => readFileSync(resolve(__dirname, '../../../../supabase', f), 'utf8');
type Row = Record<string, unknown>;

let month = 0;
const run = async (status: string) => (await db.query<{ id: string }>(
  `INSERT INTO payroll_runs (pay_period_year, pay_period_month, status, finance_reviewer_id, finance_approved_at)
   VALUES (2026, $3, $1, $2, now()) RETURNING id`, [status, finance, ++month])).rows[0].id;
const back = (uid: string, id: string, reason = 'Insurance relief to apply') =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM payroll_return_to_draft($1, $2)`, [id, reason])).then(r => r.rows[0]);

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '030_payroll_foundation.sql', '031_payroll_approval_roles.sql',
    '032_payroll_leave_integration.sql', '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql',
    '076_payslip_release.sql', '077_payroll_special_cases.sql', '078_salary_arrears.sql',
    '041_exit_management.sql', '079_final_dues.sql', '081_payroll_lines_deduction_columns.sql',
    '082_remove_employee_from_run.sql', '099_payroll_return_to_draft.sql']);
  hr = await addUser(db, 'hr_admin');
  finance = await addUser(db, 'finance');
  ceo = await addUser(db, 'ceo');
  emp = await addUser(db, 'employee');
}, 90_000);

describe('back to draft', () => {
  test('a run waiting for Finance goes back to draft, keeping its lines', async () => {
    const id = await run('pending_finance');
    await db.query(`INSERT INTO payroll_lines (run_id, user_id, gross_pay, net_pay, bonus_amount) VALUES ($1, $2, 50000, 40000, 2500)`, [id, emp]);
    const r = await back(hr, id);
    expect([r.status, r.finance_reviewer_id, r.finance_approved_at]).toEqual(['draft', null, null]);
    const line = (await db.query<Row>(`SELECT bonus_amount FROM payroll_lines WHERE run_id = $1`, [id])).rows[0];
    expect(Number(line.bonus_amount)).toBe(2500);
    const log = (await db.query<Row>(`SELECT action, old_values, notes FROM payroll_audit_log WHERE run_id = $1`, [id])).rows[0];
    expect([log.action, (log.old_values as Row).status, log.notes]).toEqual(['returned_to_draft', 'pending_finance', 'Insurance relief to apply']);
    const told = (await db.query(`SELECT user_id FROM notifications WHERE title = 'Payroll returned to draft'`)).rows.map(r => (r as Row).user_id).sort();
    expect(told).toEqual([finance, ceo].sort());
  });

  test('rejected runs too', async () => {
    expect((await back(hr, await run('rejected'))).status).toBe('draft');
  });

  test('not approved or paid runs, not without a reason, HR only', async () => {
    await expect(back(hr, await run('approved'))).rejects.toThrow(/not yet approved .*approved/);
    await expect(back(hr, await run('paid'))).rejects.toThrow(/not yet approved/);
    const id = await run('pending_ceo');
    await expect(back(hr, id, ' ')).rejects.toThrow(/reason/);
    await expect(back(finance, id)).rejects.toThrow(/Only HR admin or super admin/);
    await expect(back(emp, id)).rejects.toThrow(/Only HR admin or super admin/);
  });
});
