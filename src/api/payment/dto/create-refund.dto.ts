import { z } from 'zod';

import {
  paymentAmountSchema,
  paymentCommentSchema,
  paymentLessonsCountSchema,
  paymentMethodSchema,
} from './create-payment.dto.js';

export const createRefundSchema = z
  .object({
    lessonsCount: paymentLessonsCountSchema.meta({
      description:
        'Unused lessons of the package to take off the balance; at most what is left in it.',
      example: 5,
    }),
    amount: paymentAmountSchema.meta({
      description:
        'Money returned; may differ from the value of the lessons, but not exceed what is left of the payment.',
      example: 7500,
    }),
    refundedOn: z.iso.date().meta({
      description:
        'Refund date (YYYY-MM-DD): not in the future and not before the payment.',
      example: '2026-12-16',
    }),
    method: paymentMethodSchema,
    comment: paymentCommentSchema,
  })
  .strict()
  .meta({
    id: 'CreateRefundRequest',
    description: 'Payload for refunding unused lessons of a payment.',
  });

export type CreateRefundDto = z.infer<typeof createRefundSchema>;
