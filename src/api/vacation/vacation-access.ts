import { ForbiddenException } from '@nestjs/common';

import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { getOrgMember, type OrgMemberSession } from '../auth/org-member.js';

// Каникулы всей школы касаются всех учеников, поэтому менеджеру недоступны
const SCHOOL_VACATION_ROLES = ['owner', 'admin'];

/** Каникулами ученика управляет и менеджер: его роль проверил OrgAccess. */
export async function assertCanManageVacation(
  prisma: PrismaService,
  organizationId: string,
  session: OrgMemberSession,
  studentId: string | null | undefined,
): Promise<void> {
  if (studentId) {
    return;
  }

  const member = await getOrgMember(prisma, organizationId, session);

  if (!member?.roles.some((role) => SCHOOL_VACATION_ROLES.includes(role))) {
    throw new ForbiddenException('Insufficient permissions');
  }
}
