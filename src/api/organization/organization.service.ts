import { BadRequestException, Injectable } from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { SUPPORTED_LESSON_DURATIONS } from '../shared/lesson-duration.js';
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
  lessonDurations: true,
  defaultLessonDuration: true,
  missedLessonPayNumerator: true,
  missedLessonPayDenominator: true,
} as const;

@Injectable()
export class OrganizationService {
  constructor(private readonly prisma: PrismaService) {}

  async getOrganization(
    session: OrganizationSession,
  ): Promise<OrganizationSettingsResponseDto> {
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: this.getOrganizationId(session) },
      select: organizationSettingsSelect,
    });

    return this.toSettingsResponse(organization);
  }

  async updateOrganization(
    session: OrganizationSession,
    dto: UpdateOrganizationDto,
  ): Promise<OrganizationSettingsResponseDto> {
    const organizationId = this.getOrganizationId(session);

    const organization = await this.prisma.$transaction(async (tx) => {
      // Список и длительность по умолчанию проверяются вместе: можно прислать
      // только одно из полей, второе берётся из текущих настроек
      if (
        dto.lessonDurations !== undefined ||
        dto.defaultLessonDuration !== undefined
      ) {
        const current = await tx.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: { lessonDurations: true, defaultLessonDuration: true },
        });
        const durations = dto.lessonDurations ?? current.lessonDurations;
        const defaultDuration =
          dto.defaultLessonDuration ?? current.defaultLessonDuration;

        if (!durations.includes(defaultDuration)) {
          throw new BadRequestException(
            'defaultLessonDuration must be one of lessonDurations',
          );
        }
      }

      return tx.organization.update({
        where: { id: organizationId },
        data: {
          name: dto.name,
          timezone: dto.timezone,
          lowBalanceNotifyAt: dto.lowBalanceNotifyAt,
          notifyLessonCompleted: dto.notifyLessonCompleted,
          lessonDurations: dto.lessonDurations,
          defaultLessonDuration: dto.defaultLessonDuration,
          missedLessonPayNumerator: dto.missedLessonPayShare?.numerator,
          missedLessonPayDenominator: dto.missedLessonPayShare?.denominator,
        },
        select: organizationSettingsSelect,
      });
    });

    return this.toSettingsResponse(organization);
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

  private toSettingsResponse(
    organization: Prisma.organizationGetPayload<{
      select: typeof organizationSettingsSelect;
    }>,
  ): OrganizationSettingsResponseDto {
    const {
      missedLessonPayNumerator,
      missedLessonPayDenominator,
      ...settings
    } = organization;

    return {
      ...settings,
      missedLessonPayShare: {
        numerator: missedLessonPayNumerator,
        denominator: missedLessonPayDenominator,
      },
      supportedLessonDurations: [...SUPPORTED_LESSON_DURATIONS],
    };
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
