import { describe, expect, it } from 'vitest';

import { schoolToday } from '../dashboard/school-date.js';
import { rateOn } from './teacher-rate.js';

const rate = (id: string, date: string) => ({
  id,
  effectiveFrom: new Date(`${date}T00:00:00.000Z`),
});
// Порядок намеренно нарушен
const rates = [rate('new', '2027-01-01'), rate('first', '2026-09-01')];

describe('rateOn', () => {
  it.each([
    ['the day before a new rate', '2026-12-31', 'first'],
    ['the first day of a new rate', '2027-01-01', 'new'],
    ['a later day', '2027-03-10', 'new'],
    ['a day before the very first rate', '2026-08-01', 'first'],
  ])('on %s', (_, date, id) => {
    expect(rateOn(rates, date)?.id).toBe(id);
  });

  it('returns null without rates', () => {
    expect(rateOn([], '2027-01-01')).toBeNull();
  });

  it('switches at midnight of the school, not UTC', () => {
    const on = (moment: string) =>
      rateOn(rates, schoolToday('Europe/Moscow', new Date(moment)))?.id;

    expect(on('2026-12-31T20:59:00.000Z')).toBe('first');
    expect(on('2026-12-31T21:00:00.000Z')).toBe('new');
  });
});
