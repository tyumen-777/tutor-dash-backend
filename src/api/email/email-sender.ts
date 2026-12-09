import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/index.js';
import { EmailStatus } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { retryDelayMs } from '../shared/retry.js';
import {
  EmailSendError,
  PostboxClient,
  toEmailSendError,
} from './postbox-client.js';
import { renderInvitationEmail } from './templates/invitation.js';

const TICK_MS = 5_000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 5;

type PendingEmail = {
  id: string;
  invitationId: string | null;
  to: string;
  attempts: number;
};

type Tx = Pick<PrismaService, 'emailMessage' | 'invitation'>;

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
  ) {
    this.frontendOrigin = config
      .get('FRONTEND_ORIGIN', { infer: true })
      .replace(/\/+$/, '');
  }

  onApplicationBootstrap(): void {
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
            SELECT "id", "invitationId", "to", "attempts"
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
    } catch (error) {
      this.logger.error('Failed to send emails', error);
    } finally {
      this.running = false;
    }
  }

  private async send(tx: Tx, email: PendingEmail): Promise<void> {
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

    // Приглашение отозвано, принято или истекло — письмо больше не нужно
    if (
      !invitation ||
      invitation.status !== 'pending' ||
      invitation.expiresAt <= new Date()
    ) {
      await tx.emailMessage.update({
        where: { id: email.id },
        data: { status: EmailStatus.CANCELED },
      });
      return;
    }

    try {
      const messageId = await this.postbox.send(
        renderInvitationEmail({
          to: email.to,
          schoolName: invitation.organization.name,
          inviterName: invitation.inviter.name,
          role: invitation.role,
          teacherName: invitation.teacher?.fullName ?? null,
          url: `${this.frontendOrigin}/invite/${invitation.id}`,
          expiresAt: invitation.expiresAt,
          timezone: invitation.organization.timezone,
        }),
      );

      await tx.emailMessage.update({
        where: { id: email.id },
        data: {
          status: EmailStatus.SENT,
          sentAt: new Date(),
          attempts: { increment: 1 },
          providerMessageId: messageId ?? null,
          lastError: null,
        },
      });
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
          sendAt: new Date(Date.now() + retryDelayMs(attempts)),
          lastError: error.message.slice(0, 1000),
        },
      });
    }
  }
}
