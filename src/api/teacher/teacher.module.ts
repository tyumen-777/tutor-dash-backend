import { Module } from '@nestjs/common';

import { InfraModule } from '../../infra/infra.module.js';
import { TeacherAccessController } from './teacher-access.controller.js';
import { TeacherAccessService } from './teacher-access.service.js';
import { TeacherRatesController } from './teacher-rates.controller.js';
import { TeacherRatesService } from './teacher-rates.service.js';
import { TeachersController } from './teachers.controller.js';
import { TeachersService } from './teachers.service.js';

@Module({
  imports: [InfraModule],
  controllers: [
    TeachersController,
    TeacherAccessController,
    TeacherRatesController,
  ],
  providers: [TeachersService, TeacherAccessService, TeacherRatesService],
  exports: [TeachersService],
})
export class TeacherModule {}
