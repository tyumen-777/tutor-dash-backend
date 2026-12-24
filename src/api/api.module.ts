import { Module } from '@nestjs/common';
import { AdminModule } from './admin/admin.module.js';
import { BackendAuthModule } from './auth/backend-auth.module.js';
import { EmailModule } from './email/email.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { ExpenseModule } from './expense/expense.module.js';
import { FinanceLogModule } from './finance-log/finance-log.module.js';
import { HealthModule } from './health/health.module.js';
import { LessonModule } from './lesson/lesson.module.js';
import { MeModule } from './me/me.module.js';
import { OrganizationModule } from './organization/organization.module.js';
import { PasswordResetModule } from './password-reset/password-reset.module.js';
import { PaymentModule } from './payment/payment.module.js';
import { PayoutModule } from './payout/payout.module.js';
import { PeriodLockModule } from './period-lock/period-lock.module.js';
import { ProfileModule } from './profile/profile.module.js';
import { ScheduleModule } from './schedule/schedule.module.js';
import { StudentModule } from './student/student.module.js';
import { StudyLevelModule } from './study-level/study-level.module.js';
import { TeacherModule } from './teacher/teacher.module.js';
import { TelegramModule } from './telegram/telegram.module.js';
import { VacationModule } from './vacation/vacation.module.js';

@Module({
  imports: [
    BackendAuthModule,
    AdminModule,
    OrganizationModule,
    TeacherModule,
    StudentModule,
    StudyLevelModule,
    PaymentModule,
    ExpenseModule,
    PayoutModule,
    PeriodLockModule,
    FinanceLogModule,
    LessonModule,
    ScheduleModule,
    VacationModule,
    DashboardModule,
    MeModule,
    ProfileModule,
    TelegramModule,
    EmailModule,
    PasswordResetModule,
    HealthModule,
  ],
})
export class ApiModule {}
