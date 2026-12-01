// Consultant fees with withholding tax (Income Tax Act, Third Schedule).
import { vi, describe, expect, test } from 'vitest';

vi.mock('../lib/supabaseClient', () => ({ supabase: {} }));

import {
  computeConsultantPayment, defaultWhtRate, whtDueDate, whtScheduleCsv, type ConsultantPayment,
} from '../services/consultantService';

describe('default WHT rate', () => {
  test.each([
    ['resident', 'professional', 0.05],
    ['resident', 'consultancy', 0.05],
    ['resident', 'management', 0.05],
    ['resident', 'training', 0.05],
    ['resident', 'contractual', 0.03],
    ['non_resident', 'professional', 0.20],
    ['non_resident', 'contractual', 0.20],
  ] as const)('%s %s → %s', (residency, service, rate) => {
    expect(defaultWhtRate(residency, service)).toBe(rate);
  });
});

describe('fee, WHT and net', () => {
  test('November WHT tab: 150,000 at 5% → WHT 7,500, net 142,500', () => {
    expect(computeConsultantPayment(150_000, 0, 0.05)).toEqual({ wht: 7_500, net: 142_500 });
  });

  test('WHT on the fee only; VAT paid in full', () => {
    expect(computeConsultantPayment(100_000, 16_000, 0.05)).toEqual({ wht: 5_000, net: 111_000 });
  });

  test('kept to the cent', () => {
    expect(computeConsultantPayment(33_333.33, 0, 0.03)).toEqual({ wht: 1_000, net: 32_333.33 });  // 999.9999 → 1,000.00
    expect(computeConsultantPayment(12_345.67, 0, 0.05)).toEqual({ wht: 617.28, net: 11_728.39 });
  });
});

describe('WHT due date: 5 working days after payment', () => {
  test('paid Monday → due the next Monday', () => {
    expect(whtDueDate('2026-11-30T10:00:00').toDateString()).toBe(new Date('2026-12-07T12:00:00').toDateString());
  });
  test('paid Friday → due the next Friday', () => {
    expect(whtDueDate('2026-11-27T10:00:00').toDateString()).toBe(new Date('2026-12-04T12:00:00').toDateString());
  });
});

describe('WHT schedule export', () => {
  const p = (status: ConsultantPayment['status']): ConsultantPayment => ({
    id: status, consultant_id: 'c', pay_period_year: 2026, pay_period_month: 11, description: 'Consultancy fee',
    invoice_number: 'INV-7', invoice_date: '2026-11-25', fee_amount: 150_000, vat_amount: 0, wht_rate: 0.05,
    wht_amount: 7_500, net_payable: 142_500, status, prepared_by: null, approved_by: null, approved_at: null,
    paid_at: '2026-11-28T09:00:00Z', payment_reference: 'EFT1', wht_remitted_at: null, wht_prn: null, notes: null,
    consultant: { name: 'Consultant, Test', kra_pin: 'A000000001X', residency: 'resident', service_type: 'professional',
                  bank_name: null, bank_branch: null, bank_account_number: null },
  });

  test('lists paid items only, with PIN, rate and amounts', () => {
    const lines = whtScheduleCsv([p('paid'), p('approved'), p('draft')]).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('A000000001X,"Consultant, Test",Resident,Professional fees,INV-7,2026-11-25,2026-11-28,150000.00,5.00,7500.00,');
  });
});
