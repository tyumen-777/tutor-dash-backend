import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { OrganizationSettingsResponseDto } from './dto/organization-settings-response.dto.js';
import type { StaffMemberResponseDto } from './dto/staff.dto.js';
import type { UpdateOrganizationDto } from './dto/update-organization.dto.js';

type OrganizationSession = {
  session: { activeOrganizationId?: string | null };
};

type MemberSession = OrganizationSession & { user: { id: string } };

const organizationSettingsSelect = {
  id: true,
  name: true,
  slug: true,
  timezone: true,
  currency: true,
  lowBalanceNotifyAt: true,
  notifyLessonCompleted: true,
} as const;

@Injectable()
export class OrganizationService {
  constructor(private readonly prisma: PrismaService) {}

  getOrganization(
    session: OrganizationSession,
  ): Promise<OrganizationSettingsResponseDto> {
    return this.prisma.organization.findUniqueOrThrow({
      where: { id: this.getOrganizationId(session) },
      select: organizationSettingsSelect,
    });
  }

  updateOrganization(
    session: OrganizationSession,
    dto: UpdateOrganizationDto,
  ): Promise<OrganizationSettingsResponseDto> {
    return this.prisma.organization.update({
      where: { id: this.getOrganizationId(session) },
      data: {
        name: dto.name,
        timezone: dto.timezone,
        lowBalanceNotifyAt: dto.lowBalanceNotifyAt,
        notifyLessonCompleted: dto.notifyLessonCompleted,
      },
      select: organizationSettingsSelect,
    });
  }

  async listMembers(session: MemberSession): Promise<StaffMemberResponseDto[]> {
    const members = await this.prisma.member.findMany({
      where: { organizationId: this.getOrganizationId(session) },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        role: true,
        createdAt: true,
        user: { select: { id: true, name: true, email: true } },
        teacherProfile: { select: { id: true, fullName: true } },
      },
    });

    return members.map((member) => ({
      id: member.id,
      userId: member.user.id,
      name: member.user.name,
      email: member.user.email,
      role: member.role,
      createdAt: member.createdAt.toISOString(),
      teacher: member.teacherProfile,
      isCurrentUser: member.user.id === session.user.id,
    }));
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
