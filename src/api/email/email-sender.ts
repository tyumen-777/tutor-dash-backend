import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/index.js';
import { EmailStatus, EmailType } from '../../generated/prisma/enums.js';
import { MetricsService } from '../../infra/metrics/metrics.service.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import {
  hashResetToken,
  RESET_TOKEN_TTL_MINUTES,
} from '../password-reset/reset-token.js';
import { retryDelayMs } from '../shared/retry.js';
import {
  EmailSendError,
  type OutgoingEmail,
  PostboxClient,
  toEmailSendError,
} from './postbox-client.js';
import { renderInvitationEmail } from './templates/invitation.js';
import { renderPasswordResetEmail } from './templates/password-reset.js';

const TICK_MS = 5_000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 5;

type PendingEmail = {
  id: string;
  type: EmailType;
  invitationId: string | null;
  userId: string | null;
  secret: string | null;
  to: string;
  attempts: number;
};

type Tx = Pick<
  PrismaService,
  'emailMessage' | 'invitation' | 'passwordResetToken' | 'user'
>;

/**
 * Фоновая отправка очереди EmailMessage через Postbox. Несколько инстансов
 * API не отправят одно письмо дважды: строки забираются FOR UPDATE SKIP LOCKED.
 */
@Injectable()
export class EmailSender
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(EmailSender.name);
  private readonly frontendOrigin: string;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly postbox: PostboxClient,
    config: ConfigService<Env, true>,
    private readonly metrics: MetricsService,
  ) {
    this.frontendOrigin = config
      .get('FRONTEND_ORIGIN', { infer: true })
      .replace(/\/+$/, '');
  }

  onApplicationBootstrap(): void {
    this.metrics.outboxSenderEnabled.set(
      { queue: 'email' },
      this.postbox.isEnabled ? 1 : 0,
    );

    if (!this.postbox.isEnabled) {
      this.logger.warn('Postbox is not configured: emails stay in the queue');
      return;
    }

    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;

    try {
      await this.prisma.$transaction(
        async (tx) => {
          const batch = await tx.$queryRaw<PendingEmail[]>`
            SELECT "id", "type", "invitationId", "userId", "secret", "to", "attempts"
            FROM "email_messages"
            WHERE "status" = 'PENDING' AND "sendAt" <= ${new Date()}
            ORDER BY "sendAt"
            LIMIT ${BATCH_SIZE}
            FOR UPDATE SKIP LOCKED`;

          for (const email of batch) {
            await this.send(tx, email);
          }
        },
        { timeout: 120_000 },
      );
      this.metrics.outboxLastTick.setToCurrentTime({ queue: 'email' });
    } catch (error) {
      this.metrics.outboxTickErrors.inc({ queue: 'email' });
      this.logger.error('Failed to send emails', error);
    } finally {
      this.running = false;
    }
  }

  private async send(tx: Tx, email: PendingEmail): Promise<void> {
    const outgoing = await this.render(tx, email);

    // Письмо больше не нужно: приглашение отозвано, ссылка сброса заменена
    // новой или истекла
    if (!outgoing) {
      await tx.emailMessage.update({
        where: { id: email.id },
        data: { status: EmailStatus.CANCELED, secret: null },
      });
      this.countSend(email, 'canceled');
      return;
    }

    try {
      const messageId = await this.postbox.send(outgoing);

      await tx.emailMessage.update({
        where: { id: email.id },
        data: {
          status: EmailStatus.SENT,
          sentAt: new Date(),
          attempts: { increment: 1 },
          providerMessageId: messageId ?? null,
          lastError: null,
          // Секрет ссылки больше не нужен
          secret: null,
        },
      });
      this.countSend(email, 'sent');
    } catch (caught) {
      const error: EmailSendError = toEmailSendError(caught);
      const attempts = email.attempts + 1;
      const failed = error.permanent || attempts >= MAX_ATTEMPTS;

      this.logger.warn(`Email ${email.id}: ${error.message}`);
      await tx.emailMessage.update({
        where: { id: email.id },
        data: {
          status: failed ? EmailStatus.FAILED : EmailStatus.PENDING,
          attempts,
          ...(failed ? { secret: null } : {}),
          sendAt: new Date(Date.now() + retryDelayMs(attempts)),
          lastError: error.message.slice(0, 1000),
        },
      });
      this.countSend(email, failed ? 'failed' : 'retry');
    }
  }

  private countSend(email: PendingEmail, result: string): void {
    this.metrics.outboxSent.inc({ queue: 'email', type: email.type, result });
  }

  private async render(
    tx: Tx,
    email: PendingEmail,
  ): Promise<OutgoingEmail | null> {
    const now = new Date();

    if (email.type === EmailType.PASSWORD_RESET) {
      if (!email.secret || !email.userId) {
        return null;
      }

      const token = await tx.passwordResetToken.findUnique({
        where: { tokenHash: hashResetToken(email.secret) },
        select: { usedAt: true, expiresAt: true },
      });

      if (!token || token.usedAt || token.expiresAt <= now) {
        return null;
      }

      const user = await tx.user.findUnique({
        where: { id: email.userId },
        select: { name: true },
      });

      if (!user) {
        return null;
      }

      // Токен во фрагменте (#): браузер не отправляет его на сервер и в логи
      return renderPasswordResetEmail({
        to: email.to,
        name: user.name,
        url: `${this.frontendOrigin}/reset-password#${email.secret}`,
        validMinutes: RESET_TOKEN_TTL_MINUTES,
      });
    }

    const invitation = email.invitationId
      ? await tx.invitation.findUnique({
          where: { id: email.invitationId },
          include: {
            organization: { select: { name: true, timezone: true } },
            inviter: { select: { name: true } },
            teacher: { select: { fullName: true } },
          },
        })
      : null;

    if (
      !invitation ||
      invitation.status !== 'pending' ||
      invitation.expiresAt <= now
    ) {
      return null;
    }

    return renderInvitationEmail({
      to: email.to,
      schoolName: invitation.organization.name,
      inviterName: invitation.inviter.name,
      role: invitation.role,
      teacherName: invitation.teacher?.fullName ?? null,
      url: `${this.frontendOrigin}/invite/${invitation.id}`,
      expiresAt: invitation.expiresAt,
      timezone: invitation.organization.timezone,
    });
  }
}
