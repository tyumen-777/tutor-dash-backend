import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import {
  AttendanceStatus,
  LessonStatus,
  StudentStatus,
  SubscriptionStatus,
  SubscriptionUsageType,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import {
  assertLessonDurationAllowed,
  resolveStudentLessonDuration,
} from '../shared/lesson-duration.js';
import { lockStudent, settleLessonDebts } from '../shared/lesson-debt.js';
import { schoolToday } from '../dashboard/school-date.js';
import { assertPeriodsOpen } from '../shared/period-lock.js';
import { lockTeacherRates, rateOn } from '../shared/teacher-rate.js';
import {
  resolveTeacherScope,
  type TeacherScope,
} from '../shared/teacher-scope.js';
import type { CancelLessonDto } from './dto/cancel-lesson.dto.js';
import type { CreateLessonDto } from './dto/create-lesson.dto.js';
import type { DeleteLessonDto } from './dto/delete-lesson.dto.js';
import type { ListLessonsQueryDto } from './dto/list-lessons-query.dto.js';
import type {
  LessonCalendarQueryDto,
  LessonCalendarResponseDto,
} from './dto/lesson-calendar.dto.js';
import type {
  CompleteLessonDto,
  RescheduleLessonDto,
  ScheduleLessonDto,
} from './dto/schedule-lesson.dto.js';
import type { UpdateLessonDto } from './dto/update-lesson.dto.js';
import type {
  LessonListResponseDto,
  LessonResponseDto,
} from './dto/lesson-response.dto.js';
import { enqueueLessonHeldNotifications } from '../telegram/student-notifications.js';
import { teacherEarliestLessonStart } from './lesson-backdate.js';
import { calculateTeacherPay, type PayShare } from './lesson-pay.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

const lessonInclude = {
  teacher: { select: { id: true, fullName: true } },
  participants: {
    select: {
      attendance: true,
      student: { select: { id: true, firstName: true, lastName: true } },
    },
    take: 1,
  },
  organization: { select: { currency: true } },
  deletedBy: { select: { id: true, name: true } },
  debts: { select: { settledAt: true }, take: 1 },
} satisfies Prisma.LessonInclude;

type LessonWithRelations = Prisma.LessonGetPayload<{
  include: typeof lessonInclude;
}>;

const MINUTE_MS = 60_000;

@Injectable()
export class LessonsService {
  constructor(private readonly prisma: PrismaService) {}

  async listLessons(
    session: OrganizationSession,
    query: ListLessonsQueryDto,
  ): Promise<LessonListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const where: Prisma.LessonWhereInput = { organizationId };

    if (query.from || query.to) {
      const { timezone } = await this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { timezone: true },
      });

      // Границы периода — сутки в часовом поясе школы
      where.startsAt = {
        gte: query.from ? this.startOfDay(query.from, timezone) : undefined,
        lt: query.to
          ? this.startOfDay(this.nextDay(query.to), timezone)
          : undefined,
      };
    }

    // Преподаватель видит только свои занятия, какой бы фильтр ни прислал
    if (scope) {
      where.teacherId = scope.teacherId;
    } else if (query.teacherId) {
      where.teacherId = query.teacherId;
    }

    if (query.studentId) {
      where.participants = { some: { studentId: query.studentId } };
    }

    if (query.paidOut !== undefined) {
      where.payoutExpenseId = query.paidOut ? { not: null } : null;
    }

    // Удалённые занятия показываются только по отдельному запросу
    const deletedWhere: Prisma.LessonWhereInput = {
      ...where,
      status: LessonStatus.DELETED,
    };
    where.status = query.status ?? { not: LessonStatus.DELETED };

    // Расписание стоит на недели вперёд и вытеснило бы из списка историю
    if (query.upcoming === false) {
      where.NOT = {
        status: LessonStatus.SCHEDULED,
        startsAt: { gt: new Date() },
      };
    }

    const [
      lessons,
      total,
      completedSummary,
      canceledCount,
      deletedCount,
      missedCount,
    ] = await this.prisma.$transaction([
      this.prisma.lesson.findMany({
        where,
        orderBy: [{ startsAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit,
        skip: query.offset,
        include: lessonInclude,
      }),
      this.prisma.lesson.count({ where }),
      this.prisma.lesson.aggregate({
        where: { AND: [where, { status: LessonStatus.COMPLETED }] },
        _sum: { teacherPay: true },
        _count: { _all: true },
      }),
      this.prisma.lesson.count({
        where: { AND: [where, { status: LessonStatus.CANCELED }] },
      }),
      this.prisma.lesson.count({ where: deletedWhere }),
      this.prisma.lesson.count({
        where: {
          AND: [
            where,
            {
              status: LessonStatus.COMPLETED,
              participants: {
                some: { attendance: AttendanceStatus.MISSED },
              },
            },
          ],
        },
      }),
    ]);

    return {
      items: lessons.map((lesson) => this.toLessonResponse(lesson)),
      total,
      limit: query.limit,
      offset: query.offset,
      summary: {
        lessonsCount: completedSummary._count._all,
        teacherPayTotal: (
          completedSummary._sum.teacherPay ?? new Prisma.Decimal(0)
        ).toFixed(2),
        missedCount,
        canceledCount,
        deletedCount,
      },
    };
  }

  async getLesson(
    session: OrganizationSession,
    id: string,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const lesson = await this.findLesson(organizationId, id, scope);

    return this.toLessonResponse(lesson);
  }

  async createLesson(
    session: OrganizationSession,
    dto: CreateLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const startsAt = new Date(dto.startsAt);

    if (scope && dto.teacherId !== scope.teacherId) {
      throw new ForbiddenException('Teachers can register only own lessons');
    }

    if (startsAt.getTime() > Date.now()) {
      throw new BadRequestException('startsAt cannot be in the future');
    }

    const [student, teacher] = await Promise.all([
      this.prisma.student.findFirst({
        where: { id: dto.studentId, organizationId },
        select: {
          id: true,
          status: true,
          lessonDuration: true,
          // Достаточно знать, закреплён ли ученик за преподавателем из scope
          teachers: scope
            ? {
                where: { teacherId: scope.teacherId },
                select: { teacherId: true },
              }
            : false,
        },
      }),
      this.prisma.teacher.findFirst({
        where: { id: dto.teacherId, organizationId },
        select: { id: true, isActive: true },
      }),
    ]);

    if (!student) {
      throw new BadRequestException('Student not found');
    }

    if (student.status === StudentStatus.ARCHIVED) {
      throw new BadRequestException('Student is archived');
    }

    // Преподаватель вносит занятия только закреплённым за ним ученикам
    if (scope && !student.teachers?.length) {
      throw new ForbiddenException('Student is not assigned to this teacher');
    }

    if (!teacher) {
      throw new BadRequestException('Teacher not found');
    }

    if (!teacher.isActive) {
      throw new BadRequestException('Teacher is archived');
    }

    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: {
        timezone: true,
        lessonDurations: true,
        defaultLessonDuration: true,
        missedLessonPayNumerator: true,
        missedLessonPayDenominator: true,
      },
    });
    const { timezone } = organization;

    const studentDuration = resolveStudentLessonDuration(student, organization);
    const durationMin = dto.durationMin ?? studentDuration;

    // От длительности зависит оплата, поэтому её задаёт школа в карточке ученика
    if (scope && durationMin !== studentDuration) {
      throw new ForbiddenException(
        'Teachers cannot change the lesson duration',
      );
    }

    assertLessonDurationAllowed(
      durationMin,
      organization.lessonDurations,
      student.lessonDuration,
    );

    const missed = dto.attendance === AttendanceStatus.MISSED;
    // Доля фиксируется в занятии: смена настройки школы не трогает прошлое
    const missedPayShare: PayShare | null = missed
      ? this.organizationMissedShare(organization)
      : null;

    if (scope) {
      if (startsAt < teacherEarliestLessonStart(timezone)) {
        throw new BadRequestException(
          'startsAt is too far in the past; older lessons are registered by a manager',
        );
      }
    }

    let lesson: LessonWithRelations;

    try {
      lesson = await this.prisma.$transaction(async (tx) => {
        await assertPeriodsOpen(tx, organizationId, [startsAt]);

        const teacherRate = await this.getRateForLesson(
          tx,
          teacher.id,
          startsAt,
          timezone,
        );

        await lockStudent(tx, dto.studentId);

        const created = await tx.lesson.create({
          data: {
            organizationId,
            teacherId: teacher.id,
            startsAt,
            endsAt: new Date(startsAt.getTime() + durationMin * MINUTE_MS),
            status: LessonStatus.COMPLETED,
            topic: dto.topic ?? null,
            homework: dto.homework ?? null,
            teacherRate,
            teacherPay: calculateTeacherPay(
              teacherRate,
              durationMin,
              missedPayShare,
            ),
            missedPayNumerator: missedPayShare?.numerator ?? null,
            missedPayDenominator: missedPayShare?.denominator ?? null,
            completedAt: new Date(),
            participants: {
              create: {
                organizationId,
                studentId: dto.studentId,
                attendance: missed
                  ? AttendanceStatus.MISSED
                  : AttendanceStatus.ATTENDED,
              },
            },
          },
        });

        await this.chargeStudent(tx, {
          organizationId,
          studentId: dto.studentId,
          lessonId: created.id,
          userId: session.user.id,
        });

        const held = await tx.lesson.findUniqueOrThrow({
          where: { id: created.id },
          include: lessonInclude,
        });

        await enqueueLessonHeldNotifications(
          tx,
          organizationId,
          dto.studentId,
          { ...held, missed },
        );

        return held;
      });
    } catch (error) {
      if (this.isTeacherOverlapError(error)) {
        throw new ConflictException(
          'Teacher already has a lesson at this time',
        );
      }

      throw error;
    }

    return this.toLessonResponse(lesson);
  }

  /** Занятия календаря: запланированные и проведённые, без отменённых. */
  async getCalendar(
    session: OrganizationSession,
    query: LessonCalendarQueryDto,
  ): Promise<LessonCalendarResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const { timezone } = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { timezone: true },
    });
    const where: Prisma.LessonWhereInput = {
      organizationId,
      // Преподаватель видит только свои занятия, какой бы фильтр ни прислал
      teacherId: scope?.teacherId ?? query.teacherId,
    };

    const [lessons, unmarked] = await this.prisma.$transaction([
      this.prisma.lesson.findMany({
        where: {
          ...where,
          status: { in: [LessonStatus.SCHEDULED, LessonStatus.COMPLETED] },
          startsAt: {
            gte: this.startOfDay(query.from, timezone),
            lt: this.startOfDay(this.nextDay(query.to), timezone),
          },
        },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
        include: lessonInclude,
      }),
      this.prisma.lesson.aggregate({
        where: {
          ...where,
          status: LessonStatus.SCHEDULED,
          endsAt: { lte: new Date() },
        },
        _count: { _all: true },
        _min: { startsAt: true },
      }),
    ]);

    return {
      items: lessons.map((lesson) => this.toLessonResponse(lesson)),
      unmarked: {
        count: unmarked._count._all,
        oldestStartsAt: unmarked._min.startsAt?.toISOString() ?? null,
      },
    };
  }

  /** Планирует занятие. Списание и начисление — только при отметке. */
  async scheduleLesson(
    session: OrganizationSession,
    dto: ScheduleLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const startsAt = this.parsePlannedStart(dto.startsAt);

    const student = await this.prisma.student.findFirst({
      where: { id: dto.studentId, organizationId },
      select: { status: true, lessonDuration: true },
    });

    if (!student) {
      throw new BadRequestException('Student not found');
    }

    if (student.status === StudentStatus.ARCHIVED) {
      throw new BadRequestException('Student is archived');
    }

    await this.assertActiveTeacher(organizationId, dto.teacherId);
    await this.assertSchoolDuration(
      organizationId,
      dto.durationMin,
      student.lessonDuration,
    );

    const lesson = await this.withOverlapError(() =>
      this.prisma.lesson.create({
        data: {
          organizationId,
          teacherId: dto.teacherId,
          startsAt,
          endsAt: new Date(startsAt.getTime() + dto.durationMin * MINUTE_MS),
          status: LessonStatus.SCHEDULED,
          topic: dto.topic || null,
          participants: {
            create: { organizationId, studentId: dto.studentId },
          },
        },
        include: lessonInclude,
      }),
    );

    return this.toLessonResponse(lesson);
  }

  /**
   * Отмечает запланированное занятие проведённым или пропущенным. С этого
   * момента оно ничем не отличается от внесённого по факту: списание или
   * долг, начисление по текущей ставке, уведомления.
   */
  async completeLesson(
    session: OrganizationSession,
    id: string,
    dto: CompleteLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const { startsAt, teacherId } = await this.findLesson(
      organizationId,
      id,
      scope,
    );

    if (startsAt.getTime() > Date.now()) {
      throw new BadRequestException('Lesson has not started yet');
    }

    const missed = dto.attendance === AttendanceStatus.MISSED;

    const held = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [startsAt]);

      const rates = await lockTeacherRates(tx, teacherId, 'share');

      // Статус в условии: второе нажатие или параллельная отмена не пройдут.
      // Строка занятия блокируется раньше ученика — как в cancelLesson
      const { count } = await tx.lesson.updateMany({
        where: {
          id,
          organizationId,
          status: LessonStatus.SCHEDULED,
          startsAt,
          teacherId,
        },
        data: { status: LessonStatus.COMPLETED, completedAt: new Date() },
      });

      if (count === 0) {
        throw this.notPlannedException();
      }

      const lesson = await tx.lesson.findUniqueOrThrow({
        where: { id },
        select: {
          startsAt: true,
          endsAt: true,
          participants: { select: { studentId: true } },
          organization: {
            select: {
              timezone: true,
              missedLessonPayNumerator: true,
              missedLessonPayDenominator: true,
            },
          },
        },
      });
      const missedPayShare = missed
        ? this.organizationMissedShare(lesson.organization)
        : null;
      // Ставка на дату занятия, а не на день отметки
      const teacherRate = this.rateForLesson(
        rates,
        lesson.startsAt,
        lesson.organization.timezone,
      );

      await tx.lesson.update({
        where: { id },
        data: {
          teacherRate,
          teacherPay: calculateTeacherPay(
            teacherRate,
            Math.round(
              (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
            ),
            missedPayShare,
          ),
          missedPayNumerator: missedPayShare?.numerator ?? null,
          missedPayDenominator: missedPayShare?.denominator ?? null,
          topic: dto.topic === undefined ? undefined : dto.topic || null,
          homework:
            dto.homework === undefined ? undefined : dto.homework || null,
        },
      });
      await tx.lessonParticipant.updateMany({
        where: { lessonId: id },
        data: { attendance: dto.attendance },
      });

      for (const { studentId } of lesson.participants) {
        await lockStudent(tx, studentId);
        await this.chargeStudent(tx, {
          organizationId,
          studentId,
          lessonId: id,
          userId: session.user.id,
        });
      }

      const result = await tx.lesson.findUniqueOrThrow({
        where: { id },
        include: lessonInclude,
      });

      for (const { studentId } of lesson.participants) {
        await enqueueLessonHeldNotifications(tx, organizationId, studentId, {
          ...result,
          missed,
        });
      }

      return result;
    });

    return this.toLessonResponse(held);
  }

  /**
   * Переносит запланированное занятие: исходное остаётся в истории со
   * статусом «Перенесено», на новое время создаётся новое. Возвращает новое.
   */
  async rescheduleLesson(
    session: OrganizationSession,
    id: string,
    dto: RescheduleLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const lesson = await this.findLesson(organizationId, id);
    const startsAt = this.parsePlannedStart(dto.startsAt);
    const currentDurationMin = Math.round(
      (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
    );
    const durationMin = dto.durationMin ?? currentDurationMin;
    const teacherId = dto.teacherId ?? lesson.teacherId;

    await this.assertActiveTeacher(organizationId, teacherId);

    // Прежнюю длительность школа могла отключить — перенос её не меняет
    if (durationMin !== currentDurationMin) {
      await this.assertSchoolDuration(organizationId, durationMin);
    }

    const moved = await this.withOverlapError(() =>
      this.prisma.$transaction(async (tx) => {
        // Сначала освобождаем прежнее время: новое может с ним пересекаться
        const { count } = await tx.lesson.updateMany({
          where: { id, organizationId, status: LessonStatus.SCHEDULED },
          data: { status: LessonStatus.RESCHEDULED },
        });

        if (count === 0) {
          throw this.notPlannedException();
        }

        return tx.lesson.create({
          data: {
            organizationId,
            teacherId,
            startsAt,
            endsAt: new Date(startsAt.getTime() + durationMin * MINUTE_MS),
            status: LessonStatus.SCHEDULED,
            rescheduledFromId: id,
            meetingUrl: lesson.meetingUrl,
            topic: lesson.topic,
            participants: {
              create: lesson.participants.map(({ student }) => ({
                organizationId,
                studentId: student.id,
              })),
            },
          },
          include: lessonInclude,
        });
      }),
    );

    return this.toLessonResponse(moved);
  }

  // Списания и начисления ещё не было, поэтому закрытый месяц не мешает
  private async cancelScheduledLesson(
    id: string,
    dto: CancelLessonDto,
  ): Promise<LessonResponseDto> {
    const { count } = await this.prisma.lesson.updateMany({
      where: { id, status: LessonStatus.SCHEDULED },
      data: {
        status: LessonStatus.CANCELED,
        cancelReason: dto.reason ?? null,
      },
    });

    if (count === 0) {
      throw this.notPlannedException();
    }

    return this.toLessonResponse(
      await this.prisma.lesson.findUniqueOrThrow({
        where: { id },
        include: lessonInclude,
      }),
    );
  }

  async updateLesson(
    session: OrganizationSession,
    id: string,
    dto: UpdateLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const lesson = await this.findLesson(organizationId, id, scope);

    if (lesson.status !== LessonStatus.COMPLETED) {
      throw new ConflictException('Only held lessons can be edited');
    }

    const startsAt = dto.startsAt ? new Date(dto.startsAt) : lesson.startsAt;

    if (startsAt.getTime() > Date.now()) {
      throw new BadRequestException('startsAt cannot be in the future');
    }

    const currentDurationMin = Math.round(
      (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
    );
    const durationMin = dto.durationMin ?? currentDurationMin;

    // Прежнюю длительность не проверяем: школа могла отключить её позже,
    // а у старого урока всё равно должны правиться тема и домашнее задание
    if (durationMin !== currentDurationMin) {
      const { lessonDurations } =
        await this.prisma.organization.findUniqueOrThrow({
          where: { id: organizationId },
          select: { lessonDurations: true },
        });

      assertLessonDurationAllowed(durationMin, lessonDurations);
    }

    const teacherChanged =
      dto.teacherId !== undefined && dto.teacherId !== lesson.teacherId;
    const currentAttendance = lesson.participants[0]?.attendance;
    const attendanceChanged =
      dto.attendance !== undefined &&
      currentAttendance !== undefined &&
      dto.attendance !== currentAttendance;
    const timeChanged =
      startsAt.getTime() !== lesson.startsAt.getTime() ||
      startsAt.getTime() + durationMin * MINUTE_MS !== lesson.endsAt.getTime();

    // Время, длительность и преподавателя меняет только менеджер:
    // от них зависят начисление и списание
    if (scope && (teacherChanged || timeChanged || attendanceChanged)) {
      throw new ForbiddenException('Teachers can edit only topic and homework');
    }

    // У выплаченного занятия можно править только тему и домашнее задание
    const changesPay =
      teacherChanged || !lesson.teacherRate || timeChanged || attendanceChanged;

    if (changesPay && lesson.payoutExpenseId) {
      throw this.paidOutException();
    }

    const teacherId = dto.teacherId ?? lesson.teacherId;

    if (teacherChanged) {
      await this.assertActiveTeacher(organizationId, teacherId);
    }

    // Доля за пропуск: прежняя, если отметка не менялась; при новой
    // отметке «пропущено» — текущая настройка школы
    let missedPayShare: PayShare | null = this.lessonMissedShare(lesson);

    if (attendanceChanged) {
      missedPayShare =
        dto.attendance === AttendanceStatus.MISSED
          ? this.organizationMissedShare(
              await this.prisma.organization.findUniqueOrThrow({
                where: { id: organizationId },
                select: {
                  missedLessonPayNumerator: true,
                  missedLessonPayDenominator: true,
                },
              }),
            )
          : null;
    }

    let updated: LessonWithRelations;

    try {
      updated = await this.prisma.$transaction(async (tx) => {
        // Тему и домашнее задание можно править и в закрытом месяце
        if (teacherChanged || timeChanged || attendanceChanged) {
          await assertPeriodsOpen(tx, organizationId, [
            lesson.startsAt,
            startsAt,
          ]);
        }

        // Без изменения оплаты начисление не трогаем: его мог параллельно
        // пересчитать администратор, сменив ставку
        const pay = changesPay
          ? await this.recalculatePay(tx, {
              lesson,
              teacherId,
              startsAt,
              durationMin,
              missedPayShare,
            })
          : {};

        // Условия защищают от параллельной отмены и выплаты
        const { count } = await tx.lesson.updateMany({
          where: {
            id,
            organizationId,
            status: LessonStatus.COMPLETED,
            payoutExpenseId: changesPay ? null : undefined,
          },
          data: {
            teacherId: dto.teacherId,
            startsAt,
            endsAt: new Date(startsAt.getTime() + durationMin * MINUTE_MS),
            ...pay,
            topic: dto.topic === undefined ? undefined : dto.topic || null,
            homework:
              dto.homework === undefined ? undefined : dto.homework || null,
          },
        });

        if (count === 0) {
          throw new ConflictException(
            'Only held lessons not included in a payout can be edited',
          );
        }

        if (attendanceChanged && dto.attendance) {
          await tx.lessonParticipant.updateMany({
            where: { lessonId: id },
            data: { attendance: dto.attendance },
          });
        }

        return tx.lesson.findUniqueOrThrow({
          where: { id },
          include: lessonInclude,
        });
      });
    } catch (error) {
      if (this.isTeacherOverlapError(error)) {
        throw new ConflictException(
          'Teacher already has a lesson at this time',
        );
      }

      throw error;
    }

    return this.toLessonResponse(updated);
  }

  async cancelLesson(
    session: OrganizationSession,
    id: string,
    dto: CancelLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const lesson = await this.findLesson(organizationId, id);

    if (lesson.payoutExpenseId) {
      throw this.paidOutException();
    }

    if (lesson.status === LessonStatus.SCHEDULED) {
      return this.cancelScheduledLesson(lesson.id, dto);
    }

    const canceled = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [lesson.startsAt]);

      // Условие payoutExpenseId: null защищает от параллельной выплаты
      const { count } = await tx.lesson.updateMany({
        where: {
          id,
          organizationId,
          status: LessonStatus.COMPLETED,
          payoutExpenseId: null,
        },
        data: {
          status: LessonStatus.CANCELED,
          cancelReason: dto.reason ?? null,
        },
      });

      if (count === 0) {
        throw new ConflictException(
          'Only held lessons not included in a payout can be canceled',
        );
      }

      await this.restoreDeductedLessons(
        tx,
        organizationId,
        id,
        session.user.id,
        `Отмена занятия ${id}`,
      );

      return tx.lesson.findUniqueOrThrow({
        where: { id },
        include: lessonInclude,
      });
    });

    return this.toLessonResponse(canceled);
  }

  async deleteLesson(
    session: OrganizationSession,
    id: string,
    dto: DeleteLessonDto,
  ): Promise<LessonResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const lesson = await this.findLesson(organizationId, id);

    // У отменённого занятия списание уже возвращено, у проведённого — возвращаем
    if (
      lesson.status !== LessonStatus.COMPLETED &&
      lesson.status !== LessonStatus.CANCELED
    ) {
      throw new ConflictException(
        'Only held or canceled lessons can be deleted',
      );
    }

    if (lesson.payoutExpenseId) {
      throw this.paidOutException();
    }

    const deleted = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [lesson.startsAt]);

      // Условия защищают от параллельной отмены, удаления или выплаты
      const { count } = await tx.lesson.updateMany({
        where: {
          id,
          organizationId,
          status: lesson.status,
          payoutExpenseId: null,
        },
        data: {
          status: LessonStatus.DELETED,
          deleteReason: dto.reason,
          deletedAt: new Date(),
          deletedByUserId: session.user.id,
        },
      });

      if (count === 0) {
        throw new ConflictException(
          'Only held or canceled lessons can be deleted',
        );
      }

      if (lesson.status === LessonStatus.COMPLETED) {
        await this.restoreDeductedLessons(
          tx,
          organizationId,
          id,
          session.user.id,
          `Удаление занятия ${id}: ${dto.reason}`,
        );
      }

      return tx.lesson.findUniqueOrThrow({
        where: { id },
        include: lessonInclude,
      });
    });

    return this.toLessonResponse(deleted);
  }

  /**
   * Возвращает занятие в те пакеты, из которых оно было списано, а если
   * оно было в долг и ещё не оплачено — снимает долг. Вернувшееся в пакет
   * занятие сразу гасит другие долги ученика, если они есть.
   */
  private async restoreDeductedLessons(
    tx: Prisma.TransactionClient,
    organizationId: string,
    lessonId: string,
    userId: string,
    comment: string,
  ): Promise<void> {
    const participants = await tx.lessonParticipant.findMany({
      where: { lessonId },
      select: { studentId: true },
    });

    for (const { studentId } of participants) {
      await lockStudent(tx, studentId);
    }

    // Непогашенный долг просто исчезает: списывать было нечего
    await tx.lessonDebt.deleteMany({ where: { lessonId, settledAt: null } });

    const usages = await tx.subscriptionUsage.findMany({
      where: { lessonId, type: SubscriptionUsageType.LESSON },
      select: { subscriptionId: true, studentId: true },
    });

    for (const usage of usages) {
      const { count: restored } = await tx.studentSubscription.updateMany({
        where: {
          id: usage.subscriptionId,
          status: { not: SubscriptionStatus.CANCELED },
        },
        data: {
          lessonsLeft: { increment: 1 },
          status: SubscriptionStatus.ACTIVE,
        },
      });

      if (restored === 0) {
        continue;
      }

      // lessonId не указываем: пара (lessonId, studentId) уже занята списанием
      await tx.subscriptionUsage.create({
        data: {
          organizationId,
          subscriptionId: usage.subscriptionId,
          studentId: usage.studentId,
          type: SubscriptionUsageType.ADJUSTMENT,
          lessonsDelta: 1,
          comment,
          createdByUserId: userId,
        },
      });

      await settleLessonDebts(tx, {
        organizationId,
        studentId: usage.studentId,
        subscriptionId: usage.subscriptionId,
        userId,
      });
    }
  }

  private parsePlannedStart(value: string): Date {
    const startsAt = new Date(value);

    if (startsAt.getTime() <= Date.now()) {
      throw new BadRequestException('startsAt must be in the future');
    }

    return startsAt;
  }

  private async assertActiveTeacher(
    organizationId: string,
    teacherId: string,
  ): Promise<void> {
    const teacher = await this.prisma.teacher.findFirst({
      where: { id: teacherId, organizationId },
      select: { isActive: true },
    });

    if (!teacher) {
      throw new BadRequestException('Teacher not found');
    }

    if (!teacher.isActive) {
      throw new BadRequestException('Teacher is archived');
    }
  }

  private async assertSchoolDuration(
    organizationId: string,
    durationMin: number,
    studentDuration: number | null = null,
  ): Promise<void> {
    const { lessonDurations } =
      await this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { lessonDurations: true },
      });

    assertLessonDurationAllowed(durationMin, lessonDurations, studentDuration);
  }

  private async withOverlapError<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (this.isTeacherOverlapError(error)) {
        throw new ConflictException(
          'Teacher already has a lesson at this time',
        );
      }

      throw error;
    }
  }

  private notPlannedException(): ConflictException {
    return new ConflictException('Lesson is no longer planned');
  }

  /**
   * Списывает проведённое занятие у ученика, а без оплаченного остатка
   * записывает его в долг. Вызывающий код держит lockStudent.
   */
  private async chargeStudent(
    tx: Prisma.TransactionClient,
    {
      organizationId,
      studentId,
      lessonId,
      userId,
    }: {
      organizationId: string;
      studentId: string;
      lessonId: string;
      userId: string;
    },
  ): Promise<void> {
    const subscriptionId = await this.deductLesson(tx, studentId);

    if (!subscriptionId) {
      await tx.lessonDebt.create({
        data: {
          organizationId,
          studentId,
          lessonId,
          createdByUserId: userId,
        },
      });
      return;
    }

    await tx.subscriptionUsage.create({
      data: {
        organizationId,
        subscriptionId,
        studentId,
        lessonId,
        type: SubscriptionUsageType.LESSON,
        lessonsDelta: -1,
        createdByUserId: userId,
      },
    });
  }

  /**
   * Списывает одно занятие с самого раннего активного пакета ученика (FIFO).
   * Возвращает null, если оплаченных занятий нет — тогда занятие идёт в долг.
   * Вызывающий код держит lockStudent.
   */
  private async deductLesson(
    tx: Prisma.TransactionClient,
    studentId: string,
  ): Promise<string | null> {
    const subscription = await tx.studentSubscription.findFirst({
      where: {
        studentId,
        status: SubscriptionStatus.ACTIVE,
        lessonsLeft: { gt: 0 },
      },
      orderBy: [{ purchasedOn: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });

    if (!subscription) {
      return null;
    }

    // Условие lessonsLeft > 0 защищает от параллельного списания последнего занятия
    const { count } = await tx.studentSubscription.updateMany({
      where: {
        id: subscription.id,
        status: SubscriptionStatus.ACTIVE,
        lessonsLeft: { gt: 0 },
      },
      data: { lessonsLeft: { decrement: 1 } },
    });

    if (count === 0) {
      throw this.noLessonsLeftException();
    }

    await tx.studentSubscription.updateMany({
      where: { id: subscription.id, lessonsLeft: 0 },
      data: { status: SubscriptionStatus.EXHAUSTED },
    });

    return subscription.id;
  }

  private async findLesson(
    organizationId: string,
    id: string,
    scope: TeacherScope = null,
  ): Promise<LessonWithRelations> {
    // Чужое занятие для преподавателя выглядит как несуществующее
    const lesson = await this.prisma.lesson.findFirst({
      where: { id, organizationId, teacherId: scope?.teacherId },
      include: lessonInclude,
    });

    if (!lesson) {
      throw new NotFoundException('Lesson not found');
    }

    return lesson;
  }

  private getScope(
    organizationId: string,
    session: OrganizationSession,
  ): Promise<TeacherScope> {
    return resolveTeacherScope(this.prisma, organizationId, session);
  }

  // Пересечение ловит exclusion constraint в БД, поэтому гонки не страшны
  private isTeacherOverlapError(error: unknown): boolean {
    return (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.message.includes('lessons_teacher_no_overlap')
    );
  }

  private paidOutException(): ConflictException {
    return new ConflictException(
      'Lesson is included in a teacher payout; cancel the payout first',
    );
  }

  private noLessonsLeftException(): ConflictException {
    return new ConflictException('Student has no paid lessons left');
  }

  private nextDay(date: string): string {
    const next = new Date(`${date}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);

    return next.toISOString().slice(0, 10);
  }

  // Полночь даты в указанном часовом поясе, переведённая в UTC
  private startOfDay(date: string, timezone: string): Date {
    const utcMidnight = new Date(`${date}T00:00:00.000Z`);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(utcMidnight);
    const get = (type: string) =>
      Number(parts.find((part) => part.type === type)?.value);
    const zoned = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour'),
      get('minute'),
    );

    return new Date(utcMidnight.getTime() - (zoned - utcMidnight.getTime()));
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }

  /**
   * Начисление после правки занятия. Ставка остаётся зафиксированной, пока
   * не сменился преподаватель или занятие не перенесли на дату, где действует
   * другая ставка: иначе правка времени отменяла бы решение «не пересчитывать».
   */
  private async recalculatePay(
    tx: Prisma.TransactionClient,
    change: {
      lesson: { id: string; teacherId: string; startsAt: Date };
      teacherId: string;
      startsAt: Date;
      durationMin: number;
      missedPayShare: PayShare | null;
    },
  ) {
    const { lesson, teacherId, startsAt, durationMin, missedPayShare } = change;

    // Прежнего преподавателя блокируем тоже: пересчёт его ставки
    // не должен задеть занятие, которое уходит к другому
    const ratesByTeacher = new Map<
      string,
      Awaited<ReturnType<typeof lockTeacherRates>>
    >();

    for (const id of [...new Set([lesson.teacherId, teacherId])].sort()) {
      ratesByTeacher.set(id, await lockTeacherRates(tx, id, 'share'));
    }

    const rates = ratesByTeacher.get(teacherId) ?? [];
    // Перечитываем под блокировкой: ставку могли пересчитать только что
    const current = await tx.lesson.findUniqueOrThrow({
      where: { id: lesson.id },
      select: {
        teacherRate: true,
        organization: { select: { timezone: true } },
      },
    });
    const { timezone } = current.organization;
    const before = rateOn(rates, schoolToday(timezone, lesson.startsAt));
    const after = rateOn(rates, schoolToday(timezone, startsAt));
    const keepRate = teacherId === lesson.teacherId && before?.id === after?.id;
    const teacherRate =
      keepRate && current.teacherRate
        ? current.teacherRate
        : this.rateForLesson(rates, startsAt, timezone);

    return {
      teacherRate,
      teacherPay: calculateTeacherPay(teacherRate, durationMin, missedPayShare),
      missedPayNumerator: missedPayShare?.numerator ?? null,
      missedPayDenominator: missedPayShare?.denominator ?? null,
    };
  }

  private async getRateForLesson(
    tx: Prisma.TransactionClient,
    teacherId: string,
    startsAt: Date,
    timezone: string,
  ): Promise<Prisma.Decimal> {
    const rates = await lockTeacherRates(tx, teacherId, 'share');

    return this.rateForLesson(rates, startsAt, timezone);
  }

  private rateForLesson(
    rates: Awaited<ReturnType<typeof lockTeacherRates>>,
    startsAt: Date,
    timezone: string,
  ): Prisma.Decimal {
    const rate = rateOn(rates, schoolToday(timezone, startsAt));

    if (!rate) {
      throw new ConflictException('Teacher has no hourly rate');
    }

    return rate.hourlyRate;
  }

  private organizationMissedShare(organization: {
    missedLessonPayNumerator: number;
    missedLessonPayDenominator: number;
  }): PayShare {
    return {
      numerator: organization.missedLessonPayNumerator,
      denominator: organization.missedLessonPayDenominator,
    };
  }

  private lessonMissedShare(lesson: {
    missedPayNumerator: number | null;
    missedPayDenominator: number | null;
  }): PayShare | null {
    if (lesson.missedPayNumerator === null || !lesson.missedPayDenominator) {
      return null;
    }

    return {
      numerator: lesson.missedPayNumerator,
      denominator: lesson.missedPayDenominator,
    };
  }

  private toAttendance(
    attendance: AttendanceStatus | undefined,
  ): LessonResponseDto['attendance'] {
    if (attendance === AttendanceStatus.MISSED) {
      return 'MISSED';
    }

    // PLANNED — занятие ещё не отмечено
    return attendance === AttendanceStatus.ATTENDED ? 'ATTENDED' : null;
  }

  private toLessonResponse(lesson: LessonWithRelations): LessonResponseDto {
    return {
      id: lesson.id,
      startsAt: lesson.startsAt.toISOString(),
      durationMin: Math.round(
        (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
      ),
      status: lesson.status,
      scheduleRuleId: lesson.scheduleRuleId,
      student: lesson.participants[0]?.student ?? null,
      teacher: lesson.teacher,
      teacherRate: lesson.teacherRate?.toFixed(2) ?? null,
      teacherPay: lesson.teacherPay?.toFixed(2) ?? null,
      attendance: this.toAttendance(lesson.participants[0]?.attendance),
      missedPayShare: this.lessonMissedShare(lesson),
      payoutExpenseId: lesson.payoutExpenseId,
      currency: lesson.organization.currency,
      topic: lesson.topic,
      homework: lesson.homework,
      cancelReason: lesson.cancelReason,
      deleteReason: lesson.deleteReason,
      deletedAt: lesson.deletedAt?.toISOString() ?? null,
      deletedBy: lesson.deletedBy,
      debt: lesson.debts[0]
        ? {
            settledAt: lesson.debts[0].settledAt?.toISOString() ?? null,
          }
        : null,
      createdAt: lesson.createdAt.toISOString(),
    };
  }
}
