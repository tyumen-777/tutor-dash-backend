import { describe, expect, it } from 'vitest';

import { buildVacationText, mergeVacationDays } from './vacation-notice.js';

describe('mergeVacationDays', () => {
  const school = { from: '2026-12-31', to: '2027-01-10' };

  it('соединяет каникулы, которые идут подряд или пересекаются', () => {
    const own = { from: '2027-01-11', to: '2027-01-17' };
    const merged = { from: '2026-12-31', to: '2027-01-17' };

    expect(mergeVacationDays([school, own], '2027-01-05')).toEqual(merged);
    expect(mergeVacationDays([own, school], '2027-01-12')).toEqual(merged);
    expect(
      mergeVacationDays(
        [school, { from: '2026-12-25', to: '2027-01-02' }],
        '2027-01-05',
      ),
    ).toEqual({ from: '2026-12-25', to: '2027-01-10' });
  });

  it('не соединяет через учебный день и не находит обычный день', () => {
    const later = { from: '2027-01-12', to: '2027-01-17' };

    expect(mergeVacationDays([school, later], '2027-01-05')).toEqual(school);
    expect(mergeVacationDays([school, later], '2027-01-11')).toBeNull();
  });
});

describe('buildVacationText', () => {
  const base = {
    schoolName: 'englishbooster',
    firstName: 'Анна',
    days: { from: '2026-12-31', to: '2027-01-10' },
    timezone: 'Europe/Moscow',
  };

  it('с первым занятием и без него', () => {
    expect(
      buildVacationText({
        ...base,
        nextLesson: {
          startsAt: new Date('2027-01-11T07:00:00.000Z'),
          teacherName: 'Мария',
        },
      }),
    ).toBe(
      [
        '🌴 Каникулы — «englishbooster»',
        '',
        'Ученик: Анна',
        'Когда: с 31 декабря по 10 января',
        'Первое занятие после каникул: 11 января, 10:00',
        'Преподаватель: Мария',
      ].join('\n'),
    );
    expect(buildVacationText({ ...base, nextLesson: null })).toContain(
      'пока не назначено',
    );
    expect(
      buildVacationText({
        ...base,
        days: { from: '2027-02-23', to: '2027-02-23' },
        nextLesson: null,
      }),
    ).toContain('Когда: 23 февраля\n');
  });
});
