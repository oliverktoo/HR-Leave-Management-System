// Payroll amounts are kept to the cent (2 decimal places), not rounded to whole
// shillings. Every computed amount goes through money() so floating-point drift
// (e.g. 0.1 + 0.2) never reaches a payslip or a total.

/** Round to the nearest cent (half away from zero). */
export function money(x: number): number {
  if (!Number.isFinite(x) || x === 0) return 0;
  // The tiny nudge corrects binary representation (1.005 is stored as 1.00499…)
  const cents = Math.round(Math.abs(x) * 100 + 1e-6);
  return (Math.sign(x) * cents) / 100;
}

/** Add amounts and round once, to the cent. */
export function sumMoney(...xs: number[]): number {
  return money(xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0));
}
