import { Module } from '@nestjs/common';

import { MetricsModule } from './metrics/metrics.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [PrismaModule, MetricsModule],
})
export class InfraModule {}
