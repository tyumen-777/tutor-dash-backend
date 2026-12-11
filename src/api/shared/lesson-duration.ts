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
