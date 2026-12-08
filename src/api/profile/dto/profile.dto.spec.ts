import { describe, expect, it } from 'vitest';

import { changePasswordSchema, updateProfileSchema } from './profile.dto.js';

describe('profile DTOs', () => {
  it('trims the name and rejects an empty one', () => {
    expect(updateProfileSchema.parse({ name: '  Анна  ' })).toEqual({
      name: 'Анна',
    });
    expect(updateProfileSchema.safeParse({ name: '   ' }).success).toBe(false);
  });

  it('does not accept email changes', () => {
    expect(
      updateProfileSchema.safeParse({ name: 'Анна', email: 'a@b.test' })
        .success,
    ).toBe(false);
  });

  it('revokes other sessions by default', () => {
    expect(
      changePasswordSchema.parse({
        currentPassword: 'old-password',
        newPassword: 'new-password',
      }),
    ).toEqual({
      currentPassword: 'old-password',
      newPassword: 'new-password',
      revokeOtherSessions: true,
    });
  });

  it('requires at least 8 characters and a different password', () => {
    expect(
      changePasswordSchema.safeParse({
        currentPassword: 'old-password',
        newPassword: 'short',
      }).success,
    ).toBe(false);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: 'same-password',
        newPassword: 'same-password',
      }).success,
    ).toBe(false);
  });
});
