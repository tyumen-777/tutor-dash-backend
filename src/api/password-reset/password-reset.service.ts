import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { hashPassword } from 'better-auth/crypto';

import { EmailStatus, EmailType } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type {
  ConfirmPasswordResetDto,
  RequestPasswordResetDto,
} from './dto/password-reset.dto.js';
import {
  generateResetToken,
  hashResetToken,
  INVALID_RESET_LINK,
  RESET_REQUEST_DAILY_LIMIT,
  RESET_REQUEST_INTERVAL_MS,
  RESET_TOKEN_TTL_MINUTES,
} from './reset-token.js';

const CREDENTIAL_PROVIDER = 'credential';
const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ставит в очередь письмо со ссылкой сброса. Ответ одинаковый, есть такой
   * пользователь или нет, чтобы по нему нельзя было проверять адреса.
   */
  async request(dto: RequestPasswordResetDto): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
      select: {
        id: true,
        email: true,
        accounts: {
          where: { providerId: CREDENTIAL_PROVIDER },
          select: { id: true },
        },
      },
    });

    if (!user || user.accounts.length === 0) {
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Параллельные запросы одного пользователя проверяют лимит по очереди
      await tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${user.id} FOR UPDATE`;

      const now = new Date();
      const recent = await tx.passwordResetToken.findMany({
        where: {
          userId: user.id,
          createdAt: { gt: new Date(now.getTime() - DAY_MS) },
        },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });

      if (
        recent.length >= RESET_REQUEST_DAILY_LIMIT ||
        (recent[0] &&
          now.getTime() - recent[0].createdAt.getTime() <
            RESET_REQUEST_INTERVAL_MS)
      ) {
        this.logger.warn(`Password reset rate limit for user ${user.id}`);
        return;
      }

      // Работает только последняя ссылка
      await tx.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: now },
      });
      await tx.emailMessage.updateMany({
        where: {
          userId: user.id,
          type: EmailType.PASSWORD_RESET,
          status: EmailStatus.PENDING,
        },
        data: { status: EmailStatus.CANCELED, secret: null },
      });

      const token = generateResetToken();

      await tx.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash: hashResetToken(token),
          expiresAt: new Date(
            now.getTime() + RESET_TOKEN_TTL_MINUTES * 60 * 1000,
          ),
          createdAt: now,
        },
      });
      await tx.emailMessage.create({
        data: {
          type: EmailType.PASSWORD_RESET,
          userId: user.id,
          to: user.email,
          secret: token,
          createdAt: now,
          sendAt: now,
        },
      });
    });
  }

  /**
   * Задаёт новый пароль по ссылке из письма и завершает все сессии.
   */
  async confirm(dto: ConfirmPasswordResetDto): Promise<void> {
    const passwordHash = await hashPassword(dto.password);
    const tokenHash = hashResetToken(dto.token);

    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const token = await tx.passwordResetToken.findUnique({
        where: { tokenHash },
        select: { id: true, userId: true, usedAt: true, expiresAt: true },
      });

      if (!token || token.usedAt || token.expiresAt <= now) {
        throw new BadRequestException(INVALID_RESET_LINK);
      }

      // Условие по usedAt: одну ссылку нельзя использовать дважды
      const { count } = await tx.passwordResetToken.updateMany({
        where: { id: token.id, usedAt: null },
        data: { usedAt: now },
      });

      if (count === 0) {
        throw new BadRequestException(INVALID_RESET_LINK);
      }

      const { count: updated } = await tx.account.updateMany({
        where: { userId: token.userId, providerId: CREDENTIAL_PROVIDER },
        data: { password: passwordHash, updatedAt: now },
      });

      if (updated === 0) {
        throw new BadRequestException(INVALID_RESET_LINK);
      }

      await tx.passwordResetToken.updateMany({
        where: { userId: token.userId, usedAt: null },
        data: { usedAt: now },
      });
      // Ссылка пришла на эту почту — значит, адрес подтверждён
      await tx.user.update({
        where: { id: token.userId },
        data: { emailVerified: true },
      });
      // Кто знал старый пароль, теряет доступ на всех устройствах
      await tx.session.deleteMany({ where: { userId: token.userId } });
    });
  }
}
