import { z } from 'zod';

import { lessonResponseSchema } from './lesson-response.dto.js';

// Сетка месяца — до 6 недель
const MAX_CALENDAR_DAYS = 42;
const DAY_MS = 24 * 60 * 60_000;

export const lessonCalendarQuerySchema = z
  .object({
    from: z.iso.date().meta({
      description: 'First day (YYYY-MM-DD) in the school timezone.',
      example: '2026-12-14',
    }),
    to: z.iso.date().meta({
      description: 'Last day (YYYY-MM-DD), inclusive.',
      example: '2026-12-20',
    }),
    teacherId: z.uuid().optional().meta({
      description: 'Only lessons of this teacher.',
      example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6c',
    }),
  })
  .strict()
  .refine(({ from, to }) => from <= to, {
    message: 'from cannot be later than to',
    path: ['from'],
  })
  .refine(
    ({ from, to }) =>
      (Date.parse(to) - Date.parse(from)) / DAY_MS < MAX_CALENDAR_DAYS,
    {
      message: `Period cannot be longer than ${MAX_CALENDAR_DAYS} days`,
      path: ['to'],
    },
  )
  .meta({
    id: 'LessonCalendarQuery',
    description: 'Period and filters of the lesson calendar.',
  });

export type LessonCalendarQueryDto = z.infer<typeof lessonCalendarQuerySchema>;

export const lessonCalendarResponseSchema = z
  .object({
    items: z.array(lessonResponseSchema).meta({
      description: 'Planned and held lessons of the period, earliest first.',
    }),
    unmarked: z
      .object({
        count: z
          .number()
          .int()
          .meta({
            description:
              'Planned lessons that have already ended but are not marked as held or missed, over all dates.',
            examples: [2],
          }),
        oldestStartsAt: z.iso
          .datetime()
          .nullable()
          .meta({
            description: 'Start of the earliest of them; null when none.',
            examples: ['2026-12-10T15:00:00.000Z'],
          }),
      })
      .meta({ description: 'Lessons waiting to be marked.' }),
  })
  .meta({
    id: 'LessonCalendarResponse',
    description: 'Lessons of a calendar period.',
  });

export type LessonCalendarResponseDto = z.infer<
  typeof lessonCalendarResponseSchema
>;
