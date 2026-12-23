import { formatLessonDate } from './lesson-completed.js';

/**
 * «24 декабря, 15:00» в часовом поясе ученика (или школы).
 */
export function formatLessonDateTime(date: Date, timezone: string): string {
  const time = new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);

  return `${formatLessonDate(date, timezone)}, ${time}`;
}

export function buildLessonReminderText(params: {
  schoolName: string;
  firstName: string;
  startsAt: Date;
  timezone: string;
  teacherName: string;
}): string {
  return [
    `🔔 Напоминание о занятии — «${params.schoolName}»`,
    '',
    `Ученик: ${params.firstName}`,
    `Когда: ${formatLessonDateTime(params.startsAt, params.timezone)}`,
    `Преподаватель: ${params.teacherName}`,
  ].join('\n');
}

export function buildLessonChangedText(params: {
  schoolName: string;
  firstName: string;
  // Время, о котором напоминали
  startsAt: Date;
  timezone: string;
  // null — занятие отменено без переноса
  movedTo: { startsAt: Date; teacherName: string } | null;
}): string {
  const { movedTo, timezone } = params;
  const was = formatLessonDateTime(params.startsAt, timezone);

  return [
    movedTo
      ? `🔁 Занятие перенесено — «${params.schoolName}»`
      : `❌ Занятие отменено — «${params.schoolName}»`,
    '',
    `Ученик: ${params.firstName}`,
    ...(movedTo
      ? [
          `Было: ${was}`,
          `Стало: ${formatLessonDateTime(movedTo.startsAt, timezone)}`,
          `Преподаватель: ${movedTo.teacherName}`,
        ]
      : [`Когда: ${was}`]),
  ].join('\n');
}
