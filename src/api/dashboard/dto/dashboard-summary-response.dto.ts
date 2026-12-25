import { z } from 'zod';

import { lessonAttendanceSchema } from '../../lesson/dto/create-lesson.dto.js';

const money = (description: string, example: string) =>
  z.string().meta({ description, examples: [example] });

const count = (description: string, example: number) =>
  z
    .number()
    .int()
    .meta({ description, examples: [example] });

const studentRefSchema = z.object({
  id: z.uuid().meta({ description: 'Student ID.' }),
  firstName: z.string().meta({ description: 'First name of the student.' }),
  lastName: z
    .string()
    .nullable()
    .meta({ description: 'Last name of the student.' }),
});

const dashboardLessonSchema = z.object({
  id: z.uuid().meta({ description: 'Lesson ID.' }),
  startsAt: z.iso.datetime().meta({
    description: 'Lesson start in ISO 8601 format.',
    examples: ['2026-10-30T15:00:00.000Z'],
  }),
  durationMin: count('Lesson duration in minutes.', 60),
  status: z
    .enum(['SCHEDULED', 'COMPLETED', 'CANCELED', 'RESCHEDULED', 'DELETED'])
    .meta({ description: 'Lesson status.', examples: ['COMPLETED'] }),
  attendance: lessonAttendanceSchema.nullable().meta({
    description:
      'Whether the student attended or missed the lesson; null while the lesson is planned.',
    examples: ['MISSED'],
  }),
  topic: z.string().nullable().meta({ description: 'Lesson topic.' }),
  teacher: z.object({
    id: z.uuid().meta({ description: 'Teacher ID.' }),
    fullName: z.string().meta({ description: 'Full name of the teacher.' }),
  }),
  student: studentRefSchema
    .nullable()
    .meta({ description: 'Student of the individual lesson.' }),
});

const teacherWorkloadSchema = z.object({
  id: z.uuid().meta({ description: 'Teacher ID.' }),
  fullName: z.string().meta({ description: 'Full name of the teacher.' }),
  lessonsCount: count('Completed lessons this month.', 24),
  minutes: count('Minutes of completed lessons this month.', 1380),
  studentsCount: count('Distinct students taught this month.', 9),
});

const lowBalanceStudentSchema = studentRefSchema.extend({
  lessonsLeft: count('Paid lessons left.', 1),
  lastPaidOn: z.iso
    .date()
    .nullable()
    .meta({
      description: 'Date of the last completed payment (YYYY-MM-DD).',
      examples: ['2026-10-02'],
    }),
  lastLessonAt: z.iso
    .datetime()
    .nullable()
    .meta({
      description: 'Start of the last completed lesson in ISO 8601 format.',
      examples: ['2026-10-29T15:00:00.000Z'],
    }),
  firstUnpaidLessonAt: z.iso
    .datetime()
    .nullable()
    .meta({
      description:
        'Start of the first scheduled lesson not covered by paid lessons. Null when nothing like that is scheduled.',
      examples: ['2026-11-03T15:00:00.000Z'],
    }),
  teachers: z
    .array(
      z.object({
        id: z.uuid().meta({ description: 'Teacher ID.' }),
        fullName: z.string().meta({ description: 'Full name of the teacher.' }),
      }),
    )
    .meta({ description: 'Teachers of the student, by full name.' }),
});

export const dashboardSummaryResponseSchema = z
  .object({
    currency: z.string().meta({
      description: 'ISO 4217 currency code of the organization.',
      examples: ['RUB'],
    }),
    today: z.iso.date().meta({
      description: 'Today in the school timezone (YYYY-MM-DD).',
      examples: ['2026-10-30'],
    }),
    period: z
      .object({
        from: z.iso.date().meta({ examples: ['2026-10-01'] }),
        to: z.iso.date().meta({ examples: ['2026-10-30'] }),
      })
      .meta({ description: 'Current month up to today.' }),
    income: z
      .object({
        amount: money(
          'Completed payments this month minus refunds made this month.',
          '342000.00',
        ),
        previousAmount: money(
          'Completed payments minus refunds for the same days of the previous month.',
          '305000.00',
        ),
        refundedAmount: money('Refunds made this month.', '7500.00'),
        paymentsCount: count('Completed payments this month.', 41),
      })
      .meta({ description: 'Money received from students.' }),
    expenses: z
      .object({
        paidAmount: money('Paid expenses this month.', '185000.00'),
        pendingAmount: money(
          'Unpaid expenses of any date, not canceled.',
          '12000.00',
        ),
        pendingCount: count('Unpaid expenses of any date.', 2),
      })
      .nullable()
      .meta({
        description:
          'School expenses. Null for roles without access to expenses.',
      }),
    finance: z
      .object({
        revenue: money(
          'Earned this month: held lessons priced by their package (package price / lessons in it).',
          '186000.00',
        ),
        previousRevenue: money(
          'Earned in the same days of the previous month.',
          '171000.00',
        ),
        teacherPay: money(
          'Teacher pay accrued for lessons held this month, paid out or not.',
          '96000.00',
        ),
        otherExpenses: money(
          'Paid expenses this month except teacher payouts.',
          '40000.00',
        ),
        refundDifference: money(
          'Value of the lessons refunded this month minus the money returned: positive when the school kept a part, negative when it returned more.',
          '0.00',
        ),
        profit: money(
          'revenue − teacherPay − otherExpenses + refundDifference.',
          '50000.00',
        ),
        cashFlow: money(
          'Money in minus money out this month: income − paid expenses (payouts included).',
          '157000.00',
        ),
        prepaid: money(
          'Value of paid but not yet held lessons today (owed to students).',
          '210000.00',
        ),
        teacherDebt: money(
          'Accrued teacher pay not paid out yet, all time.',
          '48000.00',
        ),
      })
      .nullable()
      .meta({
        description:
          'Profit by held lessons and school liabilities. Null for roles without access to expenses.',
      }),
    students: z.object({
      activeCount: count('Active students.', 418),
      pausedCount: count('Students on pause.', 18),
      newCount: count('Students added in the last 30 days.', 23),
      attendingCount: count(
        'Students who attended a lesson in the last 30 days, not archived or paused.',
        396,
      ),
      joinedCount: count(
        'Attending students whose first lesson was in the last 30 days.',
        21,
      ),
      leftCount: count(
        'Students who attended in the last 60 days but are archived now or have not attended for 30 days; paused excluded.',
        9,
      ),
      lowBalanceCount: count(
        'Active students with 0 or 1 paid lesson left.',
        7,
      ),
    }),
    renewals: z
      .object({
        from: z.iso.date().meta({ examples: ['2026-09-16'] }),
        to: z.iso.date().meta({ examples: ['2026-10-15'] }),
        endedCount: count('Students whose package ran out in the period.', 10),
        renewedCount: count(
          'Those who bought the next package in advance or within 14 days.',
          8,
        ),
      })
      .meta({
        description:
          'Renewals for packages that ran out in a 30-day period ending 15 days ago, so everyone has had 14 days to renew. Paused students excluded.',
      }),
    lessons: z.object({
      todayCount: count('Lessons today, not canceled or rescheduled.', 12),
      completedCount: count('Completed lessons this month.', 240),
      missedCount: count(
        'Completed lessons this month the student missed without warning (included in completedCount).',
        3,
      ),
      canceledCount: count('Canceled lessons this month.', 6),
      teacherPayTotal: money(
        'Teacher pay for completed lessons this month.',
        '96000.00',
      ),
    }),
    todayLessons: z
      .array(dashboardLessonSchema)
      .meta({ description: 'All lessons of today, earliest first.' }),
    teachers: z.array(teacherWorkloadSchema).meta({
      description: 'All active teachers by hours taught this month.',
    }),
    lowBalanceStudents: z.array(lowBalanceStudentSchema).meta({
      description: 'Up to 10 active students with the fewest lessons left.',
    }),
    attention: z
      .object({
        unmarkedLessons: z
          .object({
            count: count('Past lessons not marked as held or missed.', 3),
            oldestStartsAt: z.iso
              .datetime()
              .nullable()
              .meta({
                description:
                  'Start of the earliest of them in ISO 8601 format.',
                examples: ['2026-10-28T15:00:00.000Z'],
              }),
          })
          .meta({
            description:
              'Until marked, a lesson is missing from revenue, teacher pay and balances.',
          }),
        lessonDebts: z
          .object({
            studentsCount: count('Students with unpaid held lessons.', 2),
            lessonsCount: count('Unpaid held lessons in total.', 5),
            students: z
              .array(
                studentRefSchema.extend({
                  lessonsCount: count('Unpaid held lessons.', 3),
                }),
              )
              .meta({ description: 'Up to 5 students with the largest debt.' }),
          })
          .meta({ description: 'Lessons held on credit, any student status.' }),
        withoutLessons: z
          .object({
            count: count('Active students with no upcoming lesson.', 4),
            students: z
              .array(studentRefSchema)
              .meta({ description: 'Up to 5 of them by first name.' }),
          })
          .meta({
            description:
              'Empty when the school has no upcoming lessons at all (does not use the calendar).',
          }),
      })
      .meta({ description: 'What needs action today.' }),
  })
  .meta({
    id: 'DashboardSummaryResponse',
    description: 'Key school numbers for the overview page.',
  });

export type DashboardSummaryResponseDto = z.infer<
  typeof dashboardSummaryResponseSchema
>;
