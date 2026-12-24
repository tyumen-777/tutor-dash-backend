import { Module } from '@nestjs/common';

import { InfraModule } from '../../infra/infra.module.js';
import { ScheduleRulesController } from './schedule-rules.controller.js';
import { ScheduleRulesService } from './schedule-rules.service.js';
import { ScheduleTopUp } from './schedule-top-up.js';

@Module({
  imports: [InfraModule],
  controllers: [ScheduleRulesController],
  providers: [ScheduleRulesService, ScheduleTopUp],
  exports: [ScheduleTopUp],
})
export class ScheduleModule {}
