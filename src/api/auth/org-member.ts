import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { parseMemberRoles } from '../teacher/teacher-access.js';

/** Участник активной школы: роли и привязанная карточка преподавателя. */
export type OrgMember = {
  organizationId: string;
  roles: string[];
  teacherProfile: { id: string; isActive: boolean } | null;
};

/**
 * Сессия, в которую OrgAccessGuard кладёт участника школы. Без guard'а
 * (интеграционные тесты, фоновые задачи) поля orgMember нет.
 */
export type OrgMemberSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
  orgMember?: OrgMember;
};

/** Загружает участника школы одним запросом; null — не участник. */
export async function loadOrgMember(
  prisma: PrismaService,
  organizationId: string,
  userId: string,
): Promise<OrgMember | null> {
  const member = await prisma.member.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: {
      role: true,
      teacherProfile: { select: { id: true, isActive: true } },
    },
  });

  if (!member) {
    return null;
  }

  return {
    organizationId,
    roles: parseMemberRoles(member.role),
    teacherProfile: member.teacherProfile,
  };
}

/**
 * Участник школы для текущего запроса: берётся из сессии, если его уже
 * загрузил OrgAccessGuard, иначе читается из БД.
 */
export async function getOrgMember(
  prisma: PrismaService,
  organizationId: string,
  session: OrgMemberSession,
): Promise<OrgMember | null> {
  if (session.orgMember?.organizationId === organizationId) {
    return session.orgMember;
  }

  return loadOrgMember(prisma, organizationId, session.user.id);
}
