import { z } from 'zod';

export const emailDeliverySchema = z
  .object({
    status: z.enum(['PENDING', 'SENT', 'FAILED', 'CANCELED']).meta({
      description:
        'PENDING — waiting in the queue, SENT — accepted by the mail service, FAILED — could not be sent, CANCELED — not needed anymore.',
      example: 'SENT',
    }),
    sentAt: z.iso.datetime().nullable().meta({
      description: 'When the email was sent.',
    }),
  })
  .nullable()
  .meta({
    id: 'EmailDelivery',
    description: 'Latest invitation email; null if none was sent.',
  });

export type EmailDeliveryDto = z.infer<typeof emailDeliverySchema>;
