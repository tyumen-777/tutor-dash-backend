import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import {
  FinanceLogAction,
  FinanceLogEntity,
  LessonStatus,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { schoolToday, startOfSchoolDay } from '../dashboard/school-date.js';
import {
  describeRateDeleted,
  describeRateSet,
} from '../finance-log/rate-log.js';
import { calculateTeacherPay } from '../lesson/lesson-pay.js';
import {
  closedPeriodException,
  lockOrganization,
  monthOf,
  monthToDate,
} from '../shared/period-lock.js';
import {
  lockTeacherRates,
  rateDate,
  rateOn,
  type TeacherRateEntry,
} from '../shared/teacher-rate.js';
import type {
  SetTeacherRateDto,
  TeacherRateListResponseDto,
  TeacherRatePreviewQueryDto,
  TeacherRatePreviewResponseDto,
} from './dto/teacher-rate.dto.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

type RateChange = { hourlyRate: number; effectiveFrom: string };

type LessonPayChange = {
  id: string;
  before: Prisma.Decimal;
  after: Prisma.Decimal;
};

const MINUTE_MS = 60_000;

@Injectable()
export class TeacherRatesService {
  constructor(private readonly prisma: PrismaService) {}

  async listRates(
    session: OrganizationSession,
    teacherId: string,
  ): Promise<TeacherRateListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const teacher = await this.prisma.teacher.findFirst({
      where: { id: teacherId, organizationId },
      select: {
        organization: { select: { timezone: true } },
        rates: { orderBy: { effectiveFrom: 'desc' } },
      },
    });

    if (!teacher) {
      throw new NotFoundException('Teacher not found');
    }

    const today = schoolToday(teacher.organization.timezone);
    const current = rateOn(teacher.rates, today);

    return {
      items: teacher.rates.map((rate) => ({
        id: rate.id,
        hourlyRate: rate.hourlyRate.toFixed(2),
        effectiveFrom: rateDate(rate),
        status:
          rateDate(rate) > today
            ? 'UPCOMING'
            : rate.id === current?.id
              ? 'CURRENT'
              : 'PAST',
      })),
    };
  }

  async previewRate(
    session: OrganizationSession,
    teacherId: string,
    query: TeacherRatePreviewQueryDto,
  ): Promise<TeacherRatePreviewResponseDto> {
    const organizationId = this.getOrganizationId(session);

    return this.prisma.$transaction(async (tx) => {
      const { currency, timezone } = await this.findTeacher(
        tx,
        organizationId,
        teacherId,
      );
      const rates = await tx.teacherRate.findMany({ where: { teacherId } });
      const range = this.affectedRange(rates, query.effectiveFrom, timezone);

      await this.assertRangeOpen(
        tx,
        organizationId,
        query.effectiveFrom,
        rates,
      );

      const changes = await this.findPayChanges(tx, teacherId, range, query);
      const paidLessonsCount = await tx.lesson.count({
        where: {
          teacherId,
          status: LessonStatus.COMPLETED,
          startsAt: range,
          payoutExpenseId: { not: null },
          teacherRate: { not: query.hourlyRate.toFixed(2) },
        },
      });

      return {
        currency,
        lessonsCount: changes.length,
        payBefore: this.sum(changes, 'before'),
        payAfter: this.sum(changes, 'after'),
        paidLessonsCount,
      };
    });
  }

  /**
   * Вносит ставку с датой начала; ставка на ту же дату заменяется.
   * Проведённые невыплаченные занятия пересчитываются, только если так решил
   * пользователь: без его ответа изменение отклоняется.
   */
  async setRate(
    session: OrganizationSession,
    teacherId: string,
    dto: SetTeacherRateDto,
  ): Promise<TeacherRateListResponseDto> {
    const organizationId = this.getOrganizationId(session);

    await this.prisma.$transaction(async (tx) => {
      const { currency, timezone, fullName } = await this.findTeacher(
        tx,
        organizationId,
        teacherId,
      );

      // Порядок блокировок: школа → преподаватель → занятия
      await lockOrganization(tx, organizationId, 'share');
      const rates = await lockTeacherRates(tx, teacherId, 'update');

      await this.assertRangeOpen(tx, organizationId, dto.effectiveFrom, rates);

      const changes = await this.findPayChanges(
        tx,
        teacherId,
        this.affectedRange(rates, dto.effectiveFrom, timezone),
        dto,
      );

      if (changes.length > 0 && dto.recalculateLessons === undefined) {
        throw new ConflictException(
          'Held unpaid lessons are affected; recalculateLessons is required',
        );
      }

      const hourlyRate = dto.hourlyRate.toFixed(2);
      const effectiveFrom = new Date(`${dto.effectiveFrom}T00:00:00.000Z`);
      const replaced = rates.find(
        (rate) => rateDate(rate) === dto.effectiveFrom,
      );
      const previous = rateOn(rates, dto.effectiveFrom);
      const rate = await tx.teacherRate.upsert({
        where: { teacherId_effectiveFrom: { teacherId, effectiveFrom } },
        create: {
          organizationId,
          teacherId,
          effectiveFrom,
          hourlyRate,
          createdByUserId: session.user.id,
        },
        update: { hourlyRate, createdByUserId: session.user.id },
        select: { id: true },
      });
      const recalculated = dto.recalculateLessons
        ? await this.applyPayChanges(tx, teacherId, hourlyRate, changes)
        : [];

      const logged = dto.recalculateLessons ? recalculated : changes;

      await tx.financeLog.create({
        data: {
          organizationId,
          entityType: FinanceLogEntity.RATE,
          entityId: rate.id,
          teacherId,
          action: replaced
            ? FinanceLogAction.UPDATED
            : FinanceLogAction.CREATED,
          description: describeRateSet({
            teacherName: fullName,
            currency,
            hourlyRate,
            previousRate: previous?.hourlyRate.toFixed(2) ?? null,
            effectiveFrom: dto.effectiveFrom,
            lessons:
              logged.length > 0
                ? {
                    count: logged.length,
                    payBefore: this.sum(logged, 'before'),
                    payAfter: this.sum(logged, 'after'),
                    recalculated: dto.recalculateLessons === true,
                  }
                : undefined,
          }),
          actorUserId: session.user.id,
        },
      });
    });

    return this.listRates(session, teacherId);
  }

  /** Удаляет ставку, которая ещё не начала действовать. */
  async deleteRate(
    session: OrganizationSession,
    teacherId: string,
    rateId: string,
  ): Promise<TeacherRateListResponseDto> {
    const organizationId = this.getOrganizationId(session);

    await this.prisma.$transaction(async (tx) => {
      const { currency, timezone, fullName } = await this.findTeacher(
        tx,
        organizationId,
        teacherId,
      );
      const rates = await lockTeacherRates(tx, teacherId, 'update');
      const rate = rates.find(({ id }) => id === rateId);

      if (!rate) {
        throw new NotFoundException('Rate not found');
      }

      // Единственная ставка может начинаться в будущем, если преподаватель
      // ещё не вышел на работу, но без неё занятия нечем оплатить
      if (rateDate(rate) <= schoolToday(timezone) || rates.length === 1) {
        throw new ConflictException('Only an upcoming rate can be deleted');
      }

      await tx.teacherRate.delete({ where: { id: rateId } });
      await tx.financeLog.create({
        data: {
          organizationId,
          entityType: FinanceLogEntity.RATE,
          entityId: rateId,
          teacherId,
          action: FinanceLogAction.CANCELED,
          description: describeRateDeleted({
            teacherName: fullName,
            currency,
            hourlyRate: rate.hourlyRate.toFixed(2),
            effectiveFrom: rateDate(rate),
          }),
          actorUserId: session.user.id,
        },
      });
    });

    return this.listRates(session, teacherId);
  }

  private async findTeacher(
    tx: Prisma.TransactionClient,
    organizationId: string,
    teacherId: string,
  ) {
    const teacher = await tx.teacher.findFirst({
      where: { id: teacherId, organizationId },
      select: {
        fullName: true,
        organization: { select: { currency: true, timezone: true } },
      },
    });

    if (!teacher) {
      throw new NotFoundException('Teacher not found');
    }

    return { fullName: teacher.fullName, ...teacher.organization };
  }

  /** Ближайшая ставка после указанной даты: на ней действие новой кончается. */
  private nextRateDate(
    rates: Pick<TeacherRateEntry, 'effectiveFrom'>[],
    effectiveFrom: string,
  ): string | undefined {
    return rates
      .map(rateDate)
      .filter((date) => date > effectiveFrom)
      .sort()[0];
  }

  private affectedRange(
    rates: Pick<TeacherRateEntry, 'effectiveFrom'>[],
    effectiveFrom: string,
    timezone: string,
  ): Prisma.DateTimeFilter {
    const next = this.nextRateDate(rates, effectiveFrom);

    return {
      gte: startOfSchoolDay(effectiveFrom, timezone),
      lt: next ? startOfSchoolDay(next, timezone) : undefined,
    };
  }

  /**
   * Ставка не должна менять закрытые месяцы, поэтому закрытым не может быть
   * ни месяц начала, ни следующие месяцы, на которые она распространяется.
   */
  private async assertRangeOpen(
    tx: Prisma.TransactionClient,
    organizationId: string,
    effectiveFrom: string,
    rates: Pick<TeacherRateEntry, 'effectiveFrom'>[],
  ): Promise<void> {
    const next = this.nextRateDate(rates, effectiveFrom);
    const locked = await tx.periodLock.findFirst({
      where: {
        organizationId,
        month: {
          gte: monthToDate(monthOf(effectiveFrom)),
          lt: next ? new Date(`${next}T00:00:00.000Z`) : undefined,
        },
      },
      orderBy: { month: 'asc' },
      select: { month: true },
    });

    if (locked) {
      throw closedPeriodException(locked.month.toISOString().slice(0, 7));
    }
  }

  private async findPayChanges(
    tx: Prisma.TransactionClient,
    teacherId: string,
    startsAt: Prisma.DateTimeFilter,
    { hourlyRate }: RateChange,
  ): Promise<LessonPayChange[]> {
    const rate = new Prisma.Decimal(hourlyRate.toFixed(2));
    const lessons = await tx.lesson.findMany({
      where: {
        teacherId,
        startsAt,
        status: LessonStatus.COMPLETED,
        payoutExpenseId: null,
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        teacherRate: true,
        teacherPay: true,
        missedPayNumerator: true,
        missedPayDenominator: true,
      },
    });

    return lessons
      .filter((lesson) => !lesson.teacherRate?.equals(rate))
      .map((lesson) => ({
        id: lesson.id,
        before: lesson.teacherPay ?? new Prisma.Decimal(0),
        after: calculateTeacherPay(
          rate,
          Math.round(
            (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
          ),
          // Доля за пропуск зафиксирована в занятии и не меняется
          lesson.missedPayNumerator !== null && lesson.missedPayDenominator
            ? {
                numerator: lesson.missedPayNumerator,
                denominator: lesson.missedPayDenominator,
              }
            : null,
        ),
      }));
  }

  /** Возвращает только те занятия, которые действительно пересчитаны. */
  private async applyPayChanges(
    tx: Prisma.TransactionClient,
    teacherId: string,
    teacherRate: string,
    changes: LessonPayChange[],
  ): Promise<LessonPayChange[]> {
    // Разных сумм мало (длительность × доля), поэтому запросов единицы
    const byPay = new Map<string, LessonPayChange[]>();

    for (const change of changes) {
      const pay = change.after.toFixed(2);
      byPay.set(pay, [...(byPay.get(pay) ?? []), change]);
    }

    const updatedIds = new Set<string>();

    for (const [teacherPay, group] of byPay) {
      const updated = await tx.lesson.updateManyAndReturn({
        where: {
          id: { in: group.map(({ id }) => id) },
          teacherId,
          // Занятие могло уйти в параллельную выплату или быть отменено
          status: LessonStatus.COMPLETED,
          payoutExpenseId: null,
        },
        data: { teacherRate, teacherPay },
        select: { id: true },
      });

      updated.forEach(({ id }) => updatedIds.add(id));
    }

    return changes.filter(({ id }) => updatedIds.has(id));
  }

  private sum(changes: LessonPayChange[], key: 'before' | 'after'): string {
    return changes
      .reduce((total, change) => total.plus(change[key]), new Prisma.Decimal(0))
      .toFixed(2);
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
