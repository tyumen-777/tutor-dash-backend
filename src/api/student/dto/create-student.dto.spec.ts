import { describe, expect, it } from 'vitest';

import { createStudentSchema } from './create-student.dto.js';

const validStudent = {
  firstName: ' Анна ',
  lastName: ' Смирнова ',
  email: ' Student@Example.COM ',
  phone: '+7 912 345-67-89',
  telegram: '@anna_smirnova',
  teacherIds: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
  levelId: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6c',
  birthDate: '2012-05-14',
  timezone: 'Asia/Yekaterinburg',
  note: ' Готовится к ОГЭ ',
};

describe('createStudentSchema', () => {
  it('normalizes student fields and defaults status', () => {
    expect(createStudentSchema.parse(validStudent)).toEqual({
      firstName: 'Анна',
      lastName: 'Смирнова',
      email: 'student@example.com',
      phone: '+7 912 345-67-89',
      telegram: 'anna_smirnova',
      teacherIds: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
      levelId: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6c',
      birthDate: '2012-05-14',
      timezone: 'Asia/Yekaterinburg',
      status: 'ACTIVE',
      note: 'Готовится к ОГЭ',
    });
  });

  it('accepts a lesson duration; an empty one means the school default', () => {
    const parse = (lessonDuration: unknown) =>
      createStudentSchema.parse({ firstName: 'Анна', lessonDuration })
        .lessonDuration;

    expect(parse(45)).toBe(45);
    expect(parse('')).toBeUndefined();
  });

  it('accepts only first name', () => {
    expect(createStudentSchema.parse({ firstName: 'Анна' })).toEqual({
      firstName: 'Анна',
      teacherIds: [],
      status: 'ACTIVE',
    });
  });

  it('treats empty optional fields as absent', () => {
    const result = createStudentSchema.parse({
      firstName: 'Анна',
      lastName: ' ',
      email: '',
      phone: '',
      telegram: '',
      levelId: ' ',
      birthDate: '',
      timezone: '',
      note: '',
    });

    expect(result).toEqual({
      firstName: 'Анна',
      teacherIds: [],
      status: 'ACTIVE',
    });
  });

  it('accepts several teachers and drops duplicates', () => {
    const other = '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6d';

    expect(
      createStudentSchema.parse({
        firstName: 'Анна',
        teacherIds: [
          '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
          other,
          '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
        ],
      }).teacherIds,
    ).toEqual(['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b', other]);
  });

  it('accepts t.me links for telegram', () => {
    expect(
      createStudentSchema.parse({
        firstName: 'Анна',
        telegram: 'https://t.me/anna_smirnova',
      }).telegram,
    ).toBe('anna_smirnova');
  });

  it('accepts LEAD status', () => {
    expect(
      createStudentSchema.parse({ firstName: 'Анна', status: 'LEAD' }).status,
    ).toBe('LEAD');
  });

  it.each([
    ['empty first name', { firstName: ' ' }],
    ['invalid email', { email: 'not-an-email' }],
    ['invalid phone', { phone: 'call me' }],
    ['invalid birth date', { birthDate: '14.05.2012' }],
    ['birth date in the future', { birthDate: '2999-01-01' }],
    ['invalid telegram', { telegram: '@ab' }],
    ['invalid teacher id', { teacherIds: ['42'] }],
    ['single teacher id instead of a list', { teacherIds: '42' }],
    [
      'old teacherId field',
      { teacherId: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b' },
    ],
    [
      'too many teachers',
      {
        teacherIds: Array.from(
          { length: 11 },
          (_, i) =>
            `01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a${String(i).padStart(2, '0')}`,
        ),
      },
    ],
    ['invalid level id', { levelId: 'B1' }],
    ['unsupported lesson duration', { lessonDuration: 50 }],
    ['unknown timezone', { timezone: 'Mars/Olympus' }],
    ['archived status', { status: 'ARCHIVED' }],
    ['unknown field', { userId: 'abc' }],
  ])('rejects %s', (_, override) => {
    expect(
      createStudentSchema.safeParse({ ...validStudent, ...override }).success,
    ).toBe(false);
  });
});
