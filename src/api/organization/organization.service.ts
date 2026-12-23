import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { cancelInvitationEmails } from '../email/email-outbox.js';
import { SUPPORTED_LESSON_DURATIONS } from '../shared/lesson-duration.js';
import { SUPPORTED_LESSON_REMINDERS } from '../shared/lesson-reminder.js';
import { lockOrganization } from '../shared/period-lock.js';
import { parseMemberRoles } from '../teacher/teacher-access.js';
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
  lessonReminderMinutes: true,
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
          lessonReminderMinutes: dto.lessonReminderMinutes,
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

  /**
   * Закрывает сотруднику доступ в школу. Учётная запись и всё, что он внёс
   * (оплаты, расходы, история), остаются; карточка преподавателя тоже, только
   * без входа в кабинет.
   */
  async removeMember(session: MemberSession, id: string): Promise<void> {
    const organizationId = this.getOrganizationId(session);

    await this.prisma.$transaction(async (tx) => {
      // Удаления в одной школе идут по очереди: иначе два владельца могли бы
      // одновременно удалить друг друга и оставить школу без владельца
      await lockOrganization(tx, organizationId, 'update');

      const actor = await tx.member.findUnique({
        where: {
          organizationId_userId: { organizationId, userId: session.user.id },
        },
        select: { role: true },
      });
      const member = await tx.member.findFirst({
        where: { id, organizationId },
        select: {
          id: true,
          userId: true,
          role: true,
          user: { select: { email: true } },
        },
      });

      // Guard проверял права до блокировки: за это время могли удалить и нас
      const actorRoles = actor ? parseMemberRoles(actor.role) : [];

      if (!actorRoles.some((role) => role === 'owner' || role === 'admin')) {
        throw new ForbiddenException('Insufficient permissions');
      }

      if (!member) {
        throw new NotFoundException('Member not found');
      }

      // Заодно в школе всегда остаётся владелец: удалить владельца может
      // только другой владелец
      if (member.userId === session.user.id) {
        throw new ConflictException('You cannot remove yourself');
      }

      if (
        parseMemberRoles(member.role).includes('owner') &&
        !actorRoles.includes('owner')
      ) {
        throw new ForbiddenException('Only an owner can remove an owner');
      }

      // По оставшемуся приглашению (например, в кабинет преподавателя)
      // удалённый сотрудник вернулся бы в школу сам
      const pendingInvitations = {
        organizationId,
        email: member.user.email,
        status: 'pending',
      };
      await cancelInvitationEmails(tx, pendingInvitations);
      await tx.invitation.updateMany({
        where: pendingInvitations,
        data: { status: 'canceled' },
      });

      // Teacher.memberId обнулится по onDelete: SetNull
      await tx.member.delete({ where: { id: member.id } });
      // Без этого открытые сессии продолжат указывать на школу
      await tx.session.updateMany({
        where: { userId: member.userId, activeOrganizationId: organizationId },
        data: { activeOrganizationId: null },
      });
    });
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
      supportedLessonReminders: [...SUPPORTED_LESSON_REMINDERS],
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
