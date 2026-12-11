import { buildLowBalanceLines, pluralizeLessons } from './low-balance.js';

/**
 * «27 ноября» в часовом поясе ученика (или школы).
 */
export function formatLessonDate(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: timezone,
    day: 'numeric',
    month: 'long',
  }).format(date);
}

export function buildLessonCompletedText(params: {
  schoolName: string;
  firstName: string;
  startsAt: Date;
  timezone: string;
  teacherName: string;
  lessonsLeft: number;
  lowBalance: boolean;
  // Ученик пропустил занятие без предупреждения: оно всё равно списано
  missed?: boolean;
}): string {
  return [
    params.missed
      ? `⚠️ Занятие пропущено — «${params.schoolName}»`
      : `✅ Занятие проведено — «${params.schoolName}»`,
    '',
    `Ученик: ${params.firstName}`,
    `Дата: ${formatLessonDate(params.startsAt, params.timezone)}`,
    `Преподаватель: ${params.teacherName}`,
    ...(params.missed
      ? ['', 'Занятие пропущено без предупреждения и списано с абонемента.']
      : []),
    '',
    ...(params.lowBalance
      ? buildLowBalanceLines(params.lessonsLeft)
      : [
          params.lessonsLeft < 0
            ? `В долг: ${pluralizeLessons(-params.lessonsLeft)}.`
            : `Остаток: ${pluralizeLessons(params.lessonsLeft)}.`,
        ]),
  ].join('\n');
}
