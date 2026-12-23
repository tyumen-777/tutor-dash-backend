import { z } from 'zod';

import { LOW_BALANCE_NOTIFY_MAX } from '../../telegram/low-balance.js';
import {
  lessonDurationMinSchema,
  SUPPORTED_LESSON_DURATIONS,
} from '../../shared/lesson-duration.js';
import { lessonReminderMinutesSchema } from '../../shared/lesson-reminder.js';
import { isTimezone } from '../../shared/timezone.js';

export const organizationNameSchema = z.string().trim().min(1).max(100).meta({
  description: 'Display name of the organization.',
  example: 'EduDash Academy',
});

export const organizationTimezoneSchema = z
  .string()
  .trim()
  .refine(isTimezone, 'Unknown IANA timezone')
  .meta({
    description:
      'IANA timezone of the school: day boundaries for lessons and monthly totals.',
    example: 'Europe/Moscow',
  });

export const lowBalanceNotifyAtSchema = z
  .number()
  .int()
  .min(0)
  .max(LOW_BALANCE_NOTIFY_MAX)
  .nullable()
  .meta({
    description:
      'Notify the student in Telegram when this many paid lessons are left; null turns the notification off.',
    example: 1,
  });

export const lessonDurationsSchema = z
  .array(lessonDurationMinSchema)
  .min(1)
  .max(SUPPORTED_LESSON_DURATIONS.length)
  .refine((values) => new Set(values).size === values.length, {
    message: 'Durations must be unique',
  })
  // Храним по возрастанию: в таком порядке их показывает форма урока
  .transform((values) => [...values].sort((a, b) => a - b))
  .meta({
    description:
      'Lesson durations (minutes) offered when registering a lesson. Lessons already held keep their duration.',
    example: [45, 60],
  });

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

export const missedLessonPayShareSchema = z
  .object({
    numerator: z.number().int().min(0).max(100),
    denominator: z.number().int().min(1).max(100),
  })
  .strict()
  .refine((share) => share.numerator <= share.denominator, {
    message: 'Share cannot exceed the full rate',
  })
  // Храним несократимую дробь: 4/6 → 2/3, 0/5 → 0/1, 3/3 → 1/1
  .transform((share) => {
    const divisor = gcd(share.numerator, share.denominator);

    return {
      numerator: share.numerator / divisor,
      denominator: share.denominator / divisor,
    };
  })
  .meta({
    id: 'MissedLessonPayShare',
    description:
      'Share of the hourly rate paid to the teacher for a lesson the student missed: numerator/denominator (2/3, 1/2, 67/100; 0/1 — unpaid, 1/1 — full rate). Rounded up to 5. The student is always charged one lesson. Lessons already marked missed keep their share.',
    example: { numerator: 2, denominator: 3 },
  });

// Валюта и slug не меняются: валюта записана в каждой оплате и расходе
export const updateOrganizationSchema = z
  .object({
    name: organizationNameSchema.optional(),
    timezone: organizationTimezoneSchema.optional(),
    lowBalanceNotifyAt: lowBalanceNotifyAtSchema.optional(),
    notifyLessonCompleted: z.boolean().optional().meta({
      description:
        'Send the student a Telegram message after each held lesson with the lessons left.',
    }),
    lessonReminderMinutes: lessonReminderMinutesSchema.optional(),
    lessonDurations: lessonDurationsSchema.optional(),
    defaultLessonDuration: lessonDurationMinSchema.optional().meta({
      description:
        'Duration preselected in the lesson form; must be one of lessonDurations.',
      example: 60,
    }),
    missedLessonPayShare: missedLessonPayShareSchema.optional(),
  })
  .strict()
  .refine((dto) => Object.values(dto).some((value) => value !== undefined), {
    message: 'At least one field is required',
  })
  .meta({
    id: 'UpdateOrganizationRequest',
    description: 'School details to change. Currency and slug are read-only.',
  });

export type UpdateOrganizationDto = z.infer<typeof updateOrganizationSchema>;
