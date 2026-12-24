import type { Prisma } from '../../generated/prisma/client.js';
import { addDays, startOfSchoolDay } from '../dashboard/school-date.js';

/** Отрезок времени каникул: начало первого дня и конец последнего. */
export type VacationPeriod = { from: Date; until: Date };

/** Дни каникул (включительно) по часам школы — в моменты времени. */
export function vacationPeriod(
  dateFrom: string,
  dateTo: string,
  timezone: string,
): VacationPeriod {
  return {
    from: startOfSchoolDay(dateFrom, timezone),
    until: startOfSchoolDay(addDays(dateTo, 1), timezone),
  };
}

/** Занятие относится к дню, в который начинается. */
export function isOnVacation(
  periods: VacationPeriod[],
  startsAt: Date,
): boolean {
  return periods.some(
    ({ from, until }) => startsAt >= from && startsAt < until,
  );
}

/** Текущие и будущие каникулы ученика вместе с общими каникулами школы. */
export async function loadVacationPeriods(
  db: Prisma.TransactionClient,
  {
    organizationId,
    studentId,
    timezone,
    now,
  }: { organizationId: string; studentId: string; timezone: string; now: Date },
): Promise<VacationPeriod[]> {
  const vacations = await db.vacation.findMany({
    where: {
      organizationId,
      OR: [{ studentId: null }, { studentId }],
      // Запас в сутки: в поясе школы день может ещё не закончиться
      dateTo: { gte: new Date(now.getTime() - 2 * 24 * 60 * 60_000) },
    },
    select: { dateFrom: true, dateTo: true },
  });

  return vacations.map(({ dateFrom, dateTo }) =>
    vacationPeriod(
      dateFrom.toISOString().slice(0, 10),
      dateTo.toISOString().slice(0, 10),
      timezone,
    ),
  );
}
