// 100_audit_who_changed_it.sql: audit entries record who made the change.
import { beforeAll, describe, expect, test } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addUser, asUser, createLeaveDb } from './leaveDb';

let db: PGlite;
let hr: string, emp: string;
type Row = Record<string, unknown>;
const latest = async (recordId: string) => (await db.query<Row>(
  `SELECT * FROM audit_logs WHERE record_id = $1 ORDER BY "timestamp" DESC, id DESC LIMIT 1`, [recordId])).rows[0];
const count = async (recordId: string) => Number((await db.query<{ n: number }>(
  `SELECT count(*)::int n FROM audit_logs WHERE record_id = $1`, [recordId])).rows[0].n);

beforeAll(async () => {
  db = await createLeaveDb(['030_payroll_foundation.sql', '072_emergency_rls_lockdown.sql', '100_audit_who_changed_it.sql']);
  hr = await addUser(db, 'hr_admin');
  emp = await addUser(db, 'employee');
  await db.query(`UPDATE users_profile SET first_name = 'Hannah', last_name = 'HR' WHERE id = $1`, [hr]);
}, 90_000);

describe('who changed it', () => {
  test('HR changes an employee\'s salary: the entry names HR as the one who did it', async () => {
    await asUser(db, hr, (tx) => tx.query(`UPDATE users_profile SET basic_salary = 90000 WHERE id = $1`, [emp]));
    const e = await latest(emp);
    expect([e.action, e.user_id, e.actor_id, e.actor_name, e.actor_role]).toEqual(['UPDATE', emp, hr, 'Hannah HR', 'hr_admin']);
    expect(e.changed_fields).toEqual(['basic_salary']);
  });

  test('a save that changes nothing is not logged', async () => {
    const before = await count(emp);
    await asUser(db, hr, (tx) => tx.query(`UPDATE users_profile SET basic_salary = 90000 WHERE id = $1`, [emp]));
    expect(await count(emp)).toBe(before);
  });

  test('changes made outside the app are marked System', async () => {
    await db.query(`UPDATE users_profile SET job_title = 'Officer' WHERE id = $1`, [emp]);
    const e = await latest(emp);
    expect([e.actor_id, e.actor_name, e.actor_role]).toEqual([null, 'System', 'system']);
  });

  test('face data is not copied into the log', async () => {
    await db.query(`UPDATE users_profile SET face_descriptor = '[0.1, 0.2]'::jsonb WHERE id = $1`, [emp]);
    const e = await latest(emp);
    expect((e.new_data as Row).face_descriptor).toBeUndefined();
    expect(e.changed_fields).toEqual(['face_descriptor']);
  });
});

describe('nobody forges entries', () => {
  test('a signed-in user cannot write to the log directly', async () => {
    await expect(asUser(db, emp, (tx) => tx.query(
      `INSERT INTO audit_logs (table_name, record_id, action) VALUES ('users_profile', $1, 'UPDATE')`, [emp])))
      .rejects.toThrow(/permission denied|row-level security/);
  });

  test('staff saving their own allowed fields still works (the trigger writes the log)', async () => {
    await asUser(db, emp, (tx) => tx.query(`UPDATE users_profile SET push_token = 'tok' WHERE id = $1`, [emp]));
    expect((await latest(emp)).actor_id).toBe(emp);
  });
});
