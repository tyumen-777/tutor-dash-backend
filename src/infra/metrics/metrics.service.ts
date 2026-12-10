import { Injectable } from '@nestjs/common';
import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';

export type OutboxQueue = 'telegram' | 'email';
export type ExternalService = 'telegram' | 'postbox';

const HTTP_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const EXTERNAL_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15];

/**
 * Реестр метрик Prometheus. В метки нельзя класть id школ, пользователей и
 * реальные URL: каждое значение метки — отдельный временной ряд.
 */
@Injectable()
export class MetricsService {
  // Свой реестр, а не глобальный: тесты создают несколько экземпляров
  readonly registry = new Registry();

  readonly httpRequests = new Counter({
    name: 'http_requests_total',
    help: 'HTTP-запросы к API',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [this.registry],
  });

  readonly httpDuration = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'Длительность HTTP-запросов к API',
    labelNames: ['method', 'route'] as const,
    buckets: HTTP_BUCKETS,
    registers: [this.registry],
  });

  readonly outboxSent = new Counter({
    name: 'outbox_send_total',
    help: 'Попытки отправки сообщений из очереди: sent, retry, failed, canceled',
    labelNames: ['queue', 'type', 'result'] as const,
    registers: [this.registry],
  });

  readonly outboxSenderEnabled = new Gauge({
    name: 'outbox_sender_enabled',
    help: '1, если отправка очереди включена (задан токен бота или ключ Postbox)',
    labelNames: ['queue'] as const,
    registers: [this.registry],
  });

  readonly outboxLastTick = new Gauge({
    name: 'outbox_worker_last_success_timestamp_seconds',
    help: 'Время последнего успешного прохода воркера очереди',
    labelNames: ['queue'] as const,
    registers: [this.registry],
  });

  readonly outboxTickErrors = new Counter({
    name: 'outbox_worker_errors_total',
    help: 'Проходы воркера очереди, завершившиеся ошибкой',
    labelNames: ['queue'] as const,
    registers: [this.registry],
  });

  readonly externalRequests = new Counter({
    name: 'external_api_requests_total',
    help: 'Запросы к внешним API: result = ok, код ошибки, timeout, network, bad_response',
    labelNames: ['service', 'method', 'result'] as const,
    registers: [this.registry],
  });

  readonly externalDuration = new Histogram({
    name: 'external_api_request_duration_seconds',
    help: 'Длительность запросов к внешним API',
    labelNames: ['service', 'method'] as const,
    buckets: EXTERNAL_BUCKETS,
    registers: [this.registry],
  });

  enableDefaultMetrics(): void {
    collectDefaultMetrics({ register: this.registry });
  }

  /**
   * Замеряет запрос к внешнему API. result для ошибки определяет classify.
   */
  async trackExternal<T>(
    service: ExternalService,
    method: string,
    call: () => Promise<T>,
    classify: (error: unknown) => string,
    options: { duration?: boolean } = {},
  ): Promise<T> {
    const stop =
      options.duration === false
        ? undefined
        : this.externalDuration.startTimer({ service, method });

    try {
      const result = await call();

      this.externalRequests.inc({ service, method, result: 'ok' });
      return result;
    } catch (error) {
      this.externalRequests.inc({ service, method, result: classify(error) });
      throw error;
    } finally {
      stop?.();
    }
  }
}

/**
 * Общая классификация сетевых ошибок fetch / AWS SDK для метки result.
 */
export function networkErrorResult(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return 'timeout';
  }

  // fetch бросает TypeError('fetch failed') при DNS, отказе соединения, TLS
  if (
    error.name === 'TypeError' ||
    /ECONN|ENOTFOUND|EAI_AGAIN/.test(error.message)
  ) {
    return 'network';
  }

  return undefined;
}
