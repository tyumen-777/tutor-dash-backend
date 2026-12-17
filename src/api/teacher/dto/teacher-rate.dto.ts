import { z } from 'zod';

import { teacherHourlyRateSchema } from './create-teacher.dto.js';

const effectiveFromSchema = z.iso
  .date()
  // Опечатка в годе (0226) захватила бы всю историю занятий
  .refine((date) => date >= '2000-01-01', 'effectiveFrom is too early')
  .meta({
    description:
      'First day the rate applies to, in the school calendar (YYYY-MM-DD). May be in the past or in the future.',
    example: '2027-01-01',
  });

const money = (description: string, example: string) =>
  z.string().meta({ description, examples: [example] });

export const teacherRatePreviewQuerySchema = z
  .object({
    hourlyRate: teacherHourlyRateSchema,
    effectiveFrom: effectiveFromSchema,
  })
  .strict()
  .meta({ id: 'TeacherRatePreviewQuery' });

export type TeacherRatePreviewQueryDto = z.infer<
  typeof teacherRatePreviewQuerySchema
>;

export const setTeacherRateSchema = z
  .object({
    hourlyRate: teacherHourlyRateSchema,
    effectiveFrom: effectiveFromSchema,
    recalculateLessons: z.boolean().optional().meta({
      description:
        'Whether to recalculate held unpaid lessons the rate applies to. Required when there are such lessons (409 otherwise).',
      example: true,
    }),
  })
  .strict()
  .meta({
    id: 'SetTeacherRateRequest',
    description:
      'Hourly rate with its start date; replaces the rate starting on the same date.',
  });

export type SetTeacherRateDto = z.infer<typeof setTeacherRateSchema>;

export const teacherRateSchema = z
  .object({
    id: z.uuid().meta({
      description: 'Rate ID.',
      examples: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
    }),
    hourlyRate: money(
      'Hourly rate as a decimal string with 2 fraction digits.',
      '2000.00',
    ),
    effectiveFrom: z.iso.date().meta({
      description: 'First day the rate applies to (YYYY-MM-DD).',
      examples: ['2027-01-01'],
    }),
    status: z.enum(['PAST', 'CURRENT', 'UPCOMING']).meta({
      description:
        'CURRENT applies today; UPCOMING has not started yet and can be deleted.',
      examples: ['UPCOMING'],
    }),
  })
  .meta({ id: 'TeacherRate', description: 'Hourly rate of a teacher.' });

export const teacherRateListResponseSchema = z
  .object({
    items: z.array(teacherRateSchema).meta({
      description: 'Rates from the latest start date to the earliest.',
    }),
  })
  .meta({
    id: 'TeacherRateListResponse',
    description: 'All rates of a teacher, including upcoming ones.',
  });

export type TeacherRateListResponseDto = z.infer<
  typeof teacherRateListResponseSchema
>;

export const teacherRatePreviewResponseSchema = z
  .object({
    currency: z.string().meta({
      description: 'Organization currency.',
      examples: ['RUB'],
    }),
    lessonsCount: z
      .number()
      .int()
      .meta({
        description:
          'Held unpaid lessons whose pay would change; when not 0, recalculateLessons is required.',
        examples: [5],
      }),
    payBefore: money('Current pay for these lessons.', '7500.00'),
    payAfter: money('Pay for these lessons at the new rate.', '10000.00'),
    paidLessonsCount: z
      .number()
      .int()
      .meta({
        description:
          'Lessons of the same dates held at another rate and already paid out; they never change.',
        examples: [0],
      }),
  })
  .meta({
    id: 'TeacherRatePreviewResponse',
    description: 'How a new rate would affect lessons that are already held.',
  });

export type TeacherRatePreviewResponseDto = z.infer<
  typeof teacherRatePreviewResponseSchema
>;
