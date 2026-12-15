import type { Request, Response } from 'express';

import { OrganizationInvitationsService } from '../../src/api/organization/organization-invitations.service.js';
import { OrganizationService } from '../../src/api/organization/organization.service.js';
import {
  createSchool,
  createTeacher,
  createTestAuth,
  useDatabase,
} from './harness.js';

const DAY = 24 * 60 * 60 * 1000;

function anonymousRequest(): Request {
  return { headers: {}, ip: '127.0.0.1' } as unknown as Request;
}

function fakeResponse(): Response {
  return { append: vi.fn() } as unknown as Response;
}

describe('Приглашения сотрудников (реальная база)', () => {
  const { prisma } = useDatabase();
  const invitations = new OrganizationInvitationsService(
    prisma,
    createTestAuth(prisma),
  );
  const organization = new OrganizationService(prisma);

  it('новый пользователь принимает приглашение и становится админом', async () => {
    const { session, organization: school } = await createSchool(prisma);
    const invitation = await invitations.createInvitation(
      { ...session, user: { ...session.user, email: 'owner@example.test' } },
      { email: 'admin@example.test', role: 'admin' },
    );

    expect(await invitations.listInvitations(session)).toEqual([
      expect.objectContaining({
        id: invitation.id,
        email: 'admin@example.test',
        role: 'admin',
        expired: false,
      }),
    ]);

    // Часы в тестах стоят: без сдвига createdAt владельца и админа совпадут,
    // а порядок равных значений Postgres не гарантирует
    vi.setSystemTime(Date.now() + 60_000);
    await invitations.acceptInvitation(
      invitation.id,
      { name: 'Админ', password: 'password123' },
      anonymousRequest(),
      fakeResponse(),
    );

    const members = await organization.listMembers(session);
    expect(members.map((member) => [member.email, member.role])).toEqual([
      [expect.stringMatching(/^owner-/), 'owner'],
      ['admin@example.test', 'admin'],
    ]);
    expect(members[0].isCurrentUser).toBe(true);
    expect(members[1].isCurrentUser).toBe(false);
    expect(await invitations.listInvitations(session)).toEqual([]);

    const member = await prisma.member.findFirstOrThrow({
      where: {
        organizationId: school.id,
        user: { email: 'admin@example.test' },
      },
    });
    expect(member.role).toBe('admin');
  });

  it('по отозванной ссылке войти нельзя', async () => {
    const { session } = await createSchool(prisma);
    const invitation = await invitations.createInvitation(
      { ...session, user: { ...session.user, email: 'owner@example.test' } },
      { email: 'manager@example.test', role: 'manager' },
    );

    await invitations.revokeInvitation(session, invitation.id);

    expect(await invitations.listInvitations(session)).toEqual([]);
    await expect(
      invitations.acceptInvitation(
        invitation.id,
        { name: 'Менеджер', password: 'password123' },
        anonymousRequest(),
        fakeResponse(),
      ),
    ).rejects.toThrow('Invitation is not pending');
    await expect(
      invitations.revokeInvitation(session, invitation.id),
    ).rejects.toThrow('Invitation is not pending');
    expect(
      await prisma.user.count({ where: { email: 'manager@example.test' } }),
    ).toBe(0);
  });

  it('просроченное приглашение видно в списке и заменяется новым', async () => {
    const { session } = await createSchool(prisma);
    const owner = {
      ...session,
      user: { ...session.user, email: 'owner@example.test' },
    };
    const first = await invitations.createInvitation(owner, {
      email: 'accountant@example.test',
      role: 'accountant',
    });

    await expect(
      invitations.createInvitation(owner, {
        email: 'accountant@example.test',
        role: 'accountant',
      }),
    ).rejects.toThrow('Pending invitation already exists');

    vi.setSystemTime(Date.now() + 8 * DAY);

    expect(await invitations.listInvitations(session)).toEqual([
      expect.objectContaining({ id: first.id, expired: true }),
    ]);

    const second = await invitations.createInvitation(owner, {
      email: 'accountant@example.test',
      role: 'accountant',
    });

    expect(await invitations.listInvitations(session)).toEqual([
      expect.objectContaining({ id: second.id, expired: false }),
    ]);
  });

  it('приглашения в кабинет преподавателя не показываются и не отзываются здесь', async () => {
    const { session, organization: school, user } = await createSchool(prisma);
    const teacher = await createTeacher(prisma, school.id);
    const teacherInvitation = await prisma.invitation.create({
      data: {
        id: crypto.randomUUID(),
        organizationId: school.id,
        email: 'teacher@example.test',
        role: 'teacher',
        expiresAt: new Date(Date.now() + DAY),
        inviterId: user.id,
        teacherId: teacher.id,
      },
    });

    expect(await invitations.listInvitations(session)).toEqual([]);
    await expect(
      invitations.revokeInvitation(session, teacherInvitation.id),
    ).rejects.toThrow(
      'Teacher invitations are revoked from the teacher profile',
    );
  });

  it('приглашение чужой школы не найти', async () => {
    const own = await createSchool(prisma);
    const other = await createSchool(prisma);
    const invitation = await invitations.createInvitation(
      {
        ...other.session,
        user: { ...other.session.user, email: 'x@example.test' },
      },
      { email: 'admin@example.test', role: 'admin' },
    );

    await expect(
      invitations.revokeInvitation(own.session, invitation.id),
    ).rejects.toThrow('Invitation not found');
    expect(await invitations.listInvitations(own.session)).toEqual([]);
  });
});
