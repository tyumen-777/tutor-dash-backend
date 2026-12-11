import { describe, expect, it } from 'vitest';

import { Prisma } from '../../generated/prisma/client.js';
import { calculateTeacherPay } from './lesson-pay.js';

describe('calculateTeacherPay', () => {
  it.each([
    ['1000', '1000.00'],
    ['1055.50', '1055.50'],
  ])('pays the full hourly rate %s for 60 minutes', (rate, expected) => {
    expect(calculateTeacherPay(new Prisma.Decimal(rate), 60).toFixed(2)).toBe(
      expected,
    );
  });

  it.each([
    ['1000', '750.00'],
    ['1050', '790.00'],
    ['1111', '835.00'],
    ['1200', '900.00'],
    ['0', '0.00'],
  ])('rounds 45 minutes of %s up to 5', (rate, expected) => {
    expect(calculateTeacherPay(new Prisma.Decimal(rate), 45).toFixed(2)).toBe(
      expected,
    );
  });

  it.each([
    [30, '1000', '500.00'],
    [30, '1050', '525.00'],
    [90, '1000', '1500.00'],
    [90, '1111', '1670.00'],
    [90, '550', '825.00'],
  ])('pays %i minutes of %s proportionally', (minutes, rate, expected) => {
    expect(
      calculateTeacherPay(new Prisma.Decimal(rate), minutes).toFixed(2),
    ).toBe(expected);
  });
});

describe('calculateTeacherPay for a missed lesson', () => {
  const pay = (rate: string, minutes: number, n: number, d: number) =>
    calculateTeacherPay(new Prisma.Decimal(rate), minutes, {
      numerator: n,
      denominator: d,
    }).toFixed(2);

  it.each([
    ['1500', 60, 2, 3, '1000.00'],
    ['250', 60, 2, 3, '170.00'],
    ['1000', 60, 2, 3, '670.00'],
    ['1000', 45, 2, 3, '500.00'],
    ['1050', 45, 2, 3, '525.00'],
    ['1000', 90, 1, 2, '750.00'],
    ['1111', 60, 1, 1, '1115.00'],
    ['1000', 60, 0, 1, '0.00'],
    ['1000', 60, 67, 100, '670.00'],
    ['1500', 60, 67, 100, '1005.00'],
  ])(
    'pays %s × %i min × %i/%i rounded up to 5',
    (rate, minutes, n, d, expected) => {
      expect(pay(rate, minutes, n, d)).toBe(expected);
    },
  );
});
