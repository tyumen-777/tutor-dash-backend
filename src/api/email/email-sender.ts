import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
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
// Заметно больше таймаута запроса к Postbox (15 с)
const CLAIM_MS = 5 * 60_000;

type PendingEmail = {
  id: string;
  type: EmailType;
  invitationId: string | null;
  userId: string | null;
  secret: string | null;
  to: string;
  // Вместе с текущей попыткой
  attempts: number;
};

/**
 * Фоновая отправка очереди EmailMessage через Postbox. Письма
 * берутся по одному, и результат сохраняется сразу после отправки: сбой не
 * откатит отметки об уже отправленных. Несколько инстансов API не отправят
 * одно письмо дважды: строка забирается FOR UPDATE SKIP LOCKED и откладывается
 * на CLAIM_MS. Если процесс упал между отправкой и сохранением, письмо
 * повторится через это время, но не больше MAX_ATTEMPTS раз.
 */
@Injectable()
export class EmailSender implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(EmailSender.name);
  private readonly frontendOrigin: string;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;
  private stopping = false;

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

    // Ряды с нуля: иначе increase() не увидит первую неудачу после запуска
    // и оповещение «Письмо не доставлено» её пропустит
    for (const type of Object.values(EmailType)) {
      this.metrics.outboxSent.inc(
        { queue: 'email', type, result: 'failed' },
        0,
      );
    }

    if (!this.postbox.isEnabled) {
      this.logger.warn('Postbox is not configured: emails stay in the queue');
      return;
    }

    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  /**
   * Дожидается сообщения, которое отправляется прямо сейчас, чтобы сохранить
   * результат. PrismaService отключается от базы позже, в onApplicationShutdown.
   */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await this.current;
  }

  tick(): Promise<void> {
    this.current ??= this.run().finally(() => {
      this.current = undefined;
    });

    return this.current;
  }

  private async run(): Promise<void> {
    try {
      for (let i = 0; i < BATCH_SIZE && !this.stopping; i += 1) {
        const email = await this.claim();

        this.metrics.outboxLastTick.setToCurrentTime({ queue: 'email' });

        if (!email) {
          return;
        }

        await this.send(email);
      }
    } catch (error) {
      this.metrics.outboxTickErrors.inc({ queue: 'email' });
      this.logger.error('Failed to send emails', error);
    }
  }

  /**
   * Забирает следующее письмо: засчитывает попытку и откладывает строку,
   * чтобы её не взял другой инстанс, пока идёт отправка.
   */
  private async claim(): Promise<PendingEmail | undefined> {
    const now = new Date();
    const claimedUntil = new Date(now.getTime() + CLAIM_MS);
    const [email] = await this.prisma.$queryRaw<PendingEmail[]>`
      UPDATE "email_messages"
      SET "attempts" = "attempts" + 1, "sendAt" = ${claimedUntil}
      WHERE "id" = (
        SELECT "id"
        FROM "email_messages"
        WHERE "status" = 'PENDING' AND "sendAt" <= ${now}
        ORDER BY "sendAt"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "type", "invitationId", "userId", "secret", "to", "attempts"`;

    return email;
  }

  private async send(email: PendingEmail): Promise<void> {
    // Все попытки уже сделаны, но результат последней не сохранился
    if (email.attempts > MAX_ATTEMPTS) {
      await this.saveUnsent(email, {
        status: EmailStatus.FAILED,
        attempts: MAX_ATTEMPTS,
        secret: null,
      });
      this.countSend(email, 'failed');
      return;
    }

    const outgoing = await this.render(email);

    // Письмо больше не нужно: приглашение отозвано, ссылка сброса заменена
    // новой или истекла
    if (!outgoing) {
      await this.saveUnsent(email, {
        status: EmailStatus.CANCELED,
        secret: null,
      });
      this.countSend(email, 'canceled');
      return;
    }

    let messageId: string | undefined;

    try {
      messageId = await this.postbox.send(outgoing);
    } catch (error) {
      await this.handleSendError(email, toEmailSendError(error));
      return;
    }

    // Вне try: ошибка базы — не ошибка отправки, письмо уже ушло.
    // Без условия на статус: даже если письмо успели отменить, оно отправлено
    await this.prisma.emailMessage.updateMany({
      where: { id: email.id },
      data: {
        status: EmailStatus.SENT,
        sentAt: new Date(),
        providerMessageId: messageId ?? null,
        lastError: null,
        // Секрет ссылки больше не нужен
        secret: null,
      },
    });
    this.countSend(email, 'sent');
  }

  private async handleSendError(
    email: PendingEmail,
    error: EmailSendError,
  ): Promise<void> {
    const { attempts } = email;
    const failed = error.permanent || attempts >= MAX_ATTEMPTS;

    this.logger.warn(`Email ${email.id}: ${error.message}`);
    await this.saveUnsent(email, {
      status: failed ? EmailStatus.FAILED : EmailStatus.PENDING,
      ...(failed ? { secret: null } : {}),
      sendAt: new Date(Date.now() + retryDelayMs(attempts)),
      lastError: error.message.slice(0, 1000),
    });
    this.countSend(email, failed ? 'failed' : 'retry');
  }

  // Условие на PENDING: письмо, отменённое во время отправки, не должно
  // вернуться в очередь
  private async saveUnsent(
    email: PendingEmail,
    data: Prisma.EmailMessageUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.emailMessage.updateMany({
      where: { id: email.id, status: EmailStatus.PENDING },
      data,
    });
  }

  private countSend(email: PendingEmail, result: string): void {
    this.metrics.outboxSent.inc({ queue: 'email', type: email.type, result });
  }

  private async render(email: PendingEmail): Promise<OutgoingEmail | null> {
    const now = new Date();

    if (email.type === EmailType.PASSWORD_RESET) {
      if (!email.secret || !email.userId) {
        return null;
      }

      const token = await this.prisma.passwordResetToken.findUnique({
        where: { tokenHash: hashResetToken(email.secret) },
        select: { usedAt: true, expiresAt: true },
      });

      if (!token || token.usedAt || token.expiresAt <= now) {
        return null;
      }

      const user = await this.prisma.user.findUnique({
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
      ? await this.prisma.invitation.findUnique({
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
