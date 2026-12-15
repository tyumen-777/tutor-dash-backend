import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DatabaseMetrics } from '../../src/infra/metrics/database-metrics.js';
import { MetricsService } from '../../src/infra/metrics/metrics.service.js';
import { PrismaService } from '../../src/infra/prisma/prisma.service.js';

describe('DatabaseMetrics', () => {
  let prisma: PrismaService;
  let metrics: MetricsService;

  const output = () => metrics.registry.metrics();

  beforeEach(() => {
    prisma = new PrismaService();
    metrics = new MetricsService();
    new DatabaseMetrics(prisma, metrics);
  });

  afterEach(() => prisma.$disconnect());

  it('замеряет запросы Prisma, $queryRaw и транзакции', async () => {
    await prisma.student.findMany({ take: 1 });
    await prisma.$queryRaw`SELECT 1 FROM "lessons" LIMIT 1`;
    await prisma.$transaction(async (tx) => {
      await tx.payment.count();
    });

    const text = await output();
    const count = (operation: string, table: string) =>
      `db_query_duration_seconds_count{operation="${operation}",table="${table}"} 1`;

    expect(text).toContain(count('select', 'students'));
    expect(text).toContain(count('select', 'lessons'));
    expect(text).toContain(count('select', 'payments'));
    expect(text).toContain(count('begin', 'none'));
    expect(text).toContain(count('commit', 'none'));
    // Два одиночных запроса и одна транзакция
    expect(text).toContain('db_pool_acquire_duration_seconds_count 3');
  });

  it('показывает занятые соединения и откат транзакции', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.student.count();
        expect(await output()).toContain(
          'db_pool_connections{state="active"} 1',
        );
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');

    const text = await output();

    expect(text).toContain('db_pool_connections{state="active"} 0');
    expect(text).toContain('db_pool_connections{state="idle"} 1');
    expect(text).toContain('db_pool_max_connections 10');
    expect(text).toContain('operation="rollback"');
  });

  it('считает ошибки SQL и не меняет их для вызывающего', async () => {
    await expect(
      prisma.$queryRaw`SELECT 1 FROM "no_such_table"`,
    ).rejects.toThrow('no_such_table');

    expect(await output()).toContain('db_query_errors_total{code="42P01"} 1');
  });

  it('считает таймаут, когда свободных соединений нет', async () => {
    prisma.pool.options.max = 1;
    prisma.pool.options.connectionTimeoutMillis = 100;

    const client = await prisma.pool.connect();

    await expect(prisma.student.count()).rejects.toThrow();
    client.release();

    expect(await output()).toContain(
      'db_pool_acquire_errors_total{reason="timeout"} 1',
    );
    // Пул продолжает работать
    await expect(prisma.student.count()).resolves.toBeTypeOf('number');
  });
});
