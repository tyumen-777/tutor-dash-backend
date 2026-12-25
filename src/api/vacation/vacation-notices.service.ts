import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { Vacation } from '../../generated/prisma/client.js';
import { NotificationType } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { OrgMemberSession } from '../auth/org-member.js';
import { schoolToday } from '../dashboard/school-date.js';
import { lockOrganization } from '../shared/period-lock.js';
import { TelegramApi } from '../telegram/telegram-api.js';
import { buildVacationNotices } from '../telegram/vacation-notice.js';
import type {
  VacationNoticePreviewResponseDto,
  VacationNoticeSentResponseDto,
} from './dto/vacation.dto.js';
import { assertCanManageVacation } from './vacation-access.js';

const toDay = (date: Date) => date.toISOString().slice(0, 10);

/** Сообщение ученикам о каникулах. Уходит только по кнопке. */
@Injectable()
export class VacationNoticesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramApi,
  ) {}

  async previewNotice(
    session: OrgMemberSession,
    id: string,
  ): Promise<VacationNoticePreviewResponseDto> {
    const vacation = await this.findVacation(session, id);
    const notices = await buildVacationNotices(this.prisma, {
      organizationId: vacation.organizationId,
      studentId: vacation.studentId,
      day: toDay(vacation.dateFrom),
    });
    const recipients = notices.filter(({ newChatIds }) => newChatIds.length);

    return {
      botEnabled: this.telegram.isEnabled,
      recipientsCount: recipients.length,
      alreadySentCount: notices.filter(
        ({ chatIds, newChatIds }) => chatIds.length && !newChatIds.length,
      ).length,
      exampleText: recipients[0]?.text ?? null,
      withoutTelegram: notices
        .filter(({ chatIds }) => !chatIds.length)
        .map(({ studentId, studentName }) => ({
          id: studentId,
          name: studentName,
        })),
    };
  }

  async sendNotice(
    session: OrgMemberSession,
    id: string,
  ): Promise<VacationNoticeSentResponseDto> {
    const { organizationId } = await this.findVacation(session, id);

    if (!this.telegram.isEnabled) {
      throw new ServiceUnavailableException('Telegram bot is not configured');
    }

    const recipientsCount = await this.prisma.$transaction(async (tx) => {
      // Второе нажатие дождётся первого и увидит его сообщения
      const timezone = await lockOrganization(tx, organizationId, 'schedule');
      const vacation = await tx.vacation.findFirst({
        where: { id, organizationId },
      });

      if (!vacation) {
        throw new NotFoundException('Vacation not found');
      }

      if (toDay(vacation.dateTo) < schoolToday(timezone)) {
        throw new ConflictException('Vacation has already ended');
      }

      const notices = await buildVacationNotices(tx, {
        organizationId,
        studentId: vacation.studentId,
        day: toDay(vacation.dateFrom),
      });
      const recipients = notices.filter(({ newChatIds }) => newChatIds.length);

      await tx.notification.createMany({
        data: recipients.flatMap(({ studentId, text, newChatIds }) =>
          newChatIds.map((chatId) => ({
            organizationId,
            studentId,
            chatId,
            type: NotificationType.VACATION,
            text,
          })),
        ),
      });

      return recipients.length;
    });

    return { recipientsCount };
  }

  private async findVacation(
    session: OrgMemberSession,
    id: string,
  ): Promise<Vacation> {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new ForbiddenException('Active organization is required');
    }

    const vacation = await this.prisma.vacation.findFirst({
      where: { id, organizationId },
    });

    if (!vacation) {
      throw new NotFoundException('Vacation not found');
    }

    await assertCanManageVacation(
      this.prisma,
      organizationId,
      session,
      vacation.studentId,
    );

    return vacation;
  }
}
