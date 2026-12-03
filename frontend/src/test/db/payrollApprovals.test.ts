// 102_payroll_approval_steps.sql: each role can take only its own next step.
// Reported: Finance got "new row violates row-level security policy" on Approve.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, finance: string, financeAsSecond: string, ceo: string, emp: string;
let runId: string;
type Row = Record<string, unknown>;

const act = (uid: string, action: string, comments: string | null = null, id = runId) =>
  asUser(db, uid, (tx) => tx.query<Row>(`SELECT * FROM payroll_run_action($1, $2, $3)`, [id, action, comments])).then(r => r.rows[0]);
const status = async (id = runId) => (await db.query<{ status: string }>(`SELECT status FROM payroll_runs WHERE id = $1`, [id])).rows[0].status;

beforeAll(async () => {
  db = await createLeaveDb(['021_ooo_requests.sql', '030_payroll_foundation.sql', '031_payroll_approval_roles.sql',
    '032_payroll_leave_integration.sql', '057_payroll_sop_compliance.sql', '058_payroll_gap_fixes.sql',
    '102_payroll_approval_steps.sql']);
  hr = await addUser(db, 'hr_admin');
  finance = await addUser(db, 'finance');
  financeAsSecond = await addUser(db, 'hod');
  await db.query(`UPDATE users_profile SET secondary_role = 'finance' WHERE id = $1`, [financeAsSecond]);
  ceo = await addUser(db, 'ceo');
  emp = await addUser(db, 'employee');
  runId = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES (2026, 11, 'draft') RETURNING id`)).rows[0].id;
}, 90_000);

describe('the approval chain', () => {
  test('HR submits and approves', async () => {
    await act(hr, 'submit');
    expect((await act(hr, 'approve_hr', 'Checked')).status).toBe('pending_finance');
    expect((await db.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND title = 'Payroll to approve'`, [finance])).rows).toHaveLength(1);
  });

  test('Finance approves (the reported error) and it moves to the CEO', async () => {
    await expect(act(ceo, 'approve_finance')).rejects.toThrow(/This step is for finance, super admin/);
    const r = await act(finance, 'approve_finance', 'CONFIRMED');
    expect([r.status, r.finance_reviewer_id, r.finance_comments]).toEqual(['pending_ceo', finance, 'CONFIRMED']);
    const log = (await db.query<Row>(`SELECT action, old_values, new_values FROM payroll_audit_log WHERE run_id = $1 AND action = 'approve_finance'`, [runId])).rows[0];
    expect([(log.old_values as Row).status, (log.new_values as Row).status]).toEqual(['pending_finance', 'pending_ceo']);
  });

  test('the CEO approves; Finance marks it paid', async () => {
    await expect(act(finance, 'approve_ceo')).rejects.toThrow(/This step is for ceo, super admin/);
    expect((await act(ceo, 'approve_ceo')).status).toBe('approved');
    expect((await act(finance, 'mark_paid')).status).toBe('paid');
  });

  test('steps out of order are refused', async () => {
    await expect(act(finance, 'approve_finance')).rejects.toThrow(/This run is paid — it is not waiting for this step/);
  });
});

describe('other rules', () => {
  test('someone with Finance as a second role can approve; rejecting needs a reason', async () => {
    const id = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES (2026, 12, 'pending_finance') RETURNING id`)).rows[0].id;
    await expect(act(financeAsSecond, 'reject_finance', ' ', id)).rejects.toThrow(/reason/);
    const r = await act(financeAsSecond, 'reject_finance', 'PAYE for two staff to recheck', id);
    expect(r.status).toBe('rejected');
    expect((await db.query(`SELECT 1 FROM notifications WHERE user_id = $1 AND title = 'Payroll rejected'`, [hr])).rows).toHaveLength(1);
    expect((await act(hr, 'submit', null, id)).status).toBe('pending_hr');   // resubmitted after fixing
  });

  test('staff cannot act, and Finance can no longer change a run directly', async () => {
    const id = (await db.query<{ id: string }>(`INSERT INTO payroll_runs (pay_period_year, pay_period_month, status) VALUES (2027, 1, 'pending_finance') RETURNING id`)).rows[0].id;
    await expect(act(emp, 'approve_finance', null, id)).rejects.toThrow(/This step is for/);
    const res = await asUser(db, finance, (tx) => tx.query(`UPDATE payroll_runs SET status = 'paid' WHERE id = $1`, [id])).catch((e: Error) => e);
    if (!(res instanceof Error)) expect(res.affectedRows ?? 0).toBe(0);
    expect(await status(id)).toBe('pending_finance');
  });
});
