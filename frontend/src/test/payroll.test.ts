// Kenya payroll calculations. Expected values are computed by hand from the
// statutory rules (not from the code):
//   PAYE bands (monthly): 10% to 24,000 · 25% to 32,333 · 30% to 500,000 · 32.5% to 800,000 · 35% above
//   Personal relief 2,400. SHIF 2.75% (min 300). Housing Levy 1.5% + 1.5% employer.
//   NSSF Year 4 (Feb 2026): 6%/6%, LEL 9,000, UEL 108,000.
//   Taxable income = gross − pension (NSSF + supplementary, cap 30,000) − SHIF − Housing Levy
//   (Tax Laws (Amendment) Act 2024, effective 27 Dec 2024; KRA public notice 2157).
import { vi, describe, expect, test } from 'vitest';

vi.mock('../lib/supabaseClient', () => ({ supabase: {} }));

import {
  computeHousingLevy, computeNSSF, computePAYE, computePayrollLine, computeSHA, payrollDays, payrollRunCsv,
  type PayrollLine,
  type PayrollSettings,
} from '../services/payrollService';

const SETTINGS: PayrollSettings = {
  paye_bands: [
    { min: 0, max: 24000, rate: 0.10 },
    { min: 24000, max: 32333, rate: 0.25 },
    { min: 32333, max: 500000, rate: 0.30 },
    { min: 500000, max: 800000, rate: 0.325 },
    { min: 800000, max: null, rate: 0.35 },
  ],
  paye_personal_relief: 2400,
  nssf_tier1_ceiling: 9000,
  nssf_tier2_ceiling: 108000,
  nssf_employee_rate: 0.06,
  nssf_employer_rate: 0.06,
  sha_rate: 0.0275,
  sha_minimum: 300,
  housing_levy_employee_rate: 0.015,
  housing_levy_employer_rate: 0.015,
};

const employee = (over: Partial<Parameters<typeof computePayrollLine>[0]> = {}) => ({
  id: 'u1', employee_id: 'FKF001', basic_salary: 0, allowances: {},
  helb_monthly_amount: 0, sacco_contribution: 0, sacco_loan_repayment: 0,
  medical_premium: 0, supplementary_pension: 0, salary_advance_monthly_recovery: 0,
  ...over,
});

describe('NSSF (Year 4)', () => {
  test.each([
    // gross, tier1, tier2, employee total
    [5_000, 300, 0, 300],
    [9_000, 540, 0, 540],
    [20_000, 540, 660, 1_200],
    [100_000, 540, 5_460, 6_000],
    [108_000, 540, 5_940, 6_480],
    [500_000, 540, 5_940, 6_480], // capped at the UEL
  ])('gross %i → tier I %i, tier II %i', (gross, t1, t2, total) => {
    const n = computeNSSF(gross, SETTINGS);
    expect([n.tier1, n.tier2, n.employee, n.employer]).toEqual([t1, t2, total, total]);
  });
});

describe('PAYE bands', () => {
  test.each([
    [10_000, 1_000, 0],          // below relief
    [24_000, 2_400, 0],          // exactly the first band: fully relieved
    [32_333, 4_483.25, 2_083.25],      // 2,400 + 8,333×25% = 4,483.25
    [89_750, 21_708.35, 19_308.35],    // + 57,417×30%
    [600_000, 177_283.35, 174_883.35],   // 4,483.25 + 467,667×30% (140,300.10) + 100,000×32.5% (32,500)
    [1_000_000, 312_283.35, 309_883.35], // 4,483.25 + 140,300.10 + 300,000×32.5% + 200,000×35%
  ])('taxable %s → before relief %s, after %s', (taxable, before, after) => {
    const r = computePAYE(taxable, SETTINGS.paye_bands, SETTINGS.paye_personal_relief);
    expect([r.payeBeforeRelief, r.paye]).toEqual([before, after]);
  });
});

describe('SHIF and Housing Levy', () => {
  test('SHIF is 2.75% with a KES 300 minimum', () => {
    expect(computeSHA(100_000, SETTINGS)).toBe(2_750);
    expect(computeSHA(8_000, SETTINGS)).toBe(300);
  });
  test('Housing Levy is 1.5% each side', () => {
    expect(computeHousingLevy(100_000, SETTINGS)).toEqual({ employee: 1_500, employer: 1_500 });
  });
});

describe('full payroll line', () => {
  test('KES 100,000 gross: SHIF and Housing Levy reduce taxable income', () => {
    const l = computePayrollLine(employee({ basic_salary: 80_000, allowances: { house: 20_000 } }), SETTINGS);
    expect(l.gross_pay).toBe(100_000);
    expect(l.nssf_tier1 + l.nssf_tier2).toBe(6_000);
    expect(l.sha_amount).toBe(2_750);
    expect(l.housing_levy_employee).toBe(1_500);
    expect(l.taxable_income).toBe(89_750);   // 100,000 − 6,000 − 2,750 − 1,500
    expect(l.paye_amount).toBe(19_308.35);
    expect(l.total_deductions).toBe(29_558.35);
    expect(l.net_pay).toBe(70_441.65);
    expect(l.nssf_employer).toBe(6_000);
    expect(l.housing_levy_employer).toBe(1_500);
  });

  test('low earner (KES 20,000): no PAYE after personal relief', () => {
    const l = computePayrollLine(employee({ basic_salary: 20_000 }), SETTINGS);
    expect(l.taxable_income).toBe(17_950);   // 20,000 − 1,200 − 550 − 300
    expect(l.paye_amount).toBe(0);
    expect(l.net_pay).toBe(17_950);
  });

  test('high earner (KES 300,000)', () => {
    const l = computePayrollLine(employee({ basic_salary: 300_000 }), SETTINGS);
    expect(l.taxable_income).toBe(280_770);  // 300,000 − 6,480 − 8,250 − 4,500
    expect(l.paye_amount).toBe(76_614.35);
    expect(l.net_pay).toBeCloseTo(300_000 - 6_480 - 8_250 - 4_500 - 76_614.35, 2);
  });

  test('pension deduction (NSSF + supplementary) is capped at KES 30,000', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, supplementary_pension: 30_000 }), SETTINGS);
    expect(l.taxable_income).toBe(65_750);   // 100,000 − 30,000 cap − 2,750 − 1,500
    expect(l.paye_amount).toBe(12_108.35);
    expect(l.net_pay).toBeCloseTo(100_000 - (6_000 + 2_750 + 1_500 + 12_108.35) - 30_000, 2);
  });

  test('insurance relief is 15% of the medical premium, capped at KES 5,000', () => {
    const small = computePayrollLine(employee({ basic_salary: 100_000, medical_premium: 10_000 }), SETTINGS);
    expect(small.insurance_relief).toBe(1_500);
    expect(small.paye_amount).toBeCloseTo(19_308.35 - 1_500, 2);
    const big = computePayrollLine(employee({ basic_salary: 100_000, medical_premium: 40_000 }), SETTINGS);
    expect(big.insurance_relief).toBe(5_000);
  });

  test('premiums the employee pays themselves give relief but are not deducted from pay', () => {
    // Two policies paid by direct debit: 3,008 + 5,013 = 8,021 a month
    const base = computePayrollLine(employee({ basic_salary: 321_363 }), SETTINGS);
    const own = computePayrollLine(employee({ basic_salary: 321_363, insurance_premium_self_paid: 8_021 }), SETTINGS);
    expect(own.insurance_relief).toBe(1_203.15);
    expect(own.medical_premium).toBe(0);
    expect(own.paye_amount).toBeCloseTo(base.paye_amount - 1_203.15, 2);
    expect(own.net_pay).toBeCloseTo(base.net_pay + 1_203.15, 2);
    // combined with a premium deducted through payroll, still capped at 5,000
    const both = computePayrollLine(employee({ basic_salary: 321_363, insurance_premium_self_paid: 8_021, medical_premium: 30_000 }), SETTINGS);
    expect(both.insurance_relief).toBe(5_000);
    // secondary employment: no relief
    const sec = computePayrollLine(employee({ basic_salary: 321_363, insurance_premium_self_paid: 8_021, tax_employment_category: 'secondary' }), SETTINGS);
    expect(sec.insurance_relief).toBe(0);
  });

  test('unpaid days prorate fixed pay; variable pay is not prorated', () => {
    const l = computePayrollLine(employee({ basic_salary: 66_000 }), SETTINGS, [], 11, 22, { overtime_amount: 5_000 });
    expect(l.gross_pay).toBe(33_000 + 5_000);
  });

  test('benefits in kind are taxed but not paid in cash', () => {
    const base = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS);
    const bik = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22, { benefits_in_kind: 10_000 });
    expect(bik.gross_pay).toBe(100_000);
    expect(bik.taxable_income).toBe(base.taxable_income + 10_000);
    expect(bik.paye_amount).toBe(base.paye_amount + 3_000);  // 30% band
  });

  test('HELB, SACCO, advances and other deductions come off net pay, not taxable income', () => {
    const l = computePayrollLine(
      employee({ basic_salary: 100_000, helb_monthly_amount: 2_000, sacco_contribution: 3_000,
                 sacco_loan_repayment: 1_000, salary_advance_monthly_recovery: 4_000 }),
      SETTINGS, [{ name: 'Welfare', amount: 500 }]);
    expect(l.taxable_income).toBe(89_750);
    expect(l.net_pay).toBeCloseTo(70_441.65 - 2_000 - 3_000 - 1_000 - 4_000 - 500, 2);
  });

  test('benefits in kind within the annual exemption (≤ 60,000/yr = 5,000/month) are not taxed', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22, { benefits_in_kind: 4_000 });
    expect(l.bik_taxable).toBe(0);
    expect(l.taxable_income).toBe(89_750);
    expect(l.paye_amount).toBe(19_308.35);
  });

  test('net pay never goes negative', () => {
    const l = computePayrollLine(employee({ basic_salary: 10_000, salary_advance_monthly_recovery: 50_000 }), SETTINGS);
    expect(l.net_pay).toBe(0);
  });
});

// ─── Special cases (migration 077) ───────────────────────────────────────────
// Base: KES 100,000 gross → NSSF 6,000, SHIF 2,750, Housing Levy 1,500,
// taxable 89,750, PAYE before relief 21,708, PAYE 19,308.
const PERIOD = { periodEnd: '2026-09-30' };

describe('per diem (ITA s.5(2)(a), KES 10,000/day tax-free)', () => {
  test('within the daily limit: all tax-free, and outside the NSSF/SHIF/Housing Levy base', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22,
      { per_diem_amount: 15_000, per_diem_days: 3 }, PERIOD);
    expect(l.per_diem_exempt).toBe(15_000);
    expect(l.gross_pay).toBe(115_000);
    expect(l.taxable_income).toBe(89_750);
    expect(l.paye_amount).toBe(19_308.35);
    expect(l.net_pay).toBeCloseTo(115_000 - 29_558.35, 2);
  });

  test('above the limit: only the excess is pay', () => {
    // 30,000 for 2 days → 20,000 tax-free, 10,000 taxable → base 110,000
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22,
      { per_diem_amount: 30_000, per_diem_days: 2 }, PERIOD);
    expect(l.per_diem_exempt).toBe(20_000);
    expect(l.nssf_tier1 + l.nssf_tier2).toBe(6_480);
    expect(l.sha_amount).toBe(3_025);
    expect(l.housing_levy_employee).toBe(1_650);
    expect(l.taxable_income).toBe(98_845);   // 110,000 − 6,480 − 3,025 − 1,650
    expect(l.paye_amount).toBe(22_036.85);
    expect(l.net_pay).toBeCloseTo(130_000 - (6_480 + 3_025 + 1_650 + 22_036.85), 2);
  });

  test('no travel days recorded: the whole per diem is taxable pay', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22,
      { per_diem_amount: 30_000 }, PERIOD);
    expect(l.per_diem_exempt).toBe(0);
    expect(l.taxable_income).toBe(117_995);  // 130,000 − 6,480 − 3,575 − 1,950
    expect(l.paye_amount).toBe(27_781.85);
  });

  test('the daily limit comes from payroll settings when set', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), { ...SETTINGS, limits: { per_diem_daily_exempt: 2_000 } },
      [], 0, 22, { per_diem_amount: 30_000, per_diem_days: 2 }, PERIOD);
    expect(l.per_diem_exempt).toBe(4_000);
  });
});

describe('deductions from taxable income', () => {
  test('owner-occupier mortgage interest, capped at 30,000/month', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, mortgage_interest_monthly: 40_000 }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.mortgage_interest_deduction).toBe(30_000);
    expect(l.taxable_income).toBe(59_750);
    expect(l.paye_amount).toBe(10_308.35);
    expect(l.net_pay).toBeCloseTo(100_000 - (6_000 + 2_750 + 1_500 + 10_308.35), 2);  // tax only — not a payroll deduction
  });

  test('post-retirement medical fund, capped at 15,000/month', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, post_retirement_medical_monthly: 20_000 }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.prmf_deduction).toBe(15_000);
    expect(l.taxable_income).toBe(74_750);
    expect(l.paye_amount).toBe(14_808.35);
  });
});

describe('persons with disability (first 150,000/month exempt)', () => {
  const cert = { disability_exemption_cert_no: 'KRA/PWD/123', disability_exemption_expiry: '2028-12-31' };

  test('income under the exemption: no PAYE', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, ...cert }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.disability_exemption).toBe(89_750);
    expect(l.taxable_income).toBe(0);
    expect(l.paye_amount).toBe(0);
  });

  test('income above it: taxed on the excess, with personal relief', () => {
    const l = computePayrollLine(employee({ basic_salary: 300_000, ...cert }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.disability_exemption).toBe(150_000);
    expect(l.taxable_income).toBe(130_770);  // 280,770 − 150,000
    expect(l.paye_amount).toBe(31_614.35);
  });

  test('expired certificate: no exemption', () => {
    const l = computePayrollLine(employee({ basic_salary: 300_000, ...cert, disability_exemption_expiry: '2026-09-29' }),
      SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.disability_exemption).toBe(0);
    expect(l.paye_amount).toBe(76_614.35);
  });

  test('no certificate number: no exemption', () => {
    const l = computePayrollLine(employee({ basic_salary: 300_000, ...cert, disability_exemption_cert_no: ' ' }),
      SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.disability_exemption).toBe(0);
  });
});

describe('non-resident employee', () => {
  test('normal bands and deductions, but no personal or insurance relief', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, tax_residency: 'non_resident', medical_premium: 10_000 }),
      SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.tax_basis).toBe('non_resident');
    expect(l.taxable_income).toBe(89_750);
    expect(l.personal_relief).toBe(0);
    expect(l.insurance_relief).toBe(0);
    expect(l.paye_amount).toBe(21_708.35);
  });

  test('mortgage interest deduction does not apply', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, tax_residency: 'non_resident', mortgage_interest_monthly: 30_000 }),
      SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.mortgage_interest_deduction).toBe(0);
  });
});

describe('secondary employment', () => {
  // KRA P10: NSSF, SHIF and Housing Levy still reduce taxable pay; then a flat 35%,
  // no personal or insurance relief, no mortgage/PRMF (claimed at the main employer)
  test('35% of taxable pay after NSSF, SHIF and Housing Levy; no reliefs', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000, tax_employment_category: 'secondary',
      mortgage_interest_monthly: 30_000, medical_premium: 10_000 }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.tax_basis).toBe('secondary');
    expect(l.pension_deduction).toBe(6_000);
    expect(l.mortgage_interest_deduction).toBe(0);
    expect(l.taxable_income).toBe(89_750);              // 100,000 − 6,000 − 2,750 − 1,500
    expect(l.personal_relief).toBe(0);
    expect(l.insurance_relief).toBe(0);
    expect(l.paye_amount).toBe(31_412.5);               // 35% × 89,750
    // statutory contributions are still deducted from pay
    expect(l.nssf_tier1 + l.nssf_tier2 + l.sha_amount + l.housing_levy_employee).toBe(10_250);
    expect(l.net_pay).toBe(100_000 - (10_250 + 31_412.5) - 10_000);
  });

  test('FKF case: gross 155,445.26 as a secondary job', () => {
    // NSSF 6,480 · SHIF 4,274.74 · AHL 2,331.68 → taxable 142,358.84 × 35% = 49,825.59
    const l = computePayrollLine(employee({ basic_salary: 155_445.26, tax_employment_category: 'secondary' }),
      SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.taxable_income).toBe(142_358.84);
    expect(l.paye_amount).toBe(49_825.59);
    expect(l.net_pay).toBe(92_533.25);
  });
});

describe('salary arrears on a payslip line', () => {
  test('arrears are paid in cash now; SHIF and Housing Levy charged on them; PAYE from the spread-back', () => {
    // arrears 30,000 for Jul–Sep 2026; spread-back PAYE 8,619 (see arrears.test.ts)
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22,
      { arrears_amount: 30_000, arrears_paye: 8_619 }, PERIOD);
    expect(l.gross_pay).toBe(130_000);
    expect(l.nssf_tier1 + l.nssf_tier2).toBe(6_000);      // not recomputed for past months
    expect(l.sha_amount).toBe(3_575);                     // 2,750 + 825
    expect(l.housing_levy_employee).toBe(1_950);          // 1,500 + 450
    expect([l.arrears_sha, l.arrears_housing_levy]).toEqual([825, 450]);
    expect(l.taxable_income).toBe(89_750);                // this month only
    expect(l.arrears_paye).toBe(8_619);
    expect(l.paye_amount).toBe(27_927.35);                   // 19,308 + 8,619
    expect(l.net_pay).toBe(90_547.65);
  });

  test('no arrears amount → arrears PAYE ignored', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22, { arrears_paye: 5_000 }, PERIOD);
    expect(l.paye_amount).toBe(19_308.35);
  });
});

describe('final dues on a payslip line', () => {
  test('leave and notice pay are ordinary pay; severance and gratuity are lump sums taxed separately', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22, {
      leave_pay: 50_000, notice_pay: 100_000,
      severance_pay: 400_000, gratuity_amount: 240_000, gratuity_exempt: 120_000,
      terminal_paye: 156_000,   // 120,000 severance + 36,000 gratuity (see finalDues.test.ts)
    }, PERIOD);
    expect(l.gross_pay).toBe(890_000);
    expect(l.nssf_tier1 + l.nssf_tier2).toBe(6_480);   // on 250,000 of ordinary pay
    expect(l.sha_amount).toBe(6_875);
    expect(l.housing_levy_employee).toBe(3_750);
    expect(l.taxable_income).toBe(232_895);            // 250,000 − 6,480 − 6,875 − 3,750
    expect(l.paye_amount).toBe(218_251.85);   // (4,483.25 + 200,562×30% − 2,400 = 62,251.85) + 156,000
    expect(l.net_pay).toBeCloseTo(890_000 - (6_480 + 6_875 + 3_750 + 218_251.85), 2);
  });

  test('terminal PAYE is ignored when there are no lump sums', () => {
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 0, 22, { terminal_paye: 9_999 }, PERIOD);
    expect(l.paye_amount).toBe(19_308.35);
  });
});

describe('payrollDays (paid days on a line)', () => {
  const base = { workingDays: 21, unpaidLeaveDays: 0, preHireDays: 0, unexplainedDays: 0, attUnpaidDays: 0 };

  test('a full month', () => {
    expect(payrollDays(base)).toEqual({ unpaidDays: 0, daysWorked: 21, attUnpaidDays: 0 });
  });

  test('unpaid leave, days before the start date and absences HR marked unpaid all add up', () => {
    expect(payrollDays({ ...base, unpaidLeaveDays: 2, preHireDays: 5, unexplainedDays: 3, attUnpaidDays: 1 }))
      .toEqual({ unpaidDays: 8, daysWorked: 13, attUnpaidDays: 1 });
  });

  test('unexplained absences cost nothing unless HR marks them unpaid', () => {
    expect(payrollDays({ ...base, unexplainedDays: 4 }).daysWorked).toBe(21);
  });

  test("HR's choice is capped when clock-ins are corrected later", () => {
    expect(payrollDays({ ...base, unexplainedDays: 1, attUnpaidDays: 3 }))
      .toEqual({ unpaidDays: 1, daysWorked: 20, attUnpaidDays: 1 });
  });

  test('never below zero days', () => {
    expect(payrollDays({ ...base, preHireDays: 30 }).daysWorked).toBe(0);
  });

  test("a leaver's final-dues days worked wins", () => {
    expect(payrollDays({ ...base, unpaidLeaveDays: 2, finalDuesDaysWorked: 10 }))
      .toEqual({ unpaidDays: 11, daysWorked: 10, attUnpaidDays: 0 });
  });
});

describe('amounts are kept to the cent', () => {
  test('KES 33,333 gross: SHIF, Housing Levy and PAYE carry cents', () => {
    const l = computePayrollLine(employee({ basic_salary: 33_333 }), SETTINGS, [], 0, 22, {}, PERIOD);
    expect(l.sha_amount).toBe(916.66);              // 2.75% = 916.6575
    expect(l.housing_levy_employee).toBe(500);      // 1.5% = 499.995
    expect(l.nssf_tier1 + l.nssf_tier2).toBe(1_999.98);  // 540 + 6% × 24,333
    // taxable = 33,333 − 1,999.98 − 916.66 − 500 = 29,916.36
    expect(l.taxable_income).toBe(29_916.36);
    // 2,400 + 5,916.36 × 25% (1,479.09) = 3,879.09 − 2,400 relief = 1,479.09
    expect(l.paye_amount).toBe(1_479.09);
    expect(l.net_pay).toBe(33_333 - 1_999.98 - 916.66 - 500 - 1_479.09);
  });

  test('a part month is paid to the cent, not rounded to the shilling', () => {
    // 100,000 × 20/21 = 95,238.095… → 95,238.10
    const l = computePayrollLine(employee({ basic_salary: 100_000 }), SETTINGS, [], 1, 21, {}, PERIOD);
    expect(l.gross_pay).toBe(95_238.1);
  });
});

describe('downloading a run (CSV)', () => {
  const asLine = (over: Partial<Parameters<typeof computePayrollLine>[0]>, name: string, extra: Record<string, unknown> = {}) => ({
    ...computePayrollLine(employee(over), SETTINGS, [], 0, 21, {}, PERIOD),
    days_worked: 21, profile: { first_name: name, last_name: 'Test', kra_pin: 'A000000000X' }, ...extra,
  }) as unknown as PayrollLine;
  const run = { pay_period_year: 2026, pay_period_month: 11, status: 'draft', working_days_in_period: 21 } as const;
  const lines = [
    asLine({ basic_salary: 100_000, employee_id: 'FKF1' }, 'Alpha'),
    asLine({ basic_salary: 50_000, allowances: { airtime: 3_000 }, employee_id: 'FKF2' }, 'Beta'),
  ];
  const csv = payrollRunCsv(lines, run);
  const rows = csv.replace('﻿', '').split('\n');
  const head = rows[3].split(',');

  test('marked as a draft, with the period', () => {
    expect(rows[0]).toBe('FKF Payroll — November 2026');
    expect(rows[1]).toMatch(/^Status: DRAFT — not approved/);
  });

  test('allowances get their own column; all-zero optional columns are left out', () => {
    expect(head).toContain('Airtime');
    expect(head).toContain('Net pay');
    expect(head).not.toContain('Overtime');
    expect(head).not.toContain('Severance');
  });

  test('one row per employee, amounts to the cent, and a totals row', () => {
    expect(rows).toHaveLength(4 + 2 + 1);
    const col = (r: string, h: string) => r.split(',')[head.indexOf(h)];
    expect(col(rows[4], 'PAYE')).toBe('19308.35');
    expect(col(rows[5], 'Airtime')).toBe('3000.00');
    const total = rows[6];
    expect(col(total, 'Employee No')).toBe('TOTAL');
    expect(col(total, 'Gross pay')).toBe('153000.00');
    expect(Number(col(total, 'Net pay'))).toBeCloseTo(lines[0].net_pay + lines[1].net_pay, 2);
  });
});
