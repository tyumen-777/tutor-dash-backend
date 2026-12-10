import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import {
  NotificationStatus,
  type NotificationType,
} from '../../generated/prisma/enums.js';
import { MetricsService } from '../../infra/metrics/metrics.service.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { retryDelayMs } from '../shared/retry.js';
import { TelegramApi, TelegramApiError } from './telegram-api.js';

const TICK_MS = 5_000;
const BATCH_SIZE = 25;
// Telegram: не больше ~30 сообщений в секунду на бота
const SEND_INTERVAL_MS = 50;
const MAX_ATTEMPTS = 5;

type PendingNotification = {
  id: string;
  chatId: bigint;
  type: NotificationType;
  text: string;
  attempts: number;
};

/**
 * Фоновая отправка очереди Notification. Несколько инстансов API не
 * отправят одно сообщение дважды: строки забираются FOR UPDATE SKIP LOCKED.
 */
@Injectable()
export class NotificationSender
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(NotificationSender.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramApi,
    private readonly metrics: MetricsService,
  ) {}

  onApplicationBootstrap(): void {
    this.metrics.outboxSenderEnabled.set(
      { queue: 'telegram' },
      this.telegram.isEnabled ? 1 : 0,
    );

    if (!this.telegram.isEnabled) {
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
          const batch = await tx.$queryRaw<PendingNotification[]>`
            SELECT "id", "chatId", "type", "text", "attempts"
            FROM "notifications"
            WHERE "status" = 'PENDING' AND "sendAt" <= now()
            ORDER BY "sendAt"
            LIMIT ${BATCH_SIZE}
            FOR UPDATE SKIP LOCKED`;

          for (const notification of batch) {
            await this.send(tx, notification);
            await new Promise((resolve) =>
              setTimeout(resolve, SEND_INTERVAL_MS),
            );
          }
        },
        { timeout: 60_000 },
      );
      this.metrics.outboxLastTick.setToCurrentTime({ queue: 'telegram' });
    } catch (error) {
      this.metrics.outboxTickErrors.inc({ queue: 'telegram' });
      this.logger.error('Failed to send notifications', error);
    } finally {
      this.running = false;
    }
  }

  private async send(
    tx: Pick<PrismaService, 'notification' | 'telegramLink'>,
    notification: PendingNotification,
  ): Promise<void> {
    try {
      await this.telegram.sendMessage(notification.chatId, notification.text);
      await tx.notification.update({
        where: { id: notification.id },
        data: {
          status: NotificationStatus.SENT,
          sentAt: new Date(),
          attempts: { increment: 1 },
          lastError: null,
        },
      });
      this.countSend(notification, 'sent');
    } catch (error) {
      const attempts = notification.attempts + 1;
      const message = error instanceof Error ? error.message : String(error);

      // Бот заблокирован: отключаем чат, повторять бессмысленно
      if (error instanceof TelegramApiError && error.isChatUnavailable) {
        await tx.telegramLink.deleteMany({
          where: { chatId: notification.chatId },
        });
        await tx.notification.update({
          where: { id: notification.id },
          data: {
            status: NotificationStatus.FAILED,
            attempts,
            lastError: message,
          },
        });
        this.countSend(notification, 'failed');
        return;
      }

      // 429 не считается попыткой: ждём, сколько попросил Telegram
      const isRateLimited =
        error instanceof TelegramApiError && error.retryAfter !== undefined;
      const failed = !isRateLimited && attempts >= MAX_ATTEMPTS;
      const delay = isRateLimited
        ? (error as TelegramApiError).retryAfter! * 1000
        : retryDelayMs(attempts);

      this.logger.warn(`Notification ${notification.id}: ${message}`);
      await tx.notification.update({
        where: { id: notification.id },
        data: {
          status: failed
            ? NotificationStatus.FAILED
            : NotificationStatus.PENDING,
          attempts: isRateLimited ? notification.attempts : attempts,
          sendAt: new Date(Date.now() + delay),
          lastError: message,
        },
      });
      this.countSend(notification, failed ? 'failed' : 'retry');
    }
  }

  private countSend(notification: PendingNotification, result: string): void {
    this.metrics.outboxSent.inc({
      queue: 'telegram',
      type: notification.type,
      result,
    });
  }
}
