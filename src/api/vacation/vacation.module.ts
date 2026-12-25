import { Module } from '@nestjs/common';

import { InfraModule } from '../../infra/infra.module.js';
import { ScheduleModule } from '../schedule/schedule.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { VacationNoticesService } from './vacation-notices.service.js';
import { VacationsController } from './vacations.controller.js';
import { VacationsService } from './vacations.service.js';

@Module({
  imports: [InfraModule, ScheduleModule, TelegramModule],
  controllers: [VacationsController],
  providers: [VacationsService, VacationNoticesService],
})
export class VacationModule {}
