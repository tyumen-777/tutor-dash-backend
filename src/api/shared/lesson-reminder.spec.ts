import { describe, expect, it } from 'vitest';

import {
  dueLessonReminder,
  lessonReminderMinutesSchema,
} from './lesson-reminder.js';

describe('dueLessonReminder', () => {
  it('выбирает ближайший наступивший срок', () => {
    const reminders = [1440, 120];

    expect(dueLessonReminder(reminders, 1441)).toBeNull();
    expect(dueLessonReminder(reminders, 1440)).toBe(1440);
    expect(dueLessonReminder(reminders, 181)).toBe(1440);
    // Для «за сутки» уже поздно, для «за 2 часа» ещё рано
    expect(dueLessonReminder(reminders, 180)).toBeNull();
    expect(dueLessonReminder(reminders, 120)).toBe(120);
    expect(dueLessonReminder(reminders, 15)).toBeNull();
  });

  it('близкие сроки не дают двух напоминаний сразу', () => {
    expect(dueLessonReminder([180, 120], 100)).toBe(120);
  });

  it('пустой список — напоминания выключены', () => {
    expect(dueLessonReminder([], 60)).toBeNull();
  });
});

describe('lessonReminderMinutesSchema', () => {
  it('сортирует от раннего к позднему', () => {
    expect(lessonReminderMinutesSchema.parse([60, 2880])).toEqual([2880, 60]);
    expect(lessonReminderMinutesSchema.parse([])).toEqual([]);
  });

  it.each([[[45]], [[60, 60]], [[1440, 120, 60]]])('отклоняет %j', (value) => {
    expect(lessonReminderMinutesSchema.safeParse(value).success).toBe(false);
  });
});
