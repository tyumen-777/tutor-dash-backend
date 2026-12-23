import { describe, expect, it } from 'vitest';

import {
  buildLessonChangedText,
  buildLessonReminderText,
} from './lesson-reminder-text.js';
import { buildSubscriptionText } from './telegram-updates.service.js';

const base = {
  schoolName: 'englishbooster',
  firstName: 'Вероника',
  // 21:30 UTC 23-го = 00:30 24-го в Москве
  startsAt: new Date('2026-12-23T21:30:00.000Z'),
  timezone: 'Europe/Moscow',
};

describe('buildLessonReminderText', () => {
  it('пишет дату и время в поясе ученика', () => {
    const text = buildLessonReminderText({
      ...base,
      teacherName: 'Анна Смирнова',
    });

    expect(text).toContain('🔔 Напоминание о занятии — «englishbooster»');
    expect(text).toContain('Ученик: Вероника');
    expect(text).toContain('Когда: 24 декабря, 00:30');
    expect(text).toContain('Преподаватель: Анна Смирнова');
    expect(
      buildLessonReminderText({
        ...base,
        teacherName: 'Анна Смирнова',
        timezone: 'Europe/London',
      }),
    ).toContain('Когда: 23 декабря, 21:30');
  });
});

describe('buildLessonChangedText', () => {
  it('отмена — только прежнее время', () => {
    const text = buildLessonChangedText({ ...base, movedTo: null });

    expect(text).toContain('❌ Занятие отменено');
    expect(text).toContain('Когда: 24 декабря, 00:30');
    expect(text).not.toContain('Стало');
  });

  it('перенос — прежнее и новое время', () => {
    const text = buildLessonChangedText({
      ...base,
      movedTo: {
        startsAt: new Date('2026-12-25T12:00:00.000Z'),
        teacherName: 'Олег Иванов',
      },
    });

    expect(text).toContain('🔁 Занятие перенесено');
    expect(text).toContain('Было: 24 декабря, 00:30');
    expect(text).toContain('Стало: 25 декабря, 15:00');
    expect(text).toContain('Преподаватель: Олег Иванов');
  });
});

describe('buildSubscriptionText', () => {
  it('обещает только включённое', () => {
    expect(
      buildSubscriptionText({ notifyAttendance: false, notifyReminders: true }),
    ).toBe('Я буду напоминать о предстоящих занятиях.');
    expect(
      buildSubscriptionText({ notifyAttendance: true, notifyReminders: false }),
    ).toBe('Я буду сообщать о проведённых занятиях и остатке в абонементе.');
    expect(
      buildSubscriptionText({ notifyAttendance: true, notifyReminders: true }),
    ).toContain('занятиях, а также сообщать');
  });
});
