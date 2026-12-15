import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import type { PoolConfig } from 'pg';

import { PrismaClient } from '../../generated/prisma/client.js';
import { InstrumentedPool } from './instrumented-pool.js';

/**
 * Пул соединений с Postgres. По умолчанию pg закрывает соединение после
 * 10 с простоя, а при нашем редком трафике почти каждый заход в приложение
 * открывал соединения заново (TCP, TLS, авторизация) — отсюда всплески
 * задержки на первых запросах. Держим соединения дольше и пару тёплых.
 */
export const PG_POOL_CONFIG = {
  // Дашборд отправляет пачку запросов параллельно
  max: 10,
  // Не закрываем последние соединения при простое (работает после
  // того, как они открыты первыми запросами)
  min: 2,
  idleTimeoutMillis: 5 * 60_000,
  // Без таймаута запрос ждал бы свободного соединения бесконечно
  connectionTimeoutMillis: 5_000,
  // Обрыв простаивающего соединения (NAT, фаервол) замечаем заранее
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
} satisfies PoolConfig;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnApplicationShutdown
{
  private readonly logger = new Logger(PrismaService.name);

  /** Пул соединений: его состояние читают метрики (DatabaseMetrics) */
  readonly pool: InstrumentedPool;

  constructor() {
    const pool = new InstrumentedPool({
      connectionString: process.env.DATABASE_URL,
      ...PG_POOL_CONFIG,
    });
    const adapter = new PrismaPg(pool, {
      // Пул создаём сами, но закрывает его Prisma в $disconnect
      disposeExternalPool: true,
      // Пул сам выбрасывает оборванное соединение и откроет новое
      onPoolError: (error) =>
        Logger.warn(
          `Idle database connection failed: ${error.message}`,
          PrismaService.name,
        ),
    });
    super({ adapter });
    this.pool = pool;
  }

  async onModuleInit() {
    try {
      await this.$connect();
      this.logger.log('Database connected successfully');
    } catch (error) {
      this.logger.error('Error connecting to database', error);

      throw error;
    }
  }

  // Не onModuleDestroy: в нём фоновые отправки ещё сохраняют результат,
  // а HTTP-сервер заканчивает начатые запросы
  async onApplicationShutdown() {
    try {
      await this.$disconnect();
      this.logger.log('Database disconnected successfully');
    } catch (error) {
      this.logger.error('Error disconnecting from database', error);

      throw error;
    }
  }
}
