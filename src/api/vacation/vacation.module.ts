import { Module } from '@nestjs/common';

import { InfraModule } from '../../infra/infra.module.js';
import { ScheduleModule } from '../schedule/schedule.module.js';
import { VacationsController } from './vacations.controller.js';
import { VacationsService } from './vacations.service.js';

@Module({
  imports: [InfraModule, ScheduleModule],
  controllers: [VacationsController],
  providers: [VacationsService],
})
export class VacationModule {}
