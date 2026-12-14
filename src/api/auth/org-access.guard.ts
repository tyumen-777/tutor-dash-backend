import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequireActiveOrg } from '@thallesp/nestjs-better-auth';

import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { loadOrgMember, type OrgMemberSession } from './org-member.js';

export const ORG_ACCESS_ROLES = 'ORG_ACCESS_ROLES';

/**
 * Доступ участникам активной школы с одной из ролей. Замена @OrgRoles из
 * nestjs-better-auth: тот на каждый запрос заново читает сессию и участника
 * через auth.api.getActiveMemberRole. Здесь участник читается один раз и
 * кладётся в сессию (session.orgMember), откуда его берут сервисы.
 *
 * Отсутствие активной школы по-прежнему проверяет глобальный AuthGuard
 * (@RequireActiveOrg), фронт опирается на его текст ошибки.
 */
export function OrgAccess(roles: readonly string[]) {
  return applyDecorators(
    RequireActiveOrg(),
    SetMetadata(ORG_ACCESS_ROLES, roles),
    UseGuards(OrgAccessGuard),
  );
}

@Injectable()
export class OrgAccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const roles = this.reflector.getAllAndOverride<string[] | undefined>(
      ORG_ACCESS_ROLES,
      [context.getHandler(), context.getClass()],
    );

    if (!roles?.length) {
      return true;
    }

    const request = context
      .switchToHttp()
      .getRequest<{ session?: OrgMemberSession | null }>();
    const session = request.session;

    // Глобальный AuthGuard уже отклонил запрос без сессии; это страховка
    if (!session) {
      throw new UnauthorizedException();
    }

    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new ForbiddenException('Active organization is required');
    }

    const member = await loadOrgMember(
      this.prisma,
      organizationId,
      session.user.id,
    );

    if (!member || !member.roles.some((role) => roles.includes(role))) {
      throw new ForbiddenException('Insufficient permissions');
    }

    session.orgMember = member;

    return true;
  }
}
