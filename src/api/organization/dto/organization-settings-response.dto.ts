import { z } from 'zod';

export const organizationSettingsResponseSchema = z
  .object({
    id: z.string().meta({
      description: 'Organization ID.',
      examples: ['org_01J9Z8K3M2N4P5Q6R7S8T9V0W1'],
    }),
    name: z.string().meta({
      description: 'Display name of the organization.',
      examples: ['EduDash Academy'],
    }),
    slug: z.string().meta({
      description: 'URL-safe organization slug.',
      examples: ['edudash-academy'],
    }),
    timezone: z.string().meta({
      description: 'IANA timezone of the school.',
      examples: ['Europe/Moscow'],
    }),
    currency: z.string().meta({
      description: 'ISO 4217 currency code of the school.',
      examples: ['RUB'],
    }),
    lowBalanceNotifyAt: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'Paid lessons left at which the student gets a Telegram notification; null = off.',
        examples: [1],
      }),
    notifyLessonCompleted: z.boolean().meta({
      description:
        'Send the student a Telegram message after each held lesson with the lessons left.',
      examples: [true],
    }),
    lessonReminderMinutes: z.array(z.number().int()).meta({
      description:
        'Minutes before a planned lesson to remind students about it, earliest first; empty = off.',
      examples: [[1440, 120]],
    }),
    lessonDurations: z.array(z.number().int()).meta({
      description:
        'Lesson durations (minutes) enabled in the school, ascending.',
      examples: [[45, 60]],
    }),
    defaultLessonDuration: z
      .number()
      .int()
      .meta({
        description: 'Duration preselected in the lesson form.',
        examples: [60],
      }),
    missedLessonPayShare: z
      .object({
        numerator: z
          .number()
          .int()
          .meta({ examples: [2] }),
        denominator: z
          .number()
          .int()
          .meta({ examples: [3] }),
      })
      .meta({
        description:
          'Share of the hourly rate paid to the teacher for a lesson the student missed; the student is charged one lesson.',
      }),
    supportedLessonDurations: z.array(z.number().int()).meta({
      description: 'All durations a school can enable.',
      examples: [[30, 45, 60, 90]],
    }),
    supportedLessonReminders: z.array(z.number().int()).meta({
      description: 'All reminder times (minutes before) a school can choose.',
      examples: [[30, 60, 120, 180, 360, 720, 1440, 2880]],
    }),
  })
  .meta({
    id: 'OrganizationSettingsResponse',
    description: 'School details shown on the settings page.',
  });

export type OrganizationSettingsResponseDto = z.infer<
  typeof organizationSettingsResponseSchema
>;
