// Payroll amounts are kept to the cent, not rounded to whole shillings.
import { describe, expect, test } from 'vitest';
import { money, sumMoney } from '../services/money';

describe('money (round to the cent)', () => {
  test.each([
    [2_083.25, 2_083.25],
    [916.6575, 916.66],     // SHIF 2.75% of 33,333
    [499.995, 500],         // Housing Levy 1.5% of 33,333 — half a cent rounds up
    [1.005, 1.01],          // stored in binary as 1.00499…; still rounds up
    [95_238.0952, 95_238.1],
    [-2.675, -2.68],        // half away from zero
    [0, 0],
  ])('%s → %s', (x, expected) => {
    expect(money(x)).toBe(expected);
  });

  test('no floating-point drift in totals', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(sumMoney(0.1, 0.2)).toBe(0.3);
    expect(sumMoney(19_308.35, 6_000, 2_750, 1_500)).toBe(29_558.35);
  });

  test('not-a-number counts as 0', () => {
    expect(money(NaN)).toBe(0);
    expect(sumMoney(10, NaN, 5.5)).toBe(15.5);
  });
});
