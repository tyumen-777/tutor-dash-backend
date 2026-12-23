import { z } from 'zod';

const HOUR = 60;

/**
 * За сколько минут до занятия школа может напоминать ученику. Набор
 * фиксированный: его показывают выпадающие списки в настройках школы.
 */
export const SUPPORTED_LESSON_REMINDERS = [
  30,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  24 * HOUR,
  48 * HOUR,
] as const;

export const MAX_LESSON_REMINDERS = 2;

export const lessonReminderMinutesSchema = z
  .array(
    z
      .number()
      .int()
      .refine(
        (value) =>
          (SUPPORTED_LESSON_REMINDERS as readonly number[]).includes(value),
        {
          message: `Reminder must be one of ${SUPPORTED_LESSON_REMINDERS.join(', ')}`,
        },
      ),
  )
  .max(MAX_LESSON_REMINDERS)
  .refine((values) => new Set(values).size === values.length, {
    message: 'Reminders must be unique',
  })
  // Храним в порядке отправки: сначала самое раннее напоминание
  .transform((values) => [...values].sort((a, b) => b - a))
  .meta({
    description: `Minutes before a planned lesson to remind about it, in the Telegram chats with reminders turned on: up to ${MAX_LESSON_REMINDERS} of ${SUPPORTED_LESSON_REMINDERS.join(', ')}. An empty list turns reminders off.`,
    example: [1440, 120],
  });

/**
 * Какое напоминание пора отправить, если до занятия осталось minutesLeft;
 * null — никакое. Из выбранных школой подходит ближайшее, поэтому о занятии,
 * добавленном в последний момент, не придут сразу два сообщения.
 *
 * Опоздать можно не больше чем на 7/8 срока (за сутки — до трёх часов до
 * занятия): запас нужен после перезапуска сервера.
 */
export function dueLessonReminder(
  reminders: readonly number[],
  minutesLeft: number,
): number | null {
  const due = reminders.filter((minutes) => minutes >= minutesLeft);

  if (due.length === 0) {
    return null;
  }

  const minutes = Math.min(...due);

  return minutesLeft > minutes / 8 ? minutes : null;
}
