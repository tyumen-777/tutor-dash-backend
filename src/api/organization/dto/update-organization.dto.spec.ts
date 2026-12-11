import { describe, expect, it } from 'vitest';

import { updateOrganizationSchema } from './update-organization.dto.js';

describe('updateOrganizationSchema', () => {
  it('trims name and timezone', () => {
    expect(
      updateOrganizationSchema.parse({
        name: '  Школа английского  ',
        timezone: ' Asia/Yekaterinburg ',
      }),
    ).toEqual({ name: 'Школа английского', timezone: 'Asia/Yekaterinburg' });
  });

  it('accepts a single field', () => {
    expect(updateOrganizationSchema.parse({ timezone: 'UTC' })).toEqual({
      timezone: 'UTC',
    });
  });

  it.each([
    ['empty body', {}],
    ['blank name', { name: '   ' }],
    ['long name', { name: 'a'.repeat(101) }],
    ['unknown timezone', { timezone: 'Mars/Olympus' }],
    ['currency', { name: 'Школа', currency: 'USD' }],
    ['slug', { name: 'Школа', slug: 'new-slug' }],
  ])('rejects %s', (_, body) => {
    expect(updateOrganizationSchema.safeParse(body).success).toBe(false);
  });
});

describe('updateOrganizationSchema lowBalanceNotifyAt', () => {
  it('accepts a threshold or null', () => {
    expect(
      updateOrganizationSchema.safeParse({ lowBalanceNotifyAt: 2 }).success,
    ).toBe(true);
    expect(
      updateOrganizationSchema.safeParse({ lowBalanceNotifyAt: null }).success,
    ).toBe(true);
  });

  it('rejects out-of-range values', () => {
    expect(
      updateOrganizationSchema.safeParse({ lowBalanceNotifyAt: -1 }).success,
    ).toBe(false);
    expect(
      updateOrganizationSchema.safeParse({ lowBalanceNotifyAt: 21 }).success,
    ).toBe(false);
    expect(
      updateOrganizationSchema.safeParse({ lowBalanceNotifyAt: 1.5 }).success,
    ).toBe(false);
  });
});

describe('updateOrganizationSchema lessonDurations', () => {
  it('accepts supported durations and sorts them', () => {
    expect(
      updateOrganizationSchema.parse({ lessonDurations: [60, 30, 45] }),
    ).toEqual({ lessonDurations: [30, 45, 60] });
  });

  it.each([
    ['an empty list', { lessonDurations: [] }],
    ['an unsupported duration', { lessonDurations: [45, 50] }],
    ['duplicates', { lessonDurations: [60, 60] }],
    ['an unsupported default', { defaultLessonDuration: 120 }],
  ])('rejects %s', (_, body) => {
    expect(updateOrganizationSchema.safeParse(body).success).toBe(false);
  });
});

describe('updateOrganizationSchema missedLessonPayShare', () => {
  it.each([
    [
      { numerator: 4, denominator: 6 },
      { numerator: 2, denominator: 3 },
    ],
    [
      { numerator: 0, denominator: 5 },
      { numerator: 0, denominator: 1 },
    ],
    [
      { numerator: 3, denominator: 3 },
      { numerator: 1, denominator: 1 },
    ],
    [
      { numerator: 67, denominator: 100 },
      { numerator: 67, denominator: 100 },
    ],
  ])('reduces %o to %o', (input, expected) => {
    expect(
      updateOrganizationSchema.parse({ missedLessonPayShare: input }),
    ).toEqual({ missedLessonPayShare: expected });
  });

  it.each([
    ['more than the full rate', { numerator: 4, denominator: 3 }],
    ['a zero denominator', { numerator: 0, denominator: 0 }],
    ['a negative numerator', { numerator: -1, denominator: 3 }],
    ['a fractional numerator', { numerator: 1.5, denominator: 3 }],
    ['a denominator above 100', { numerator: 1, denominator: 101 }],
  ])('rejects %s', (_, share) => {
    expect(
      updateOrganizationSchema.safeParse({ missedLessonPayShare: share })
        .success,
    ).toBe(false);
  });
});
