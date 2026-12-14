import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { resolveTeacherScope } from '../shared/teacher-scope.js';
import { OrgAccessGuard } from './org-access.guard.js';
import type { OrgMemberSession } from './org-member.js';

type Member = {
  role: string;
  teacherProfile: { id: string; isActive: boolean } | null;
} | null;

function setup(roles: string[] | undefined, member: Member) {
  const findUnique = vi.fn().mockResolvedValue(member);
  const prisma = { member: { findUnique } } as unknown as PrismaService;
  const reflector = {
    getAllAndOverride: vi.fn().mockReturnValue(roles),
  } as unknown as Reflector;

  return { guard: new OrgAccessGuard(reflector, prisma), prisma, findUnique };
}

function contextFor(session: OrgMemberSession | null): ExecutionContext {
  return {
    getHandler: () => () => undefined,
    getClass: () => class {},
    switchToHttp: () => ({ getRequest: () => ({ session }) }),
  } as unknown as ExecutionContext;
}

function sessionIn(organizationId: string | null): OrgMemberSession {
  return {
    user: { id: 'user-1' },
    session: { activeOrganizationId: organizationId },
  };
}

describe('OrgAccessGuard', () => {
  it('allows a member with a required role and stores them in the session', async () => {
    const { guard, findUnique } = setup(['owner', 'admin'], {
      role: 'admin',
      teacherProfile: null,
    });
    const session = sessionIn('org-1');

    await expect(guard.canActivate(contextFor(session))).resolves.toBe(true);
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId_userId: { organizationId: 'org-1', userId: 'user-1' },
        },
      }),
    );
    expect(session.orgMember).toEqual({
      organizationId: 'org-1',
      roles: ['admin'],
      teacherProfile: null,
    });
  });

  it('accepts any of several comma-separated roles', async () => {
    const { guard } = setup(['teacher'], {
      role: 'manager, teacher',
      teacherProfile: { id: 't-1', isActive: true },
    });

    await expect(
      guard.canActivate(contextFor(sessionIn('org-1'))),
    ).resolves.toBe(true);
  });

  it('forbids a member without a required role', async () => {
    const { guard } = setup(['owner', 'admin'], {
      role: 'teacher',
      teacherProfile: { id: 't-1', isActive: true },
    });
    const session = sessionIn('org-1');

    await expect(guard.canActivate(contextFor(session))).rejects.toThrow(
      ForbiddenException,
    );
    expect(session.orgMember).toBeUndefined();
  });

  it('forbids a user who is not a member of the school', async () => {
    const { guard } = setup(['owner'], null);

    await expect(
      guard.canActivate(contextFor(sessionIn('org-1'))),
    ).rejects.toThrow(ForbiddenException);
  });

  it('requires an active organization', async () => {
    const { guard, findUnique } = setup(['owner'], {
      role: 'owner',
      teacherProfile: null,
    });

    await expect(
      guard.canActivate(contextFor(sessionIn(null))),
    ).rejects.toThrow('Active organization is required');
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('rejects a request without a session', async () => {
    const { guard } = setup(['owner'], null);

    await expect(guard.canActivate(contextFor(null))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('lets routes without roles through without a query', async () => {
    const { guard, findUnique } = setup(undefined, null);

    await expect(
      guard.canActivate(contextFor(sessionIn('org-1'))),
    ).resolves.toBe(true);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('lets services reuse the member without another query', async () => {
    const { guard, prisma, findUnique } = setup(['teacher'], {
      role: 'teacher',
      teacherProfile: { id: 't-1', isActive: true },
    });
    const session = sessionIn('org-1');

    await guard.canActivate(contextFor(session));

    await expect(
      resolveTeacherScope(prisma, 'org-1', session),
    ).resolves.toEqual({ teacherId: 't-1' });
    expect(findUnique).toHaveBeenCalledTimes(1);
  });
});
