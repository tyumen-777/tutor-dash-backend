import { Injectable } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { MetricsService } from './metrics.service.js';

// Маршруты better-auth обрабатываются одним обработчиком вне роутера Nest
const AUTH_PREFIX = '/api/auth';

/**
 * Считает каждый HTTP-запрос, включая отклонённые guard'ами (401, 403, 429):
 * Nest-interceptor их не видит. Метка route — шаблон маршрута
 * (/students/:id), а не реальный URL.
 */
@Injectable()
export class HttpMetricsMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  readonly use = (req: Request, res: Response, next: NextFunction): void => {
    const start = process.hrtime.bigint();
    let recorded = false;

    const record = () => {
      if (recorded) {
        return;
      }

      recorded = true;

      const route = routeLabel(req);
      const method = req.method;
      // Клиент оборвал соединение до ответа
      const statusCode = res.writableFinished ? String(res.statusCode) : '499';
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;

      this.metrics.httpRequests.inc({ method, route, status_code: statusCode });
      this.metrics.httpDuration.observe({ method, route }, seconds);
    };

    res.once('finish', record);
    res.once('close', record);
    next();
  };
}

export function routeLabel(
  req: Pick<Request, 'route' | 'baseUrl' | 'path'>,
): string {
  const routePath = (req.route as { path?: unknown } | undefined)?.path;

  if (typeof routePath === 'string') {
    return `${req.baseUrl}${routePath}` || '/';
  }

  if (req.path.startsWith(`${AUTH_PREFIX}/`)) {
    return `${AUTH_PREFIX}/*`;
  }

  // 404 и запросы, на которые ответил middleware до роутера (CORS preflight)
  return 'unmatched';
}
