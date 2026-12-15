import { z } from 'zod';

import {
  lessonDurationSchema,
  lessonTeacherIdSchema,
} from '../../lesson/dto/create-lesson.dto.js';

const weekdaySchema = z.number().int().min(1).max(7).meta({
  description: 'ISO day of the week: 1 is Monday, 7 is Sunday.',
  example: 2,
});

const startTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:mm')
  .meta({
    description: 'Lesson start on the school clock, HH:mm.',
    example: '16:00',
  });

export const listScheduleRulesQuerySchema = z
  .object({
    studentId: z.uuid().meta({
      description: 'Student whose schedule is requested.',
      example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
    }),
  })
  .strict()
  .meta({
    id: 'ListScheduleRulesQuery',
    description: 'Filter of the recurring schedule.',
  });

export type ListScheduleRulesQueryDto = z.infer<
  typeof listScheduleRulesQuerySchema
>;

export const createScheduleRulesSchema = z
  .object({
    studentId: z.uuid().meta({
      description: 'ID of the student.',
      example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
    }),
    teacherId: lessonTeacherIdSchema,
    weekdays: z
      .array(weekdaySchema)
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length, {
        message: 'Weekdays must be unique',
      })
      .meta({
        description: 'Days of the week; a separate rule is created for each.',
        example: [2, 4],
      }),
    startTime: startTimeSchema,
    durationMin: lessonDurationSchema,
    validFrom: z.iso.date().meta({
      description:
        'First day of the schedule (YYYY-MM-DD), today or later, at most a year ahead.',
      example: '2026-12-21',
    }),
  })
  .strict()
  .meta({
    id: 'CreateScheduleRulesRequest',
    description:
      'Weekly schedule of a student. Lessons are planned 4 weeks ahead and added every day.',
  });

export type CreateScheduleRulesDto = z.infer<typeof createScheduleRulesSchema>;

export const updateScheduleRuleSchema = z
  .object({
    from: z.iso.date().meta({
      description:
        'First day (YYYY-MM-DD) the change applies to, today or later. Earlier lessons stay as they are.',
      example: '2026-12-21',
    }),
    teacherId: lessonTeacherIdSchema.optional(),
    weekday: weekdaySchema.optional(),
    startTime: startTimeSchema.optional(),
    durationMin: lessonDurationSchema.optional(),
  })
  .strict()
  .meta({
    id: 'UpdateScheduleRuleRequest',
    description: 'Changes all lessons of the schedule from a given day.',
  });

export type UpdateScheduleRuleDto = z.infer<typeof updateScheduleRuleSchema>;

export const endScheduleRuleSchema = z
  .object({
    from: z.iso.date().meta({
      description:
        'First day (YYYY-MM-DD) without lessons of this schedule, today or later.',
      example: '2026-12-21',
    }),
  })
  .strict()
  .meta({
    id: 'EndScheduleRuleRequest',
    description: 'Stops the schedule and removes its later lessons.',
  });

export type EndScheduleRuleDto = z.infer<typeof endScheduleRuleSchema>;

export const scheduleRuleResponseSchema = z
  .object({
    id: z.uuid().meta({ description: 'Schedule rule ID.' }),
    teacher: z
      .object({
        id: z.uuid().meta({ description: 'Teacher ID.' }),
        fullName: z.string().meta({ description: 'Full name.' }),
      })
      .meta({ description: 'Teacher of the lessons.' }),
    weekday: z.number().int().meta({
      description: 'ISO day of the week: 1 is Monday, 7 is Sunday.',
    }),
    startTime: z.string().meta({
      description: 'Lesson start, HH:mm on the clock of `timezone`.',
    }),
    durationMin: z.number().int().meta({
      description: 'Lesson duration in minutes.',
    }),
    timezone: z.string().meta({
      description: 'IANA timezone of the schedule.',
    }),
    validFrom: z.iso.date().meta({ description: 'First day (YYYY-MM-DD).' }),
    validTo: z.iso.date().nullable().meta({
      description: 'Last day (YYYY-MM-DD); null while open-ended.',
    }),
    conflictDates: z.array(z.iso.date()).meta({
      description:
        'Days of the next 4 weeks without a lesson because the teacher is busy at this time.',
    }),
  })
  .strict()
  .meta({
    id: 'ScheduleRuleResponse',
    description: 'One weekly lesson of a student.',
  });

export type ScheduleRuleResponseDto = z.infer<
  typeof scheduleRuleResponseSchema
>;

export const scheduleRuleListResponseSchema = z
  .object({
    items: z.array(scheduleRuleResponseSchema).meta({
      description: 'Current and future rules by weekday and time.',
    }),
  })
  .strict()
  .meta({
    id: 'ScheduleRuleListResponse',
    description: 'Weekly schedule of a student.',
  });

export type ScheduleRuleListResponseDto = z.infer<
  typeof scheduleRuleListResponseSchema
>;
