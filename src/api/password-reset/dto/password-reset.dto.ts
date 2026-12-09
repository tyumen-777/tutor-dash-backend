import { z } from 'zod';

import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '../../profile/dto/profile.dto.js';

export const requestPasswordResetSchema = z
  .object({
    email: z
      .string()
      .trim()
      .toLowerCase()
      .pipe(
        z.email().meta({
          description: 'Email the account was registered with.',
          examples: ['owner@example.com'],
        }),
      ),
  })
  .strict()
  .meta({
    id: 'RequestPasswordResetRequest',
    description: 'Request a password reset link by email.',
  });

export type RequestPasswordResetDto = z.infer<
  typeof requestPasswordResetSchema
>;

export const confirmPasswordResetSchema = z
  .object({
    token: z.string().min(16).max(256).meta({
      description: 'Token from the reset link.',
    }),
    password: z
      .string()
      .min(PASSWORD_MIN_LENGTH)
      .max(PASSWORD_MAX_LENGTH)
      .meta({ description: 'New password, 8–128 characters.' }),
  })
  .strict()
  .meta({
    id: 'ConfirmPasswordResetRequest',
    description: 'Set a new password using the reset link.',
  });

export type ConfirmPasswordResetDto = z.infer<
  typeof confirmPasswordResetSchema
>;
