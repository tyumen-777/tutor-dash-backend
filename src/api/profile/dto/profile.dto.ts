import { z } from 'zod';

// Как при приёме приглашения и создании владельца школы
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export const profileResponseSchema = z
  .object({
    id: z.string().meta({ description: 'User ID.' }),
    name: z.string().meta({
      description: 'User display name.',
      examples: ['Анна Иванова'],
    }),
    email: z.email().meta({
      description: 'Login email. Not editable: there is no email sender yet.',
      examples: ['owner@example.com'],
    }),
    createdAt: z.iso.datetime().meta({ description: 'Registration time.' }),
  })
  .meta({
    id: 'ProfileResponse',
    description: 'Profile of the current user.',
  });

export type ProfileResponseDto = z.infer<typeof profileResponseSchema>;

export const updateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .meta({
        description: 'New display name.',
        examples: ['Анна Иванова'],
      }),
  })
  .strict()
  .meta({
    id: 'UpdateProfileRequest',
    description: 'Editable profile fields.',
  });

export type UpdateProfileDto = z.infer<typeof updateProfileSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH).meta({
      description: 'Current password.',
    }),
    newPassword: z
      .string()
      .min(PASSWORD_MIN_LENGTH)
      .max(PASSWORD_MAX_LENGTH)
      .meta({ description: 'New password, 8–128 characters.' }),
    revokeOtherSessions: z.boolean().default(true).meta({
      description:
        'Sign out on all other devices. The current session stays active.',
    }),
  })
  .strict()
  .refine((dto) => dto.newPassword !== dto.currentPassword, {
    message: 'New password must differ from the current one',
    path: ['newPassword'],
  })
  .meta({
    id: 'ChangePasswordRequest',
    description: 'Password change of the current user.',
  });

export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;

export const profileSessionSchema = z
  .object({
    id: z.string().meta({ description: 'Session ID.' }),
    current: z.boolean().meta({
      description: 'True for the session this request was made with.',
    }),
    userAgent: z.string().nullable().meta({
      description: 'Browser User-Agent at sign in.',
    }),
    ipAddress: z.string().nullable().meta({
      description: 'IP address at sign in.',
    }),
    createdAt: z.iso.datetime().meta({ description: 'Sign in time.' }),
    updatedAt: z.iso.datetime().meta({
      description: 'Last time the session was refreshed.',
    }),
    expiresAt: z.iso.datetime().meta({ description: 'Expiration time.' }),
  })
  .meta({
    id: 'ProfileSession',
    description: 'Active session (signed in device) of the current user.',
  });

export const profileSessionListResponseSchema = z
  .array(profileSessionSchema)
  .meta({
    id: 'ProfileSessionList',
    description: 'Active sessions, the current one first, then newest first.',
  });

export type ProfileSessionDto = z.infer<typeof profileSessionSchema>;

export const revokeSessionsResponseSchema = z
  .object({
    revoked: z
      .number()
      .int()
      .meta({
        description: 'Number of ended sessions.',
        examples: [2],
      }),
  })
  .meta({
    id: 'RevokeSessionsResponse',
    description: 'Result of ending sessions.',
  });

export type RevokeSessionsResponseDto = z.infer<
  typeof revokeSessionsResponseSchema
>;
