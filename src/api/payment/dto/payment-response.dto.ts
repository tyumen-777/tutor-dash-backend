import { z } from 'zod';

const userRefSchema = z.object({
  id: z.string().meta({ description: 'User ID.', examples: ['user_123'] }),
  name: z.string().meta({
    description: 'User name.',
    examples: ['Иван Петров'],
  }),
});

export const paymentRefundResponseSchema = z
  .object({
    id: z.uuid().meta({
      description: 'Refund ID.',
      examples: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
    }),
    lessonsCount: z
      .number()
      .int()
      .meta({
        description: 'Lessons taken off the balance.',
        examples: [5],
      }),
    amount: z.string().meta({
      description: 'Money returned, as a decimal string.',
      examples: ['7500.00'],
    }),
    method: z.enum(['CASH', 'CARD', 'TRANSFER', 'OTHER']).meta({
      description: 'How the money was returned.',
      examples: ['TRANSFER'],
    }),
    refundedOn: z.iso.date().meta({
      description: 'Refund date (YYYY-MM-DD).',
      examples: ['2026-12-16'],
    }),
    comment: z
      .string()
      .nullable()
      .meta({
        description: 'Free-form comment.',
        examples: ['Ученик переехал'],
      }),
    createdBy: userRefSchema.meta({
      description: 'User who registered the refund.',
    }),
    createdAt: z.iso.datetime().meta({
      description: 'Creation date in ISO 8601 format.',
      examples: ['2026-12-16T12:00:00.000Z'],
    }),
  })
  .meta({
    id: 'PaymentRefundResponse',
    description: 'Refund of unused lessons of a payment.',
  });

export const paymentResponseSchema = z
  .object({
    id: z.uuid().meta({
      description: 'Payment ID.',
      examples: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
    }),
    student: z
      .object({
        id: z.uuid().meta({
          description: 'Student ID.',
          examples: ['01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b'],
        }),
        firstName: z.string().meta({
          description: 'First name of the student.',
          examples: ['Анна'],
        }),
        lastName: z
          .string()
          .nullable()
          .meta({
            description: 'Last name of the student.',
            examples: ['Смирнова'],
          }),
      })
      .meta({ description: 'Student who paid.' }),
    amount: z.string().meta({
      description: 'Amount as a decimal string with 2 fraction digits.',
      examples: ['12000.00'],
    }),
    currency: z.string().meta({
      description: 'ISO 4217 currency code.',
      examples: ['RUB'],
    }),
    lessonsCount: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'Number of lessons credited for this payment; null if the payment is not linked to a package.',
        examples: [8],
      }),
    lessonsLeft: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'Unused lessons of the package that can still be refunded; null if the payment is not linked to a package.',
        examples: [5],
      }),
    lessonDuration: z
      .number()
      .int()
      .nullable()
      .meta({
        description:
          'Lesson duration (minutes) of the package; null if not specified.',
        examples: [60],
      }),
    debtLessonsSettled: z
      .number()
      .int()
      .meta({
        description:
          'Lessons held on credit that were settled from this payment package.',
        examples: [2],
      }),
    method: z.enum(['CASH', 'CARD', 'TRANSFER', 'OTHER']).meta({
      description: 'Payment method.',
      examples: ['TRANSFER'],
    }),
    status: z.enum(['COMPLETED', 'CANCELED']).meta({
      description:
        'Payment status. A refunded payment stays COMPLETED, see refunds.',
      examples: ['COMPLETED'],
    }),
    paidOn: z.iso.date().meta({
      description: 'Payment date (YYYY-MM-DD).',
      examples: ['2026-10-24'],
    }),
    comment: z
      .string()
      .nullable()
      .meta({
        description: 'Free-form comment.',
        examples: ['Оплата за ноябрь'],
      }),
    refundedAmount: z.string().meta({
      description: 'Total money returned for this payment.',
      examples: ['0.00'],
    }),
    refundedLessonsCount: z
      .number()
      .int()
      .meta({
        description: 'Total lessons refunded from the package.',
        examples: [0],
      }),
    refunds: z.array(paymentRefundResponseSchema).meta({
      description: 'Refunds of this payment, oldest first; canceled excluded.',
    }),
    createdBy: z
      .object({
        id: z.string().meta({
          description: 'User ID.',
          examples: ['user_123'],
        }),
        name: z.string().meta({
          description: 'User name.',
          examples: ['Иван Петров'],
        }),
      })
      .meta({ description: 'User who registered the payment.' }),
    createdAt: z.iso.datetime().meta({
      description: 'Creation date in ISO 8601 format.',
      examples: ['2026-10-24T12:00:00.000Z'],
    }),
  })
  .meta({
    id: 'PaymentResponse',
    description: 'Student payment with the credited lesson package.',
  });

export type PaymentResponseDto = z.infer<typeof paymentResponseSchema>;

export const paymentListResponseSchema = z
  .object({
    items: z.array(paymentResponseSchema),
    total: z
      .number()
      .int()
      .meta({
        description: 'Total number of payments matching the filters.',
        examples: [42],
      }),
    limit: z
      .number()
      .int()
      .meta({
        description: 'Page size.',
        examples: [20],
      }),
    offset: z
      .number()
      .int()
      .meta({
        description: 'Number of skipped payments.',
        examples: [0],
      }),
    summary: z
      .object({
        totalAmount: z.string().meta({
          description:
            'Sum of completed payments matching the filters, as a decimal string.',
          examples: ['96000.00'],
        }),
        refundedAmount: z.string().meta({
          description:
            'Sum of refunds made in the period (by refund date, whatever the payment date is).',
          examples: ['7500.00'],
        }),
        netAmount: z.string().meta({
          description: 'totalAmount − refundedAmount.',
          examples: ['88500.00'],
        }),
        paymentsCount: z
          .number()
          .int()
          .meta({
            description: 'Number of completed payments matching the filters.',
            examples: [8],
          }),
        lessonsCount: z
          .number()
          .int()
          .meta({
            description:
              'Lessons credited by completed payments matching the filters.',
            examples: [64],
          }),
      })
      .meta({
        description: 'Totals over all pages (completed payments only).',
      }),
  })
  .meta({
    id: 'PaymentListResponse',
    description: 'Page of student payments with totals.',
  });

export type PaymentListResponseDto = z.infer<typeof paymentListResponseSchema>;
