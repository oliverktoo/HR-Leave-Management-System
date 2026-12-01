// 086_consultants.sql: consultants paid a fee with withholding tax, outside payroll.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, finance: string, finance2: string, emp: string, linkedStaff: string, consultant: string;

type Payment = { id: string; status: string; wht_amount: string; net_payable: string };
const addPayment = (uid: string, fee = 150_000, vat = 0, rate = 0.05) => asUser(db, uid, (tx) =>
  tx.query<Payment>(
    `INSERT INTO consultant_payments (consultant_id, pay_period_year, pay_period_month, fee_amount, vat_amount, wht_rate, invoice_number)
     VALUES ($1, 2026, 11, $2, $3, $4, 'INV-1') RETURNING id, status, wht_amount, net_payable`,
    [consultant, fee, vat, rate])).then(r => r.rows[0]);
const act = (uid: string, id: string, action: string, ref: string | null = null) => asUser(db, uid, (tx) =>
  tx.query<Payment>(`SELECT * FROM consultant_payment_action($1, $2, $3)`, [id, action, ref])).then(r => r.rows[0]);

beforeAll(async () => {
  db = await createLeaveDb(['030_payroll_foundation.sql', '086_consultants.sql']);
  hr = await addUser(db, 'hr_admin');
  finance = await addUser(db, 'finance');
  finance2 = await addUser(db, 'finance');
  emp = await addUser(db, 'employee');
  linkedStaff = await addUser(db, 'employee');   // has a staff login
  const { rows } = await asUser(db, hr, (tx) => tx.query<{ id: string }>(
    `INSERT INTO consultants (name, kra_pin, monthly_fee, user_id) VALUES ('Test Consultant', 'A000000001X', 150000, $1) RETURNING id`,
    [linkedStaff]));
  consultant = rows[0].id;
}, 60_000);

describe('register', () => {
  test('a linked staff login is taken off payroll and marked consultant', async () => {
    const { rows } = await db.query(`SELECT employment_type, payroll_active FROM users_profile WHERE id = $1`, [linkedStaff]);
    expect(rows[0]).toEqual({ employment_type: 'consultant', payroll_active: false });
  });

  test('employees cannot see or add consultants', async () => {
    expect((await asUser(db, emp, (tx) => tx.query(`SELECT * FROM consultants`))).rows).toEqual([]);
    await expect(asUser(db, emp, (tx) => tx.query(`INSERT INTO consultants (name) VALUES ('X')`))).rejects.toThrow(/row-level security/);
  });

  test('the same KRA PIN cannot be registered twice', async () => {
    await expect(asUser(db, hr, (tx) => tx.query(`INSERT INTO consultants (name, kra_pin) VALUES ('Dup', 'a000000001x')`)))
      .rejects.toThrow(/consultants_kra_pin_key/);
  });
});

describe('withholding tax', () => {
  test('5% of 150,000 = 7,500; net 142,500 (as on the November WHT tab)', async () => {
    const p = await addPayment(hr);
    expect([Number(p.wht_amount), Number(p.net_payable), p.status]).toEqual([7_500, 142_500, 'draft']);
  });

  test('WHT is on the fee, not the VAT; VAT is paid in full', async () => {
    const p = await addPayment(hr, 100_000, 16_000, 0.05);
    expect([Number(p.wht_amount), Number(p.net_payable)]).toEqual([5_000, 111_000]);
  });

  test('the browser cannot set WHT or net itself', async () => {
    const { rows } = await asUser(db, hr, (tx) => tx.query<Payment>(
      `INSERT INTO consultant_payments (consultant_id, pay_period_year, pay_period_month, fee_amount, wht_rate, wht_amount, net_payable)
       VALUES ($1, 2026, 11, 50000, 0.2, 1, 49999) RETURNING wht_amount, net_payable`, [consultant]));
    expect([Number(rows[0].wht_amount), Number(rows[0].net_payable)]).toEqual([10_000, 40_000]);
  });

  test('a payment cannot be created already approved', async () => {
    await expect(asUser(db, hr, (tx) => tx.query(
      `INSERT INTO consultant_payments (consultant_id, pay_period_year, pay_period_month, fee_amount, wht_rate, status)
       VALUES ($1, 2026, 11, 1000, 0.05, 'approved')`, [consultant]))).rejects.toThrow(/start as draft/);
  });
});

describe('workflow', () => {
  let id = '';
  beforeAll(async () => { id = (await addPayment(finance)).id; });

  test('status cannot be changed by a plain update', async () => {
    await expect(asUser(db, finance2, (tx) => tx.query(
      `UPDATE consultant_payments SET status = 'paid' WHERE id = $1`, [id]))).rejects.toThrow(/Use Approve/);
  });

  test('HR cannot approve; the preparer cannot approve their own', async () => {
    await expect(act(hr, id, 'approve')).rejects.toThrow(/Only Finance/);
    await expect(act(finance, id, 'approve')).rejects.toThrow(/cannot also approve/);
  });

  test('another Finance user approves; then it is locked', async () => {
    expect((await act(finance2, id, 'approve')).status).toBe('approved');
    await expect(asUser(db, hr, (tx) => tx.query(
      `UPDATE consultant_payments SET fee_amount = 1 WHERE id = $1`, [id]))).rejects.toThrow(/can no longer be edited/);
  });

  test('WHT remittance needs the payment made first, and a KRA reference', async () => {
    await expect(act(finance, id, 'wht_remitted', 'PRN1')).rejects.toThrow(/after the payment is made/);
    expect((await act(hr, id, 'paid', 'EFT-123')).status).toBe('paid');
    await expect(act(finance, id, 'wht_remitted', ' ')).rejects.toThrow(/PRN/);
    await act(finance, id, 'wht_remitted', '2026110012345');
    const { rows } = await db.query(`SELECT payment_reference, wht_prn FROM consultant_payments WHERE id = $1`, [id]);
    expect(rows[0]).toEqual({ payment_reference: 'EFT-123', wht_prn: '2026110012345' });
  });

  test('a paid payment cannot be cancelled; employees can do nothing', async () => {
    await expect(act(finance, id, 'cancel')).rejects.toThrow(/cannot be cancelled/);
    await expect(act(emp, id, 'paid')).rejects.toThrow(/Only Finance/);
  });
});
