import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

/**
 * Длительности занятий (минуты), которые может включить школа.
 * Набор фиксированный, чтобы календарь и отчёты оставались предсказуемыми.
 */
export const SUPPORTED_LESSON_DURATIONS = [30, 45, 60, 90] as const;

export type SupportedLessonDuration =
  (typeof SUPPORTED_LESSON_DURATIONS)[number];

export function isSupportedLessonDuration(
  value: number,
): value is SupportedLessonDuration {
  return (SUPPORTED_LESSON_DURATIONS as readonly number[]).includes(value);
}

export const lessonDurationMinSchema = z.coerce
  .number()
  .int()
  .refine(isSupportedLessonDuration, {
    message: `Duration must be one of ${SUPPORTED_LESSON_DURATIONS.join(', ')}`,
  })
  .meta({
    description: `Lesson duration in minutes: one of ${SUPPORTED_LESSON_DURATIONS.join(', ')} enabled in the school settings.`,
    example: 60,
  });

/** Длительность занятий ученика: из карточки, а без неё — по умолчанию школы. */
export function resolveStudentLessonDuration(
  student: { lessonDuration: number | null },
  organization: { defaultLessonDuration: number },
): number {
  return student.lessonDuration ?? organization.defaultLessonDuration;
}

/**
 * Длительность должна быть включена в школе. Исключение — длительность из
 * карточки ученика: школа могла отключить её позже, но для него она действует.
 */
export function assertLessonDurationAllowed(
  durationMin: number,
  enabled: readonly number[],
  studentDuration: number | null = null,
): void {
  if (durationMin !== studentDuration && !enabled.includes(durationMin)) {
    throw new BadRequestException(
      `Lesson duration ${durationMin} min is not enabled in the school settings`,
    );
  }
}
