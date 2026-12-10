import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { describe, expect, it } from 'vitest';

import type { Env } from '../../config/index.js';
import {
  TelegramApiError,
  telegramErrorResult,
  TelegramTransportError,
} from '../../api/telegram/telegram-api.js';
import { postboxErrorResult } from '../../api/email/postbox-client.js';
import { routeLabel } from './http-metrics.middleware.js';
import { MetricsServer } from './metrics.server.js';
import { MetricsService, networkErrorResult } from './metrics.service.js';

function config(env: Partial<Env>): ConfigService<Env, true> {
  return {
    get: (key: keyof Env) => env[key],
  } as unknown as ConfigService<Env, true>;
}

type FakeResponse = { status?: number; body?: string };

async function request(
  server: MetricsServer,
  url: string,
  authorization?: string,
): Promise<FakeResponse> {
  const result: FakeResponse = {};
  const res = {
    writeHead(status: number) {
      result.status = status;
      return this;
    },
    end(body?: string) {
      result.body = body;
      return this;
    },
  } as unknown as ServerResponse;

  await server.handle(
    { method: 'GET', url, headers: { authorization } } as IncomingMessage,
    res,
  );
  return result;
}

describe('MetricsServer', () => {
  it('отдаёт метрики без токена, если METRICS_TOKEN не задан', async () => {
    const metrics = new MetricsService();
    metrics.httpRequests.inc({
      method: 'GET',
      route: '/x',
      status_code: '200',
    });
    const server = new MetricsServer(metrics, config({ METRICS_PORT: 1 }));

    const response = await request(server, '/metrics');

    expect(response.status).toBe(200);
    expect(response.body).toContain(
      'http_requests_total{method="GET",route="/x",status_code="200"} 1',
    );
  });

  it('требует Bearer-токен, если он задан', async () => {
    const server = new MetricsServer(
      new MetricsService(),
      config({ METRICS_PORT: 1, METRICS_TOKEN: 'secret-token-1234567' }),
    );

    expect((await request(server, '/metrics')).status).toBe(401);
    expect(
      (await request(server, '/metrics', 'Bearer wrong-token-123456789'))
        .status,
    ).toBe(401);
    expect(
      (await request(server, '/metrics', 'Bearer secret-token-1234567')).status,
    ).toBe(200);
  });

  it('отвечает 404 на другие пути', async () => {
    const server = new MetricsServer(
      new MetricsService(),
      config({ METRICS_PORT: 1 }),
    );

    expect((await request(server, '/')).status).toBe(404);
    expect((await request(server, '/metrics?x=1')).status).toBe(200);
  });

  it('по умолчанию выключен при NODE_ENV=test', () => {
    const server = new MetricsServer(
      new MetricsService(),
      config({ NODE_ENV: 'test', METRICS_PORT: 1 }),
    );

    expect(server.isEnabled).toBe(false);
  });
});

describe('routeLabel', () => {
  const req = (overrides: Partial<Request>) =>
    ({ baseUrl: '', path: '/', ...overrides }) as Request;

  it('берёт шаблон маршрута, а не реальный URL', () => {
    expect(
      routeLabel(
        req({ route: { path: '/students/:id' }, path: '/students/123' }),
      ),
    ).toBe('/students/:id');
  });

  it('сводит маршруты better-auth в одну метку', () => {
    expect(routeLabel(req({ path: '/api/auth/sign-in/email' }))).toBe(
      '/api/auth/*',
    );
  });

  it('не плодит метки для несуществующих путей', () => {
    expect(routeLabel(req({ path: '/wp-admin/x.php' }))).toBe('unmatched');
  });
});

describe('trackExternal', () => {
  it('считает успех и ошибку с классификацией', async () => {
    const metrics = new MetricsService();

    await metrics.trackExternal(
      'telegram',
      'sendMessage',
      async () => 1,
      () => 'x',
    );
    await expect(
      metrics.trackExternal(
        'telegram',
        'sendMessage',
        () => Promise.reject(new TelegramApiError('sendMessage', 429, 'slow')),
        telegramErrorResult,
      ),
    ).rejects.toThrow('429');

    const output = await metrics.registry.metrics();

    expect(output).toContain(
      'external_api_requests_total{service="telegram",method="sendMessage",result="ok"} 1',
    );
    expect(output).toContain(
      'external_api_requests_total{service="telegram",method="sendMessage",result="429"} 1',
    );
    expect(output).toContain(
      'external_api_request_duration_seconds_count{service="telegram",method="sendMessage"} 2',
    );
  });
});

describe('классификация ошибок', () => {
  it('Telegram: код API, ответ прокси, сеть', () => {
    expect(telegramErrorResult(new TelegramApiError('m', 403, 'blocked'))).toBe(
      '403',
    );
    expect(telegramErrorResult(new TelegramTransportError('m', 502))).toBe(
      'http_502',
    );
    expect(telegramErrorResult(new TypeError('fetch failed'))).toBe('network');
    expect(
      telegramErrorResult(new DOMException('timed out', 'TimeoutError')),
    ).toBe('timeout');
  });

  it('Postbox: HTTP-статус или сеть', () => {
    const forbidden = Object.assign(new Error('denied'), {
      $metadata: { httpStatusCode: 403 },
    });

    expect(postboxErrorResult(forbidden)).toBe('403');
    expect(postboxErrorResult(new Error('connect ECONNREFUSED'))).toBe(
      'network',
    );
    expect(networkErrorResult('string')).toBeUndefined();
  });
});
