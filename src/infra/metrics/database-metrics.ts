import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram } from 'prom-client';

import { PrismaService } from '../prisma/prisma.service.js';
import { MetricsService } from './metrics.service.js';

const QUERY_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
];
// Верхняя граница — connectionTimeoutMillis пула (5 с)
const ACQUIRE_BUCKETS = [0.001, 0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5];

/**
 * Метрики Postgres со стороны приложения: время запросов и состояние пула
 * соединений. В метки попадают только операция и таблица, но не текст
 * запроса и не параметры.
 */
@Injectable()
export class DatabaseMetrics {
  constructor(prisma: PrismaService, metrics: MetricsService) {
    const { pool } = prisma;
    const registers = [metrics.registry];

    const queryDuration = new Histogram({
      name: 'db_query_duration_seconds',
      help: 'Длительность SQL-запросов без ожидания соединения из пула',
      labelNames: ['operation', 'table'] as const,
      buckets: QUERY_BUCKETS,
      registers,
    });

    const queryErrors = new Counter({
      name: 'db_query_errors_total',
      help: 'Ошибки SQL-запросов: code — SQLSTATE или connection',
      labelNames: ['code'] as const,
      registers,
    });

    const acquireDuration = new Histogram({
      name: 'db_pool_acquire_duration_seconds',
      help: 'Сколько запрос или транзакция ждали соединение из пула',
      buckets: ACQUIRE_BUCKETS,
      registers,
    });

    const acquireErrors = new Counter({
      name: 'db_pool_acquire_errors_total',
      help: 'Соединение не получено: timeout — пул занят или база не ответила, error — отказ',
      labelNames: ['reason'] as const,
      registers,
    });

    // Нулевые ряды нужны сразу: иначе increase() пропустит первую ошибку
    acquireErrors.inc({ reason: 'timeout' }, 0);
    acquireErrors.inc({ reason: 'error' }, 0);

    new Gauge({
      name: 'db_pool_connections',
      help: 'Соединения пула: active — заняты или открываются, idle — свободны',
      labelNames: ['state'] as const,
      registers,
      collect() {
        this.set({ state: 'active' }, pool.totalCount - pool.idleCount);
        this.set({ state: 'idle' }, pool.idleCount);
      },
    });

    new Gauge({
      name: 'db_pool_max_connections',
      help: 'Предел соединений пула',
      registers,
      collect() {
        this.set(pool.options.max);
      },
    });

    new Gauge({
      name: 'db_pool_waiting_requests',
      help: 'Запросы, которые сейчас ждут свободное соединение',
      registers,
      collect() {
        this.set(pool.waitingCount);
      },
    });

    pool.observer = {
      onQuery(sql, seconds, error) {
        queryDuration.observe(sqlLabels(sql), seconds);

        if (error !== undefined) {
          queryErrors.inc({ code: sqlErrorCode(error) });
        }
      },
      onAcquire(seconds, error) {
        acquireDuration.observe(seconds);

        if (error !== undefined) {
          acquireErrors.inc({
            reason: /timeout/i.test(String(error)) ? 'timeout' : 'error',
          });
        }
      },
    };
  }
}

const TABLE = String.raw`(?:"\w+"\.)?"(\w+)"`;
const TABLE_PATTERNS: Record<string, RegExp> = {
  select: new RegExp(String.raw`\bFROM\s+${TABLE}`, 'i'),
  insert: new RegExp(String.raw`^\s*INSERT\s+INTO\s+${TABLE}`, 'i'),
  update: new RegExp(String.raw`^\s*UPDATE\s+${TABLE}`, 'i'),
  delete: new RegExp(String.raw`^\s*DELETE\s+FROM\s+${TABLE}`, 'i'),
};
const TRANSACTION_OPERATIONS = new Set(['begin', 'commit', 'rollback']);

/**
 * Операция и первая таблица запроса. Имена таблиц в SQL всегда в кавычках:
 * так их пишут и Prisma, и наши $queryRaw.
 */
export function sqlLabels(sql: string): { operation: string; table: string } {
  const operation = /^\s*([a-z]+)/i.exec(sql)?.[1].toLowerCase() ?? '';
  const pattern = TABLE_PATTERNS[operation];

  if (pattern) {
    return { operation, table: pattern.exec(sql)?.[1] ?? 'none' };
  }

  return {
    operation: TRANSACTION_OPERATIONS.has(operation) ? operation : 'other',
    table: 'none',
  };
}

/** SQLSTATE — ровно 5 символов; всё остальное — обрыв или сетевая ошибка */
export function sqlErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;

  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
    ? code
    : 'connection';
}
