import { randomUUID } from 'node:crypto';

import { OrganizationService } from '../../src/api/organization/organization.service.js';
import type { PrismaService } from '../../src/infra/prisma/prisma.service.js';
import {
  createSchool,
  createTeacher,
  type Session,
  useDatabase,
} from './harness.js';

const DAY = 24 * 60 * 60 * 1000;

/** Сотрудник школы с открытой сессией в ней. */
async function addMember(
  prisma: PrismaService,
  organizationId: string,
  role: string,
) {
  const id = randomUUID();
  const email = `${role.replace(',', '-')}-${id}@example.test`;

  await prisma.user.create({ data: { id, name: 'Сотрудник', email } });
  const member = await prisma.member.create({
    data: { id: randomUUID(), organizationId, userId: id, role },
  });
  await prisma.session.create({
    data: {
      id: randomUUID(),
      token: randomUUID(),
      userId: id,
      expiresAt: new Date(Date.now() + DAY),
      activeOrganizationId: organizationId,
    },
  });
  const session: Session = {
    user: { id },
    session: { activeOrganizationId: organizationId },
  };

  return { member, email, userId: id, session };
}

describe('Удаление сотрудников (реальная база)', () => {
  const { prisma } = useDatabase();
  const service = new OrganizationService(prisma);

  it('закрывает доступ в школу, но сохраняет учётную запись', async () => {
    const { session, organization } = await createSchool(prisma);
    const manager = await addMember(prisma, organization.id, 'manager');

    await service.removeMember(session, manager.member.id);

    expect(
      (await service.listMembers(session)).map(({ role }) => role),
    ).toEqual(['owner']);
    expect(await prisma.user.count({ where: { id: manager.userId } })).toBe(1);
    expect(
      await prisma.session.findFirstOrThrow({
        where: { userId: manager.userId },
      }),
    ).toMatchObject({ activeOrganizationId: null });
    await expect(
      service.removeMember(session, manager.member.id),
    ).rejects.toThrow('Member not found');
  });

  it('не трогает доступ сотрудника в другую школу', async () => {
    const first = await createSchool(prisma);
    const second = await createSchool(prisma);
    const manager = await addMember(prisma, first.organization.id, 'manager');
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: second.organization.id,
        userId: manager.userId,
        role: 'manager',
      },
    });
    await prisma.session.updateMany({
      where: { userId: manager.userId },
      data: { activeOrganizationId: second.organization.id },
    });

    await service.removeMember(first.session, manager.member.id);

    expect(
      await prisma.member.findMany({
        where: { userId: manager.userId },
        select: { organizationId: true },
      }),
    ).toEqual([{ organizationId: second.organization.id }]);
    expect(
      await prisma.session.findFirstOrThrow({
        where: { userId: manager.userId },
      }),
    ).toMatchObject({ activeOrganizationId: second.organization.id });
  });

  it('оставляет карточку преподавателя и отменяет его приглашения', async () => {
    const { session, organization, user } = await createSchool(prisma);
    const admin = await addMember(prisma, organization.id, 'admin,teacher');
    const teacher = await createTeacher(prisma, organization.id);
    await prisma.teacher.update({
      where: { id: teacher.id },
      data: { memberId: admin.member.id },
    });
    const invitation = await prisma.invitation.create({
      data: {
        id: randomUUID(),
        organizationId: organization.id,
        email: admin.email,
        role: 'manager',
        expiresAt: new Date(Date.now() + DAY),
        inviterId: user.id,
      },
    });

    await service.removeMember(session, admin.member.id);

    expect(
      await prisma.teacher.findUniqueOrThrow({ where: { id: teacher.id } }),
    ).toMatchObject({ memberId: null, isActive: true });
    expect(
      await prisma.invitation.findUniqueOrThrow({
        where: { id: invitation.id },
      }),
    ).toMatchObject({ status: 'canceled' });
  });

  it('нельзя удалить себя и сотрудника чужой школы', async () => {
    const own = await createSchool(prisma);
    const other = await createSchool(prisma);
    const [self] = await service.listMembers(own.session);
    const [foreign] = await service.listMembers(other.session);

    await expect(service.removeMember(own.session, self.id)).rejects.toThrow(
      'You cannot remove yourself',
    );
    await expect(service.removeMember(own.session, foreign.id)).rejects.toThrow(
      'Member not found',
    );
    expect(await prisma.member.count()).toBe(2);
  });

  it('админ удаляет админа, но не владельца; владелец — другого владельца', async () => {
    const { session, organization } = await createSchool(prisma);
    const admin = await addMember(prisma, organization.id, 'admin');
    const secondAdmin = await addMember(prisma, organization.id, 'admin');
    const secondOwner = await addMember(prisma, organization.id, 'owner');

    await service.removeMember(admin.session, secondAdmin.member.id);
    await expect(
      service.removeMember(admin.session, secondOwner.member.id),
    ).rejects.toThrow('Only an owner can remove an owner');
    await service.removeMember(session, secondOwner.member.id);

    expect(await prisma.member.count()).toBe(2);
  });

  it('два владельца не могут одновременно удалить друг друга', async () => {
    const { session, organization } = await createSchool(prisma);
    const [first] = await service.listMembers(session);
    const second = await addMember(prisma, organization.id, 'owner');

    const results = await Promise.allSettled([
      service.removeMember(session, second.member.id),
      service.removeMember(second.session, first.id),
    ]);

    expect(results.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(await prisma.member.count({ where: { role: 'owner' } })).toBe(1);
  });
});
