import { z } from 'zod';

const notifyAttendanceSchema = z.boolean().meta({
  description: 'Messages about held lessons and the lessons left.',
});

const notifyRemindersSchema = z.boolean().meta({
  description:
    'Reminders about planned lessons, when they are turned on in the school settings.',
});

const NOTHING_SELECTED = 'At least one kind of notification is required';

// Тело необязательно: без него чат получает только посещение, как раньше
export const createStudentTelegramInviteSchema = z
  .object({
    notifyAttendance: notifyAttendanceSchema.default(true),
    notifyReminders: notifyRemindersSchema.default(false),
  })
  .strict()
  .refine((dto) => dto.notifyAttendance || dto.notifyReminders, {
    message: NOTHING_SELECTED,
  })
  .prefault({})
  .meta({
    id: 'CreateStudentTelegramInviteRequest',
    description: 'What the chat connected with this link will receive.',
  });

export const updateStudentTelegramLinkSchema = z
  .object({
    notifyAttendance: notifyAttendanceSchema,
    notifyReminders: notifyRemindersSchema,
  })
  .strict()
  .refine((dto) => dto.notifyAttendance || dto.notifyReminders, {
    message: NOTHING_SELECTED,
  })
  .meta({
    id: 'UpdateStudentTelegramLinkRequest',
    description: 'What the connected chat receives.',
  });

export const studentTelegramLinkSchema = z
  .object({
    id: z.uuid().meta({ description: 'Connected chat ID.' }),
    username: z
      .string()
      .nullable()
      .meta({
        description: 'Telegram username without «@».',
        examples: ['ivan_petrov'],
      }),
    displayName: z
      .string()
      .nullable()
      .meta({
        description: 'Name from the Telegram profile.',
        examples: ['Иван Петров'],
      }),
    notifyAttendance: notifyAttendanceSchema,
    notifyReminders: notifyRemindersSchema,
    connectedAt: z.iso
      .datetime()
      .meta({ description: 'When the chat was connected.' }),
  })
  .meta({ id: 'StudentTelegramLink' });

export const studentTelegramResponseSchema = z
  .object({
    botEnabled: z.boolean().meta({
      description: 'Whether the Telegram bot is configured on the server.',
    }),
    links: z.array(studentTelegramLinkSchema),
  })
  .meta({
    id: 'StudentTelegramResponse',
    description: 'Telegram chats that receive notifications for the student.',
  });

export const studentTelegramInviteResponseSchema = z
  .object({
    url: z.url().meta({
      description:
        'One-time link t.me/<bot>?start=<token> to send to the student.',
      examples: ['https://t.me/tutorflow_bot?start=Zx8kQ2v1Lw9mN3pR5tY7uA0b'],
    }),
    expiresAt: z.iso.datetime().meta({ description: 'Link expiry time.' }),
  })
  .meta({ id: 'StudentTelegramInviteResponse' });

export type CreateStudentTelegramInviteDto = z.infer<
  typeof createStudentTelegramInviteSchema
>;
export type UpdateStudentTelegramLinkDto = z.infer<
  typeof updateStudentTelegramLinkSchema
>;
export type StudentTelegramLinkDto = z.infer<typeof studentTelegramLinkSchema>;
export type StudentTelegramResponseDto = z.infer<
  typeof studentTelegramResponseSchema
>;
export type StudentTelegramInviteResponseDto = z.infer<
  typeof studentTelegramInviteResponseSchema
>;
