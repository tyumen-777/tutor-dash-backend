import { Global, Module } from '@nestjs/common';

import { DatabaseMetrics } from './database-metrics.js';
import { HttpMetricsMiddleware } from './http-metrics.middleware.js';
import { MetricsServer } from './metrics.server.js';
import { MetricsService } from './metrics.service.js';
import { OutboxGauges } from './outbox-gauges.js';

@Global()
@Module({
  providers: [
    MetricsService,
    MetricsServer,
    OutboxGauges,
    DatabaseMetrics,
    HttpMetricsMiddleware,
  ],
  exports: [MetricsService, HttpMetricsMiddleware],
})
export class MetricsModule {}
