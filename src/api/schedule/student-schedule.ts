import { Prisma } from '../../generated/prisma/client.js';
import { LessonStatus, StudentStatus } from '../../generated/prisma/enums.js';
import { schoolToday } from '../dashboard/school-date.js';
import { isOnVacation, loadVacationPeriods } from '../shared/vacation.js';
import { scheduleSlots, type SlotRule } from './schedule-slots.js';

type Db = Prisma.TransactionClient;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Статусы, при которых занятие не занимает время преподавателя. */
export const FREE_LESSON_STATUSES: LessonStatus[] = [
  LessonStatus.CANCELED,
  LessonStatus.RESCHEDULED,
  LessonStatus.DELETED,
];

export function dateOnly(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function toSlotRule(rule: {
  weekday: number;
  startTime: Date;
  timezone: string;
  validFrom: Date;
  validTo: Date | null;
}): SlotRule {
  return {
    weekday: rule.weekday,
    // Колонка TIME приходит датой 1970-01-01 в UTC
    startTime: rule.startTime.toISOString().slice(11, 16),
    timezone: rule.timezone,
    validFrom: rule.validFrom.toISOString().slice(0, 10),
    validTo: rule.validTo?.toISOString().slice(0, 10) ?? null,
  };
}

/**
 * Очередь изменений расписания одного ученика: правки правил, пауза, архив
 * и ночное пополнение идут по одному. NO KEY UPDATE, а не FOR UPDATE:
 * обычной записи занятий этого ученика блокировка не мешает.
 *
 * Школа блокируется первой: каникулы, которые меняют в это же время, либо
 * уже видны, либо дождутся конца транзакции и уберут созданные занятия.
 */
export async function lockStudentSchedule(
  tx: Db,
  studentId: string,
): Promise<void> {
  await lockSchoolVacations(tx, studentId);
  await tx.$queryRaw`SELECT 1 FROM "students" WHERE "id" = ${studentId}::uuid FOR NO KEY UPDATE`;
}

/** Не даёт изменить каникулы школы и её учеников до конца транзакции. */
async function lockSchoolVacations(tx: Db, studentId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT 1 FROM "organization"
    WHERE "id" = (
      SELECT "organizationId" FROM "students" WHERE "id" = ${studentId}::uuid
    )
    FOR SHARE`;
}

/** Не даёт отправить преподавателей в архив до конца транзакции. */
export async function lockTeachers(
  tx: Db,
  teacherIds: string[],
): Promise<void> {
  if (teacherIds.length > 0) {
    await tx.$queryRaw`
      SELECT 1 FROM "teachers"
      WHERE "id" = ANY(${teacherIds}::uuid[])
      ORDER BY "id"
      FOR SHARE`;
  }
}

/**
 * Создаёт недостающие занятия ученика на горизонт вперёд. Повторный запуск
 * ничего не меняет: на каждую дату у правила не больше одного занятия,
 * и отменённое или перенесённое вручную заново не появляется. Время, когда
 * преподаватель занят, пропускается — следующий запуск попробует снова.
 * В каникулы школы и ученика занятия не ставятся.
 *
 * Вызывается в транзакции после lockStudentSchedule.
 */
export async function fillStudentSchedule(
  tx: Db,
  studentId: string,
  now = new Date(),
): Promise<number> {
  const student = await tx.student.findUnique({
    where: { id: studentId },
    select: {
      status: true,
      organizationId: true,
      organization: { select: { timezone: true } },
    },
  });

  if (
    !student ||
    student.status === StudentStatus.PAUSED ||
    student.status === StudentStatus.ARCHIVED
  ) {
    return 0;
  }

  // Возвращение с паузы вызывает нас без lockStudentSchedule
  await lockSchoolVacations(tx, studentId);
  const vacations = await loadVacationPeriods(tx, {
    organizationId: student.organizationId,
    studentId,
    timezone: student.organization.timezone,
    now,
  });

  const candidates = await tx.scheduleRule.findMany({
    where: { studentId },
    select: { teacherId: true },
    distinct: ['teacherId'],
  });
  await lockTeachers(
    tx,
    candidates.map((rule) => rule.teacherId),
  );

  const rules = await tx.scheduleRule.findMany({
    where: { studentId, teacher: { isActive: true } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  let createdCount = 0;

  for (const rule of rules) {
    const slots = scheduleSlots(toSlotRule(rule), now).filter(
      ({ startsAt }) => !isOnVacation(vacations, startsAt),
    );

    if (slots.length === 0) {
      continue;
    }

    const existing = await tx.lesson.findMany({
      // С запасом в сутки: сегодняшнее занятие могло уже пройти
      where: {
        scheduleRuleId: rule.id,
        startsAt: { gt: new Date(now.getTime() - DAY_MS) },
      },
      select: { startsAt: true },
    });
    const taken = new Set(
      existing.map((lesson) => schoolToday(rule.timezone, lesson.startsAt)),
    );

    const rows: Prisma.LessonCreateManyInput[] = [];

    for (const slot of slots.filter(({ date }) => !taken.has(date))) {
      const time = {
        teacherId: rule.teacherId,
        startsAt: slot.startsAt,
        endsAt: new Date(
          slot.startsAt.getTime() + rule.durationMin * MINUTE_MS,
        ),
      };

      // То же занятие уже запланировали вручную — оно становится частью серии
      const { count } = await tx.lesson.updateMany({
        where: {
          ...time,
          status: LessonStatus.SCHEDULED,
          scheduleRuleId: null,
          participants: { some: { studentId } },
        },
        data: { scheduleRuleId: rule.id },
      });

      if (count === 0) {
        rows.push({
          ...time,
          organizationId: rule.organizationId,
          scheduleRuleId: rule.id,
          status: LessonStatus.SCHEDULED,
        });
      }
    }

    if (rows.length === 0) {
      continue;
    }

    // ON CONFLICT DO NOTHING пропускает и пересечения по времени
    // (lessons_teacher_no_overlap), не обрывая транзакцию
    const created = await tx.lesson.createManyAndReturn({
      data: rows,
      skipDuplicates: true,
      select: { id: true },
    });

    await tx.lessonParticipant.createMany({
      data: created.map(({ id }) => ({
        lessonId: id,
        studentId,
        organizationId: rule.organizationId,
      })),
    });
    createdCount += created.length;
  }

  return createdCount;
}

/**
 * Убирает будущие занятия, которые создало расписание. Они удаляются, а не
 * отменяются: это ещё не история, и при возвращении расписания их даты
 * должны быть свободны.
 */
export async function removeFutureRuleLessons(
  tx: Db,
  where: Prisma.LessonWhereInput,
  from: Date,
): Promise<number> {
  const { count } = await tx.lesson.deleteMany({
    where: {
      AND: [
        where,
        {
          scheduleRuleId: { not: null },
          status: LessonStatus.SCHEDULED,
          startsAt: { gt: from },
        },
      ],
    },
  });

  return count;
}

/** Пауза ученика: расписание сохраняется, будущих занятий не остаётся. */
export async function pauseStudentSchedule(
  tx: Db,
  studentId: string,
  now = new Date(),
): Promise<void> {
  const ofStudent = { participants: { some: { studentId } } };

  await removeFutureRuleLessons(tx, ofStudent, now);
  // Разовые и перенесённые вручную сами не вернутся — оставляем след
  await tx.lesson.updateMany({
    where: {
      ...ofStudent,
      status: LessonStatus.SCHEDULED,
      startsAt: { gt: now },
    },
    data: {
      status: LessonStatus.CANCELED,
      cancelReason: 'Ученик на паузе',
    },
  });
}
