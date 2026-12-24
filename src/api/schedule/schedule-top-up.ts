import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import { StudentStatus } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import {
  fillStudentSchedule,
  lockStudentSchedule,
} from './student-schedule.js';

// Чаще раза в сутки: новый день наступает в каждом часовом поясе в своё
// время, а после сбоя или перезапуска пропущенное догонится за час
const TICK_MS = 60 * 60_000;

/**
 * Держит календарь заполненным на горизонт вперёд. Несколько инстансов API
 * не создадут занятие дважды: ученики обрабатываются под блокировкой.
 */
@Injectable()
export class ScheduleTopUp
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(ScheduleTopUp.name);
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onApplicationShutdown(): void {
    clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) {
      return;
    }

    this.running = true;

    try {
      const created = await this.topUp();

      if (created > 0) {
        this.logger.log(`Planned ${created} lessons from schedules`);
      }
    } catch (error) {
      this.logger.error('Schedule top-up failed', error);
    } finally {
      this.running = false;
    }
  }

  /**
   * Дополняет расписание всех учеников или только подходящих под условие;
   * возвращает число новых занятий.
   */
  async topUp(where: Prisma.StudentWhereInput = {}): Promise<number> {
    // Запас в сутки: в поясе школы «сегодня» может отставать от UTC
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    const students = await this.prisma.student.findMany({
      where: {
        ...where,
        status: { in: [StudentStatus.ACTIVE, StudentStatus.LEAD] },
        scheduleRules: {
          some: { OR: [{ validTo: null }, { validTo: { gte: yesterday } }] },
        },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    let created = 0;

    for (const { id } of students) {
      try {
        created += await this.prisma.$transaction(async (tx) => {
          await lockStudentSchedule(tx, id);

          return fillStudentSchedule(tx, id);
        });
      } catch (error) {
        // Сбой у одного ученика не должен оставить без занятий остальных
        this.logger.error(`Schedule top-up failed for student ${id}`, error);
      }
    }

    return created;
  }
}
