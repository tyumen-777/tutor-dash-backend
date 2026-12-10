import { Injectable, Logger } from '@nestjs/common';
import { Gauge } from 'prom-client';

import { PrismaService } from '../prisma/prisma.service.js';
import { MetricsService, type OutboxQueue } from './metrics.service.js';

type QueueStats = { queue: OutboxQueue; pending: bigint; oldest: Date | null };

/**
 * Размер очередей Notification и EmailMessage считается в момент запроса
 * /metrics одним SQL-запросом по индексу (status, sendAt).
 */
@Injectable()
export class OutboxGauges {
  private readonly logger = new Logger(OutboxGauges.name);

  constructor(prisma: PrismaService, metrics: MetricsService) {
    const logger = this.logger;
    let stats: Promise<QueueStats[]> | undefined;

    // Оба gauge собираются в одном scrape: запрос к базе делаем один раз
    const load = (): Promise<QueueStats[]> => {
      stats ??= prisma.$queryRaw<QueueStats[]>`
          SELECT 'telegram' AS "queue", count(*) AS "pending", min("createdAt") AS "oldest"
          FROM "notifications" WHERE "status" = 'PENDING'
          UNION ALL
          SELECT 'email', count(*), min("createdAt")
          FROM "email_messages" WHERE "status" = 'PENDING'`.finally(() => {
        setImmediate(() => (stats = undefined));
      });
      return stats;
    };

    new Gauge({
      name: 'outbox_pending_messages',
      help: 'Сообщения в очереди со статусом PENDING (включая ждущие повтора)',
      labelNames: ['queue'] as const,
      registers: [metrics.registry],
      collect: async function () {
        try {
          for (const row of await load()) {
            this.set({ queue: row.queue }, Number(row.pending));
          }
        } catch (error) {
          logger.warn(`Failed to collect outbox stats: ${String(error)}`);
        }
      },
    });

    new Gauge({
      name: 'outbox_oldest_pending_age_seconds',
      help: 'Сколько ждёт самое старое неотправленное сообщение (0 — очередь пуста)',
      labelNames: ['queue'] as const,
      registers: [metrics.registry],
      collect: async function () {
        try {
          const now = Date.now();

          for (const row of await load()) {
            this.set(
              { queue: row.queue },
              row.oldest ? Math.max(0, (now - row.oldest.getTime()) / 1000) : 0,
            );
          }
        } catch {
          // Ошибку уже залогировал outbox_pending_messages
        }
      },
    });
  }
}
