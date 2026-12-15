import { describe, expect, it } from 'vitest';

import {
  isoWeekday,
  scheduleSlots,
  type SlotRule,
  zonedTime,
} from './schedule-slots.js';

const rule: SlotRule = {
  weekday: 2,
  startTime: '16:00',
  timezone: 'Europe/Moscow',
  validFrom: '2026-12-01',
  validTo: null,
};
// Вторник, 15:00 по Москве
const now = new Date('2026-12-15T12:00:00.000Z');
const dates = (patch: Partial<SlotRule>) =>
  scheduleSlots({ ...rule, ...patch }, now).map((slot) => slot.date);

describe('scheduleSlots', () => {
  it('берёт сегодняшнее занятие, если оно ещё не началось', () => {
    expect(dates({})).toEqual([
      '2026-12-15',
      '2026-12-22',
      '2026-12-29',
      '2027-01-05',
      '2027-01-12',
    ]);
    expect(dates({ startTime: '15:00' })[0]).toBe('2026-12-22');
  });

  it('соблюдает даты действия включительно', () => {
    expect(dates({ validFrom: '2026-12-23', validTo: '2027-01-05' })).toEqual([
      '2026-12-29',
      '2027-01-05',
    ]);
    expect(dates({ validTo: '2026-12-14' })).toEqual([]);
    expect(dates({ validFrom: '2027-03-01' })).toEqual([]);
  });

  it('считает воскресенье седьмым днём', () => {
    expect(isoWeekday('2026-12-20')).toBe(7);
    expect(dates({ weekday: 7 })[0]).toBe('2026-12-20');
  });
});

describe('zonedTime', () => {
  it('сохраняет время на часах при переводе часов', () => {
    // В Берлине 28 марта 2027 часы переводят на летнее время
    const at = (date: string, time = '16:00') =>
      zonedTime(date, time, 'Europe/Berlin').toISOString();

    expect(at('2027-03-27')).toBe('2027-03-27T15:00:00.000Z');
    expect(at('2027-03-28')).toBe('2027-03-28T14:00:00.000Z');
    expect(at('2027-03-28', '01:30')).toBe('2027-03-28T00:30:00.000Z');
    expect(at('2027-03-28', '03:30')).toBe('2027-03-28T01:30:00.000Z');
  });
});
