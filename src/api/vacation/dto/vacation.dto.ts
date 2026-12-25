import { z } from 'zod';

const DAY_MS = 24 * 60 * 60_000;
export const MAX_VACATION_DAYS = 366;

const studentIdSchema = z.uuid().meta({
  description: 'ID of the student.',
  example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
});

const periodShape = {
  dateFrom: z.iso.date().meta({
    description: 'First day without lessons (YYYY-MM-DD), today or later.',
    example: '2026-12-31',
  }),
  dateTo: z.iso.date().meta({
    description: 'Last day without lessons (YYYY-MM-DD), inclusive.',
    example: '2027-01-10',
  }),
};

type Period = { dateFrom: string; dateTo: string };

const isOrdered = ({ dateFrom, dateTo }: Period) => dateFrom <= dateTo;
const ORDER_ERROR = {
  message: 'dateFrom cannot be later than dateTo',
  path: ['dateTo'],
};

const isShortEnough = ({ dateFrom, dateTo }: Period) =>
  (Date.parse(dateTo) - Date.parse(dateFrom)) / DAY_MS < MAX_VACATION_DAYS;
const LENGTH_ERROR = {
  message: `Vacation cannot be longer than ${MAX_VACATION_DAYS} days`,
  path: ['dateTo'],
};

const detailsShape = {
  name: z.string().trim().max(100).nullable().optional().meta({
    description: 'Name shown in the calendar, e.g. New Year holidays.',
    example: 'Новогодние каникулы',
  }),
  cancelSingleLessons: z.boolean().default(false).meta({
    description:
      'Also cancel single and manually moved lessons of these days. They do not come back when the vacation is shortened or deleted.',
    example: false,
  }),
};

export const listVacationsQuerySchema = z
  .object({
    studentId: studentIdSchema.optional().meta({
      description:
        'Also return vacations of this student; without it only school vacations are returned.',
    }),
  })
  .strict()
  .meta({
    id: 'ListVacationsQuery',
    description: 'Filter of vacations.',
  });

export type ListVacationsQueryDto = z.infer<typeof listVacationsQuerySchema>;

export const previewVacationSchema = z
  .object({ studentId: studentIdSchema.optional(), ...periodShape })
  .strict()
  .refine(isOrdered, ORDER_ERROR)
  .refine(isShortEnough, LENGTH_ERROR)
  .meta({
    id: 'PreviewVacationRequest',
    description: 'Days to check before a vacation is saved.',
  });

export type PreviewVacationDto = z.infer<typeof previewVacationSchema>;

export const createVacationSchema = z
  .object({
    studentId: studentIdSchema.optional().meta({
      description: 'Student on vacation; without it the whole school is.',
    }),
    ...periodShape,
    ...detailsShape,
  })
  .strict()
  .refine(isOrdered, ORDER_ERROR)
  .refine(isShortEnough, LENGTH_ERROR)
  .meta({
    id: 'CreateVacationRequest',
    description: 'Vacation of the school or of one student.',
  });

export type CreateVacationDto = z.input<typeof createVacationSchema>;

export const updateVacationSchema = z
  .object({ ...periodShape, ...detailsShape })
  .strict()
  .refine(isOrdered, ORDER_ERROR)
  .refine(isShortEnough, LENGTH_ERROR)
  .meta({
    id: 'UpdateVacationRequest',
    description: 'New days and name of a vacation.',
  });

export type UpdateVacationDto = z.input<typeof updateVacationSchema>;

export const vacationResponseSchema = z
  .object({
    id: z.uuid().meta({ description: 'Vacation ID.' }),
    studentId: z.uuid().nullable().meta({
      description: 'Student on vacation; null for the whole school.',
    }),
    name: z.string().nullable().meta({ description: 'Name, if given.' }),
    dateFrom: z.iso.date().meta({ description: 'First day (YYYY-MM-DD).' }),
    dateTo: z.iso
      .date()
      .meta({ description: 'Last day (YYYY-MM-DD), inclusive.' }),
  })
  .strict()
  .meta({ id: 'VacationResponse', description: 'Days without lessons.' });

export type VacationResponseDto = z.infer<typeof vacationResponseSchema>;

export const vacationListResponseSchema = z
  .object({
    items: z.array(vacationResponseSchema).meta({
      description: 'Vacations including past ones, earliest first.',
    }),
  })
  .strict()
  .meta({ id: 'VacationListResponse', description: 'Vacations.' });

export type VacationListResponseDto = z.infer<
  typeof vacationListResponseSchema
>;

export const vacationPreviewResponseSchema = z
  .object({
    lessonsCount: z.number().int().meta({
      description:
        'Lessons of the weekly schedule that will leave the calendar. Lessons are planned only 4 weeks ahead.',
    }),
    studentsCount: z
      .number()
      .int()
      .meta({ description: 'Students these lessons belong to.' }),
    singleLessons: z
      .array(
        z.object({
          id: z.uuid().meta({ description: 'Lesson ID.' }),
          startsAt: z.iso.datetime().meta({ description: 'Start.' }),
          studentName: z.string().nullable().meta({
            description: 'Full name of the student.',
          }),
          teacherName: z.string().meta({ description: 'Teacher.' }),
        }),
      )
      .meta({
        description:
          'Single and manually moved lessons: they stay unless cancelSingleLessons is set.',
      }),
  })
  .strict()
  .meta({
    id: 'VacationPreviewResponse',
    description: 'What a vacation changes in the calendar.',
  });

export type VacationPreviewResponseDto = z.infer<
  typeof vacationPreviewResponseSchema
>;

export const vacationNoticePreviewResponseSchema = z
  .object({
    botEnabled: z.boolean().meta({
      description: 'Whether the Telegram bot is configured.',
    }),
    recipientsCount: z.number().int().meta({
      description: 'Students who will get a message now.',
    }),
    alreadySentCount: z.number().int().meta({
      description: 'Students who already have exactly this message.',
    }),
    exampleText: z.string().nullable().meta({
      description: 'Message of the first recipient; null without recipients.',
    }),
    withoutTelegram: z
      .array(
        z.object({
          id: z.uuid().meta({ description: 'Student ID.' }),
          name: z.string().meta({ description: 'Full name.' }),
        }),
      )
      .meta({
        description: 'Students without a chat that receives lesson reminders.',
      }),
  })
  .strict()
  .meta({
    id: 'VacationNoticePreviewResponse',
    description: 'Who will be told about a vacation in Telegram.',
  });

export type VacationNoticePreviewResponseDto = z.infer<
  typeof vacationNoticePreviewResponseSchema
>;

export const vacationNoticeSentResponseSchema = z
  .object({
    recipientsCount: z.number().int().meta({
      description: 'Students whose messages were queued.',
    }),
  })
  .strict()
  .meta({
    id: 'VacationNoticeSentResponse',
    description: 'Result of sending a vacation notice.',
  });

export type VacationNoticeSentResponseDto = z.infer<
  typeof vacationNoticeSentResponseSchema
>;
