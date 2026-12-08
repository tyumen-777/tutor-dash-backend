import { BadRequestException, NotFoundException } from '@nestjs/common';
import { hashPassword } from 'better-auth/crypto';
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { INVALID_CURRENT_PASSWORD, ProfileService } from './profile.service.js';

const session = { user: { id: 'user-1' }, session: { id: 'ses-current' } };

async function setup(password: string | null = 'old-password') {
  const hash = password ? await hashPassword(password) : null;
  const tx = {
    account: { update: vi.fn() },
    session: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
  };
  const prisma = {
    account: {
      findFirst: vi.fn().mockResolvedValue({ id: 'acc-1', password: hash }),
    },
    session: {
      findMany: vi.fn(),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  };
  const service = new ProfileService(prisma as unknown as PrismaService);

  return { service, prisma, tx };
}

describe('ProfileService', () => {
  it('rejects a wrong current password without touching the account', async () => {
    const { service, tx } = await setup();

    await expect(
      service.changePassword(session, {
        currentPassword: 'wrong-password',
        newPassword: 'new-password',
        revokeOtherSessions: true,
      }),
    ).rejects.toThrow(INVALID_CURRENT_PASSWORD);
    expect(tx.account.update).not.toHaveBeenCalled();
  });

  it('rejects users without a password account', async () => {
    const { service } = await setup(null);

    await expect(
      service.changePassword(session, {
        currentPassword: 'old-password',
        newPassword: 'new-password',
        revokeOtherSessions: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('stores a new hash and keeps the current session', async () => {
    const { service, tx } = await setup();

    const result = await service.changePassword(session, {
      currentPassword: 'old-password',
      newPassword: 'new-password',
      revokeOtherSessions: true,
    });

    expect(result).toEqual({ revoked: 2 });
    const { password } = tx.account.update.mock.calls[0][0].data;
    expect(password).toEqual(expect.any(String));
    expect(password).not.toBe('new-password');
    expect(tx.session.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', id: { not: 'ses-current' } },
    });
  });

  it('leaves other sessions when asked', async () => {
    const { service, tx } = await setup();

    await expect(
      service.changePassword(session, {
        currentPassword: 'old-password',
        newPassword: 'new-password',
        revokeOtherSessions: false,
      }),
    ).resolves.toEqual({ revoked: 0 });
    expect(tx.session.deleteMany).not.toHaveBeenCalled();
  });

  it('lists sessions current first and never returns tokens', async () => {
    const { service, prisma } = await setup();
    const at = new Date('2026-12-01T10:00:00.000Z');
    prisma.session.findMany.mockResolvedValue([
      {
        id: 'ses-new',
        userAgent: null,
        ipAddress: null,
        createdAt: at,
        updatedAt: at,
        expiresAt: at,
      },
      {
        id: 'ses-current',
        userAgent: 'UA',
        ipAddress: '1.1.1.1',
        createdAt: at,
        updatedAt: at,
        expiresAt: at,
      },
    ]);

    const sessions = await service.listSessions(session);

    expect(sessions.map((item) => [item.id, item.current])).toEqual([
      ['ses-current', true],
      ['ses-new', false],
    ]);
    expect(prisma.session.findMany.mock.calls[0][0].select).not.toHaveProperty(
      'token',
    );
  });

  it('does not end the current session or sessions of other users', async () => {
    const { service, prisma } = await setup();

    await expect(
      service.revokeSession(session, 'ses-current'),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.session.deleteMany.mockResolvedValue({ count: 0 });
    await expect(
      service.revokeSession(session, 'ses-foreign'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.session.deleteMany).toHaveBeenCalledWith({
      where: { id: 'ses-foreign', userId: 'user-1' },
    });
  });
});
