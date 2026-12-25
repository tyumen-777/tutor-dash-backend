import type { Prisma } from '../../generated/prisma/client.js';
import {
  LessonStatus,
  NotificationStatus,
  NotificationType,
  StudentStatus,
} from '../../generated/prisma/enums.js';
import { addDays, schoolToday } from '../dashboard/school-date.js';
import {
  SCHEDULE_HORIZON_DAYS,
  scheduleSlots,
} from '../schedule/schedule-slots.js';
import { toSlotRule } from '../schedule/student-schedule.js';
import { vacationPeriod } from '../shared/vacation.js';
import { formatLessonDate } from './lesson-completed.js';
import { formatLessonDateTime } from './lesson-reminder-text.js';

type Db = Prisma.TransactionClient;

export type VacationDays = { from: string; to: string };

export type VacationNotice = {
  studentId: string;
  studentName: string;
  text: string;
  /** Чаты, где включены напоминания о занятиях. */
  chatIds: bigint[];
  /** Из них те, где последнее сообщение о каникулах — другое. */
  newChatIds: bigint[];
};

// Насколько дальше конца каникул искать занятие, которого ещё нет в календаре
const SEARCH_DAYS = 60;

const toDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Дни без занятий вокруг указанного дня: каникулы школы и ученика, которые
 * пересекаются или идут подряд, для ученика — одни каникулы. null — в этот
 * день каникул нет.
 */
export function mergeVacationDays(
  vacations: VacationDays[],
  day: string,
): VacationDays | null {
  const first = vacations.find(({ from, to }) => from <= day && day <= to);

  if (!first) {
    return null;
  }

  let { from, to } = first;

  for (let changed = true; changed;) {
    changed = false;

    for (const next of vacations) {
      const touches =
        next.from <= addDays(to, 1) && next.to >= addDays(from, -1);

      if (touches && (next.from < from || next.to > to)) {
        from = next.from < from ? next.from : from;
        to = next.to > to ? next.to : to;
        changed = true;
      }
    }
  }

  return { from, to };
}

export function buildVacationText(params: {
  schoolName: string;
  firstName: string;
  days: VacationDays;
  timezone: string;
  // null — после каникул пока ничего не назначено
  nextLesson: { startsAt: Date; teacherName: string } | null;
}): string {
  const { days, nextLesson } = params;
  const format = (day: string) => formatLessonDate(new Date(day), 'UTC');

  return [
    `🌴 Каникулы — «${params.schoolName}»`,
    '',
    `Ученик: ${params.firstName}`,
    days.from === days.to
      ? `Когда: ${format(days.from)}`
      : `Когда: с ${format(days.from)} по ${format(days.to)}`,
    ...(nextLesson
      ? [
          `Первое занятие после каникул: ${formatLessonDateTime(nextLesson.startsAt, params.timezone)}`,
          `Преподаватель: ${nextLesson.teacherName}`,
        ]
      : [
          'Первое занятие после каникул пока не назначено, время уточните в школе.',
        ]),
  ].join('\n');
}

/**
 * Сообщения о каникулах, в которые попадает день: у каждого ученика свои
 * дни и своё первое занятие. Ученики на паузе и в архиве их не получают.
 */
export async function buildVacationNotices(
  db: Db,
  {
    organizationId,
    studentId,
    day,
    now = new Date(),
  }: {
    organizationId: string;
    /** null — все ученики школы. */
    studentId: string | null;
    day: string;
    now?: Date;
  },
): Promise<VacationNotice[]> {
  // Запросы по очереди: внутри транзакции одно соединение
  const organization = await db.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: { name: true, timezone: true },
  });
  const students = await db.student.findMany({
    where: {
      organizationId,
      id: studentId ?? undefined,
      status: { in: [StudentStatus.ACTIVE, StudentStatus.LEAD] },
    },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      firstName: true,
      lastName: true,
      timezone: true,
      telegramLinks: {
        where: { notifyReminders: true },
        select: { chatId: true },
      },
    },
  });
  const vacations = await db.vacation.findMany({
    where: {
      organizationId,
      OR: studentId ? [{ studentId: null }, { studentId }] : undefined,
    },
    select: { studentId: true, dateFrom: true, dateTo: true },
  });
  const ownDays = new Map(
    students.map(({ id }) => [
      id,
      mergeVacationDays(
        vacations
          .filter((item) => !item.studentId || item.studentId === id)
          .map(({ dateFrom, dateTo }) => ({
            from: toDay(dateFrom),
            to: toDay(dateTo),
          })),
        day,
      ),
    ]),
  );
  const ids = students.map(({ id }) => id);
  const ends = [...ownDays.values()].flatMap((days) => days?.to ?? []);

  if (ends.length === 0) {
    return [];
  }

  const earliestEnd = ends.reduce((a, b) => (a < b ? a : b));
  const lessons = await db.lesson.findMany({
    where: {
      organizationId,
      status: LessonStatus.SCHEDULED,
      startsAt: {
        gte: vacationPeriod(day, earliestEnd, organization.timezone).until,
      },
      participants: { some: { studentId: { in: ids } } },
    },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    select: {
      startsAt: true,
      teacher: { select: { fullName: true } },
      participants: { select: { studentId: true } },
    },
  });
  const rules = await db.scheduleRule.findMany({
    where: { studentId: { in: ids }, teacher: { isActive: true } },
    include: { teacher: { select: { fullName: true } } },
  });
  const sent = await db.notification.findMany({
    where: {
      studentId: { in: ids },
      type: NotificationType.VACATION,
      status: { in: [NotificationStatus.PENDING, NotificationStatus.SENT] },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    distinct: ['studentId', 'chatId'],
    select: { studentId: true, chatId: true, text: true },
  });
  const lastText = new Map(
    sent.map((item) => [`${item.studentId}:${item.chatId}`, item.text]),
  );
  const horizon = addDays(
    schoolToday(organization.timezone, now),
    SCHEDULE_HORIZON_DAYS,
  );

  return students.flatMap((student) => {
    const days = ownDays.get(student.id);

    if (!days) {
      return [];
    }

    const { until } = vacationPeriod(days.from, days.to, organization.timezone);
    const searchDays =
      SEARCH_DAYS +
      Math.max(
        0,
        Math.ceil((until.getTime() - now.getTime()) / (24 * 60 * 60_000)),
      );
    const candidates = [
      ...lessons
        .filter(({ participants }) =>
          participants.some((item) => item.studentId === student.id),
        )
        .map(({ startsAt, teacher }) => ({
          startsAt,
          teacherName: teacher.fullName,
        })),
      // Дальше горизонта занятий ещё нет — берём дату из расписания. Ближе
      // него пустая дата значит, что занятие отменили или перенесли
      ...rules
        .filter((rule) => rule.studentId === student.id)
        .flatMap((rule) =>
          scheduleSlots(toSlotRule(rule), now, searchDays)
            .filter(({ date }) => date > horizon)
            .map(({ startsAt }) => ({
              startsAt,
              teacherName: rule.teacher.fullName,
            })),
        ),
    ]
      .filter(({ startsAt }) => startsAt >= until)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    const text = buildVacationText({
      schoolName: organization.name,
      firstName: student.firstName,
      days,
      timezone: student.timezone ?? organization.timezone,
      nextLesson: candidates[0] ?? null,
    });
    const chatIds = student.telegramLinks.map(({ chatId }) => chatId);

    return {
      studentId: student.id,
      studentName: [student.firstName, student.lastName]
        .filter(Boolean)
        .join(' '),
      text,
      chatIds,
      newChatIds: chatIds.filter(
        (chatId) => lastText.get(`${student.id}:${chatId}`) !== text,
      ),
    };
  });
}
