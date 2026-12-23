import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import {
  NotificationStatus,
  NotificationType,
} from '../../generated/prisma/enums.js';
import { MetricsService } from '../../infra/metrics/metrics.service.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { retryDelayMs } from '../shared/retry.js';
import { hasLessonAt } from './lesson-reminders.js';
import { TelegramApi, TelegramApiError } from './telegram-api.js';

const TICK_MS = 5_000;
const BATCH_SIZE = 25;
// Telegram: не больше ~30 сообщений в секунду на бота
const SEND_INTERVAL_MS = 50;
const MAX_ATTEMPTS = 5;
// Заметно больше таймаута запроса к Telegram (15 с)
const CLAIM_MS = 5 * 60_000;

type PendingNotification = {
  id: string;
  chatId: bigint;
  type: NotificationType;
  text: string;
  studentId: string | null;
  lessonStartsAt: Date | null;
  // Вместе с текущей попыткой
  attempts: number;
};

/**
 * Фоновая отправка очереди Notification. Сообщения берутся по одному, и
 * результат сохраняется сразу после отправки: сбой не откатит отметки
 * об уже отправленных. Несколько инстансов API не отправят одно сообщение
 * дважды: строка забирается FOR UPDATE SKIP LOCKED и откладывается на
 * CLAIM_MS. Если процесс упал между отправкой и сохранением, сообщение
 * повторится через это время, но не больше MAX_ATTEMPTS раз.
 */
@Injectable()
export class NotificationSender
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(NotificationSender.name);
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;
  private stopping = false;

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
        const notification = await this.claim();

        this.metrics.outboxLastTick.setToCurrentTime({ queue: 'telegram' });

        if (!notification) {
          return;
        }

        await this.send(notification);
        await new Promise((resolve) => setTimeout(resolve, SEND_INTERVAL_MS));
      }
    } catch (error) {
      this.metrics.outboxTickErrors.inc({ queue: 'telegram' });
      this.logger.error('Failed to send notifications', error);
    }
  }

  /**
   * Забирает следующее сообщение: засчитывает попытку и откладывает строку,
   * чтобы её не взял другой инстанс, пока идёт отправка.
   */
  private async claim(): Promise<PendingNotification | undefined> {
    // Время приложения, а не базы: по нему же назначаются повторы
    const now = new Date();
    const claimedUntil = new Date(now.getTime() + CLAIM_MS);
    const [notification] = await this.prisma.$queryRaw<PendingNotification[]>`
      UPDATE "notifications"
      SET "attempts" = "attempts" + 1,
          "sendAt" = ${claimedUntil}
      WHERE "id" = (
        SELECT "id"
        FROM "notifications"
        WHERE "status" = 'PENDING' AND "sendAt" <= ${now}
        ORDER BY "sendAt"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "chatId", "type", "text", "studentId",
                "lessonStartsAt", "attempts"`;

    return notification;
  }

  private async send(notification: PendingNotification): Promise<void> {
    // Все попытки уже сделаны, но результат последней не сохранился
    if (notification.attempts > MAX_ATTEMPTS) {
      await this.save(notification, {
        status: NotificationStatus.FAILED,
        attempts: MAX_ATTEMPTS,
      });
      this.countSend(notification, 'failed');
      return;
    }

    if (await this.isOutdated(notification)) {
      await this.save(notification, {
        status: NotificationStatus.CANCELED,
        revokedAt: new Date(),
      });
      this.countSend(notification, 'canceled');
      return;
    }

    try {
      await this.telegram.sendMessage(notification.chatId, notification.text);
    } catch (error) {
      await this.handleSendError(notification, error);
      return;
    }

    // Вне try: ошибка базы — не ошибка отправки, сообщение уже ушло
    await this.save(notification, {
      status: NotificationStatus.SENT,
      sentAt: new Date(),
      lastError: null,
    });
    this.countSend(notification, 'sent');
  }

  /**
   * Напоминание могло задержаться в очереди: занятие уже началось либо его
   * отменили или перенесли.
   */
  private async isOutdated(
    notification: PendingNotification,
  ): Promise<boolean> {
    const { type, studentId, lessonStartsAt } = notification;

    if (type !== NotificationType.LESSON_REMINDER || !lessonStartsAt) {
      return false;
    }

    return (
      !studentId ||
      lessonStartsAt.getTime() <= Date.now() ||
      !(await hasLessonAt(this.prisma, studentId, lessonStartsAt))
    );
  }

  private async handleSendError(
    notification: PendingNotification,
    error: unknown,
  ): Promise<void> {
    const { attempts } = notification;
    const message = error instanceof Error ? error.message : String(error);

    // Бот заблокирован: отключаем чат, повторять бессмысленно
    if (error instanceof TelegramApiError && error.isChatUnavailable) {
      await this.prisma.telegramLink.deleteMany({
        where: { chatId: notification.chatId },
      });
      await this.save(notification, {
        status: NotificationStatus.FAILED,
        lastError: message,
      });
      this.countSend(notification, 'failed');
      return;
    }

    // 429 не считается попыткой: ждём, сколько попросил Telegram
    const retryAfter =
      error instanceof TelegramApiError ? error.retryAfter : undefined;
    const isRateLimited = retryAfter !== undefined;
    const failed = !isRateLimited && attempts >= MAX_ATTEMPTS;
    const delay = isRateLimited ? retryAfter * 1000 : retryDelayMs(attempts);

    this.logger.warn(`Notification ${notification.id}: ${message}`);
    await this.save(notification, {
      status: failed ? NotificationStatus.FAILED : NotificationStatus.PENDING,
      attempts: isRateLimited ? attempts - 1 : attempts,
      sendAt: new Date(Date.now() + delay),
      lastError: message,
    });
    this.countSend(notification, failed ? 'failed' : 'retry');
  }

  // updateMany: строку могли удалить вместе со школой, пока шла отправка
  private async save(
    notification: PendingNotification,
    data: Prisma.NotificationUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.notification.updateMany({
      where: { id: notification.id },
      data,
    });
  }

  private countSend(notification: PendingNotification, result: string): void {
    this.metrics.outboxSent.inc({
      queue: 'telegram',
      type: notification.type,
      result,
    });
  }
}
