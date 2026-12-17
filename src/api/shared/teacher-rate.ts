import type { Prisma } from '../../generated/prisma/client.js';

// Даты ставок (YYYY-MM-DD) — по календарю школы, как и дата занятия

export type DatedRate = { effectiveFrom: Date; hourlyRate: Prisma.Decimal };

export type TeacherRateEntry = DatedRate & { id: string };

/** Значение колонки DATE в виде YYYY-MM-DD. */
export function rateDate(rate: { effectiveFrom: Date }): string {
  return rate.effectiveFrom.toISOString().slice(0, 10);
}

/**
 * Ставка, действующая на дату: последняя из начавшихся. Для дат раньше
 * первой ставки берётся первая — занятие до даты приёма на работу тоже
 * должно быть оплачено. Порядок rates не важен.
 */
export function rateOn<T extends { effectiveFrom: Date }>(
  rates: readonly T[],
  date: string,
): T | null {
  const sorted = [...rates].sort(
    (a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime(),
  );

  return (
    sorted.filter((rate) => rateDate(rate) <= date).at(-1) ?? sorted[0] ?? null
  );
}

/**
 * Блокирует строку преподавателя и возвращает его ставки по возрастанию даты.
 *
 * Проведение занятия берёт share, смена ставки — update. Поэтому занятие
 * либо успевает попасть в пересчёт, либо уже видит новую ставку. Порядок
 * блокировок везде один: школа → преподаватель → занятие → ученик.
 */
export async function lockTeacherRates(
  tx: Prisma.TransactionClient,
  teacherId: string,
  mode: 'share' | 'update',
): Promise<TeacherRateEntry[]> {
  if (mode === 'update') {
    // NO KEY: не мешает параллельно ссылаться на преподавателя по FK
    await tx.$queryRaw`SELECT 1 FROM "teachers" WHERE "id" = ${teacherId}::uuid FOR NO KEY UPDATE`;
  } else {
    await tx.$queryRaw`SELECT 1 FROM "teachers" WHERE "id" = ${teacherId}::uuid FOR SHARE`;
  }

  return tx.teacherRate.findMany({
    where: { teacherId },
    orderBy: { effectiveFrom: 'asc' },
    select: { id: true, effectiveFrom: true, hourlyRate: true },
  });
}
