import type { ConfigService } from '@nestjs/config';

import type { Env } from '../../src/config/index.js';
import { MetricsService } from '../../src/infra/metrics/metrics.service.js';
import { EmailSender } from '../../src/api/email/email-sender.js';
import type { PostboxClient } from '../../src/api/email/postbox-client.js';
import { OrganizationInvitationsService } from '../../src/api/organization/organization-invitations.service.js';
import { TeacherAccessService } from '../../src/api/teacher/teacher-access.service.js';
import {
  createSchool,
  createTeacher,
  createTestAuth,
  useDatabase,
} from './harness.js';

const MINUTE = 60 * 1000;

describe('Письма с приглашениями (реальная база)', () => {
  const { prisma } = useDatabase();
  const invitations = new OrganizationInvitationsService(
    prisma,
    createTestAuth(prisma),
  );
  const teacherAccess = new TeacherAccessService(prisma);

  function emailsOf(invitationId: string) {
    return prisma.emailMessage.findMany({
      where: { invitationId },
      orderBy: { createdAt: 'asc' },
      select: { status: true, to: true },
    });
  }

  function owner(session: Awaited<ReturnType<typeof createSchool>>['session']) {
    return {
      ...session,
      user: { ...session.user, email: 'owner@example.test' },
    };
  }

  it('приглашение сотрудника ставит письмо в очередь, отзыв его отменяет', async () => {
    const { session } = await createSchool(prisma);
    const invitation = await invitations.createInvitation(owner(session), {
      email: 'admin@example.test',
      role: 'admin',
    });

    expect(await emailsOf(invitation.id)).toEqual([
      { status: 'PENDING', to: 'admin@example.test' },
    ]);
    expect(await invitations.listInvitations(session)).toEqual([
      expect.objectContaining({
        id: invitation.id,
        delivery: { status: 'PENDING', sentAt: null },
      }),
    ]);

    await invitations.revokeInvitation(session, invitation.id);

    expect(await emailsOf(invitation.id)).toEqual([
      { status: 'CANCELED', to: 'admin@example.test' },
    ]);
  });

  it('повторная отправка — не чаще раза в минуту и 5 раз в сутки', async () => {
    const { session } = await createSchool(prisma);
    const invitation = await invitations.createInvitation(owner(session), {
      email: 'manager@example.test',
      role: 'manager',
    });

    await expect(
      invitations.resendInvitation(session, invitation.id),
    ).rejects.toThrow('Too many emails');

    for (let i = 0; i < 4; i++) {
      vi.setSystemTime(Date.now() + 2 * MINUTE);
      await invitations.resendInvitation(session, invitation.id);
    }

    const emails = await emailsOf(invitation.id);
    expect(emails).toHaveLength(5);
    // Ждущее в очереди письмо заменяется новым
    expect(emails.filter((email) => email.status === 'PENDING')).toHaveLength(
      1,
    );

    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await expect(
      invitations.resendInvitation(session, invitation.id),
    ).rejects.toThrow('Too many emails');
  });

  it('приглашение учителя: письмо, замена при повторном приглашении, отмена при закрытии доступа', async () => {
    const { session, organization } = await createSchool(prisma);
    const teacher = await createTeacher(prisma, organization.id);

    const first = await teacherAccess.invite(session, teacher.id, {
      email: 'teacher@example.test',
    });
    expect(first.invitation?.delivery).toEqual({
      status: 'PENDING',
      sentAt: null,
    });

    const second = await teacherAccess.invite(session, teacher.id, {
      email: 'teacher2@example.test',
    });
    expect(await emailsOf(first.invitation!.id)).toEqual([
      { status: 'CANCELED', to: 'teacher@example.test' },
    ]);
    expect(await emailsOf(second.invitation!.id)).toEqual([
      { status: 'PENDING', to: 'teacher2@example.test' },
    ]);

    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await teacherAccess.resend(session, teacher.id);
    await teacherAccess.revoke(session, teacher.id);

    const statuses = (await emailsOf(second.invitation!.id)).map(
      (email) => email.status,
    );
    expect(statuses).toEqual(['CANCELED', 'CANCELED']);
    await expect(teacherAccess.resend(session, teacher.id)).rejects.toThrow(
      'No pending invitation',
    );
  });

  it('воркер отправляет письмо из очереди и отмечает его отправленным', async () => {
    const { session } = await createSchool(prisma);
    const invitation = await invitations.createInvitation(owner(session), {
      email: 'accountant@example.test',
      role: 'accountant',
    });
    const send = vi.fn().mockResolvedValue('postbox-message-id');
    const sender = new EmailSender(
      prisma,
      { isEnabled: true, send } as unknown as PostboxClient,
      {
        get: () => 'https://edudash.test',
      } as unknown as ConfigService<Env, true>,
      new MetricsService(),
    );

    await sender.tick();

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'accountant@example.test',
        subject: 'Приглашение в «Тестовая школа» на EduDash',
        text: expect.stringContaining(
          `https://edudash.test/invite/${invitation.id}`,
        ),
      }),
    );
    expect(await invitations.listInvitations(session)).toEqual([
      expect.objectContaining({
        delivery: { status: 'SENT', sentAt: expect.any(String) },
      }),
    ]);
  });
});
