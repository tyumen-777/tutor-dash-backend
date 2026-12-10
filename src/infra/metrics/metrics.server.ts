import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Env } from '../../config/index.js';
import { MetricsService } from './metrics.service.js';

/**
 * GET /metrics на отдельном порту (METRICS_PORT), вне основного API:
 * без CORS, сессий и троттлинга, и наружу этот порт не публикуется.
 */
@Injectable()
export class MetricsServer
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(MetricsServer.name);
  private readonly enabled: boolean;
  private readonly port: number;
  private readonly tokenHash: Buffer | undefined;
  private server: Server | undefined;

  constructor(
    private readonly metrics: MetricsService,
    config: ConfigService<Env, true>,
  ) {
    const isTest = config.get('NODE_ENV', { infer: true }) === 'test';
    const token = config.get('METRICS_TOKEN', { infer: true });

    this.enabled = config.get('METRICS_ENABLED', { infer: true }) ?? !isTest;
    this.port = config.get('METRICS_PORT', { infer: true });
    this.tokenHash = token ? sha256(token) : undefined;

    if (
      this.enabled &&
      !token &&
      config.get('NODE_ENV', { infer: true }) === 'production'
    ) {
      this.logger.warn('METRICS_TOKEN is not set: /metrics is not protected');
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.enabled) {
      return;
    }

    this.metrics.enableDefaultMetrics();
    this.server = createServer((req, res) => void this.handle(req, res));

    // Занятый порт не должен ронять API: без метрик сервис продолжает работать
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(this.port, () => resolve());
      });
      this.logger.log(`Metrics are served on port ${this.port}`);
    } catch (error) {
      this.server = undefined;
      this.logger.error(`Failed to serve metrics on port ${this.port}`, error);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }

      this.server.close(() => resolve());
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0];

    if (req.method !== 'GET' || path !== '/metrics') {
      res.writeHead(404).end();
      return;
    }

    if (!this.isAuthorized(req.headers.authorization)) {
      res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
      return;
    }

    try {
      const body = await this.metrics.registry.metrics();

      res.writeHead(200, { 'content-type': this.metrics.registry.contentType });
      res.end(body);
    } catch (error) {
      this.logger.error('Failed to render metrics', error);
      res.writeHead(500).end();
    }
  }

  private isAuthorized(header: string | undefined): boolean {
    if (!this.tokenHash) {
      return true;
    }

    const match = /^Bearer (.+)$/.exec(header ?? '');

    // Сравниваем хэши: одинаковая длина, время не зависит от совпадения
    return match !== null && timingSafeEqual(sha256(match[1]), this.tokenHash);
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
