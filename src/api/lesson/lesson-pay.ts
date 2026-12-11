import { Prisma } from '../../generated/prisma/client.js';

// Неполный час и пропуск считаются пропорционально ставке и округляются вверх до 10
const PAY_ROUNDING_STEP = 10;

/** Доля ставки за занятие, пропущенное учеником: numerator/denominator. */
export type PayShare = { numerator: number; denominator: number };

/**
 * Сумма, начисляемая преподавателю за занятие по его ставке за час.
 * share — доля ставки за пропуск; без неё занятие оплачивается полностью.
 */
export function calculateTeacherPay(
  hourlyRate: Prisma.Decimal,
  durationMin: number,
  share?: PayShare | null,
): Prisma.Decimal {
  if (durationMin === 60 && !share) {
    return hourlyRate;
  }

  const numerator = share?.numerator ?? 1;
  const denominator = share?.denominator ?? 1;

  // Сначала всё умножаем, делим один раз: 2/3 от 1500 ₽ — ровно 1000 ₽
  return hourlyRate
    .mul(durationMin * numerator)
    .div(60 * denominator * PAY_ROUNDING_STEP)
    .ceil()
    .mul(PAY_ROUNDING_STEP);
}
