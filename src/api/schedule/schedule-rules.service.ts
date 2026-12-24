import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import { StudentStatus } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { addDays, schoolToday } from '../dashboard/school-date.js';
import { assertLessonDurationAllowed } from '../shared/lesson-duration.js';
import { resolveTeacherScope } from '../shared/teacher-scope.js';
import {
  isOnVacation,
  loadVacationPeriods,
  type VacationPeriod,
} from '../shared/vacation.js';
import type {
  CreateScheduleRulesDto,
  EndScheduleRuleDto,
  ScheduleRuleListResponseDto,
  UpdateScheduleRuleDto,
} from './dto/schedule-rule.dto.js';
import { scheduleSlots, zonedTime } from './schedule-slots.js';
import {
  dateOnly,
  fillStudentSchedule,
  FREE_LESSON_STATUSES,
  lockStudentSchedule,
  lockTeachers,
  removeFutureRuleLessons,
  toSlotRule,
} from './student-schedule.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

type Tx = Prisma.TransactionClient;

type RuleTime = {
  teacherId: string;
  weekday: number;
  startTime: string;
  durationMin: number;
  timezone: string;
  validFrom: string;
};

const MINUTE_MS = 60_000;
const MAX_START_DAYS_AHEAD = 365;

const ruleInclude = {
  teacher: { select: { id: true, fullName: true } },
} satisfies Prisma.ScheduleRuleInclude;

type RuleWithTeacher = Prisma.ScheduleRuleGetPayload<{
  include: typeof ruleInclude;
}>;

@Injectable()
export class ScheduleRulesService {
  constructor(private readonly prisma: PrismaService) {}

  async listRules(
    session: OrganizationSession,
    studentId: string,
  ): Promise<ScheduleRuleListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    // Преподаватель видит только своё расписание с этим учеником
    const scope = await resolveTeacherScope(
      this.prisma,
      organizationId,
      session,
    );

    return this.getSchedule(organizationId, studentId, scope?.teacherId);
  }

  /** Добавляет еженедельные занятия и сразу ставит их в календарь. */
  async createRules(
    session: OrganizationSession,
    dto: CreateScheduleRulesDto,
  ): Promise<ScheduleRuleListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const organization = await this.getOrganization(organizationId);
    const { timezone } = organization;

    this.assertStartDay(dto.validFrom, timezone);
    await this.prisma.$transaction(async (tx) => {
      const student = await this.lockStudent(tx, organizationId, dto.studentId);
      assertLessonDurationAllowed(
        dto.durationMin,
        organization.lessonDurations,
        student.lessonDuration,
      );
      await this.assertTeacher(tx, organizationId, dto.teacherId);

      const ids: string[] = [];

      for (const weekday of dto.weekdays) {
        ids.push(
          await this.insertRule(tx, organizationId, dto.studentId, {
            teacherId: dto.teacherId,
            weekday,
            startTime: dto.startTime,
            durationMin: dto.durationMin,
            timezone,
            validFrom: dto.validFrom,
          }),
        );
      }

      await fillStudentSchedule(tx, dto.studentId);
      await this.assertNotFullyBusy(tx, dto.studentId, ids);
    });

    return this.getSchedule(organizationId, dto.studentId);
  }

  /**
   * Меняет все занятия начиная с даты: прежнее правило закрывается накануне,
   * дальше действует новое. Перенесённые вручную занятия не трогаются.
   */
  async updateRule(
    session: OrganizationSession,
    id: string,
    dto: UpdateScheduleRuleDto,
  ): Promise<ScheduleRuleListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const organization = await this.getOrganization(organizationId);
    const { studentId } = await this.findRule(this.prisma, organizationId, id);

    this.assertStartDay(dto.from, organization.timezone);

    await this.prisma.$transaction(async (tx) => {
      const student = await this.lockStudent(tx, organizationId, studentId);
      const rule = await this.findRule(tx, organizationId, id);
      this.assertNotEnded(rule, dto.from);

      const teacherId = dto.teacherId ?? rule.teacherId;
      const durationMin = dto.durationMin ?? rule.durationMin;

      await lockTeachers(tx, [rule.teacherId, teacherId]);
      await this.assertTeacher(tx, organizationId, teacherId);

      // Прежнюю длительность школа могла отключить — она остаётся
      if (durationMin !== rule.durationMin) {
        assertLessonDurationAllowed(
          durationMin,
          organization.lessonDurations,
          student.lessonDuration,
        );
      }

      const weekday = dto.weekday ?? rule.weekday;
      const newRuleId = await this.insertRule(
        tx,
        organizationId,
        studentId,
        {
          teacherId,
          weekday,
          startTime: dto.startTime ?? toSlotRule(rule).startTime,
          durationMin,
          timezone: organization.timezone,
          validFrom: dto.from,
        },
        { replacedId: id, validTo: rule.validTo },
      );

      await this.removeLessons(tx, rule, dto.from);

      // День недели прежний — прошедшее сегодня, отменённые и перенесённые
      // вручную занятия считаются и в новом расписании: второго на ту же
      // дату не появится
      if (weekday === rule.weekday) {
        await tx.lesson.updateMany({
          where: {
            scheduleRuleId: id,
            startsAt: { gte: zonedTime(dto.from, '00:00', rule.timezone) },
          },
          data: { scheduleRuleId: newRuleId },
        });
      }

      await this.closeRule(tx, rule, dto.from);
      await fillStudentSchedule(tx, studentId);
      await this.assertNotFullyBusy(tx, studentId, [newRuleId]);
    });

    return this.getSchedule(organizationId, studentId);
  }

  /** Заканчивает расписание: занятий по нему начиная с даты не будет. */
  async endRule(
    session: OrganizationSession,
    id: string,
    dto: EndScheduleRuleDto,
  ): Promise<ScheduleRuleListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const { timezone } = await this.getOrganization(organizationId);
    const { studentId } = await this.findRule(this.prisma, organizationId, id);

    this.assertStartDay(dto.from, timezone);

    await this.prisma.$transaction(async (tx) => {
      await lockStudentSchedule(tx, studentId);
      const rule = await this.findRule(tx, organizationId, id);
      this.assertNotEnded(rule, dto.from);
      await this.removeLessons(tx, rule, dto.from);
      await this.closeRule(tx, rule, dto.from);
    });

    return this.getSchedule(organizationId, studentId);
  }

  private async removeLessons(
    tx: Tx,
    rule: { id: string; timezone: string },
    from: string,
  ): Promise<void> {
    const startOfDay = zonedTime(from, '00:00', rule.timezone);
    const now = new Date();

    await removeFutureRuleLessons(
      tx,
      { scheduleRuleId: rule.id },
      // Занятие ровно в полночь тоже входит в этот день
      startOfDay > now ? new Date(startOfDay.getTime() - 1) : now,
    );
  }

  private async closeRule(
    tx: Tx,
    rule: { id: string; validFrom: Date },
    from: string,
  ): Promise<void> {
    if (rule.validFrom >= dateOnly(from)) {
      // Ни дня не действовало; прошедшие занятия остаются без ссылки на него
      await tx.scheduleRule.delete({ where: { id: rule.id } });
    } else {
      await tx.scheduleRule.update({
        where: { id: rule.id },
        data: { validTo: dateOnly(addDays(from, -1)) },
      });
    }
  }

  private async insertRule(
    tx: Tx,
    organizationId: string,
    studentId: string,
    time: RuleTime,
    options: { replacedId?: string; validTo?: Date | null } = {},
  ): Promise<string> {
    await this.assertNoRuleOverlap(tx, time, options.replacedId);

    const { id } = await tx.scheduleRule.create({
      data: {
        organizationId,
        studentId,
        teacherId: time.teacherId,
        weekday: time.weekday,
        startTime: new Date(`1970-01-01T${time.startTime}:00.000Z`),
        durationMin: time.durationMin,
        timezone: time.timezone,
        validFrom: dateOnly(time.validFrom),
        validTo: options.validTo ?? null,
      },
      select: { id: true },
    });

    return id;
  }

  // Два постоянных занятия на одно время — ошибка сразу, а не список
  // пропущенных дат. Ученики на паузе и в архиве время не держат
  private async assertNoRuleOverlap(
    tx: Tx,
    time: RuleTime,
    replacedId?: string,
  ): Promise<void> {
    const rules = await tx.scheduleRule.findMany({
      where: {
        id: replacedId ? { not: replacedId } : undefined,
        teacherId: time.teacherId,
        weekday: time.weekday,
        timezone: time.timezone,
        OR: [{ validTo: null }, { validTo: { gte: dateOnly(time.validFrom) } }],
        student: { status: { in: [StudentStatus.ACTIVE, StudentStatus.LEAD] } },
      },
      select: { startTime: true, durationMin: true },
    });
    const start = Date.parse(`1970-01-01T${time.startTime}:00.000Z`);
    const end = start + time.durationMin * MINUTE_MS;

    const busy = rules.some((rule) => {
      const ruleStart = rule.startTime.getTime();

      return (
        ruleStart < end && start < ruleStart + rule.durationMin * MINUTE_MS
      );
    });

    if (busy) {
      throw new ConflictException(
        'Teacher already has a regular lesson at this time',
      );
    }
  }

  // Одна-две занятые даты — обычное дело, их покажет conflictDates.
  // Если занято всё, расписание не создало бы ни одного занятия
  private async assertNotFullyBusy(
    tx: Tx,
    studentId: string,
    ruleIds: string[],
  ): Promise<void> {
    const student = await tx.student.findUniqueOrThrow({
      where: { id: studentId },
      select: {
        status: true,
        organizationId: true,
        organization: { select: { timezone: true } },
      },
    });

    if (student.status === StudentStatus.PAUSED) {
      return;
    }

    // В каникулы занятий нет не потому, что преподаватель занят
    const vacations = await loadVacationPeriods(tx, {
      organizationId: student.organizationId,
      studentId,
      timezone: student.organization.timezone,
      now: new Date(),
    });

    const rules = await tx.scheduleRule.findMany({
      where: { id: { in: ruleIds } },
      include: {
        ...ruleInclude,
        _count: { select: { lessons: true } },
      },
    });

    if (
      rules.some(
        (rule) =>
          rule._count.lessons === 0 &&
          scheduleSlots(toSlotRule(rule)).filter(
            ({ startsAt }) => !isOnVacation(vacations, startsAt),
          ).length > 1,
      )
    ) {
      throw new ConflictException(
        'Teacher is busy at this time on all upcoming dates',
      );
    }
  }

  private async getSchedule(
    organizationId: string,
    studentId: string,
    teacherId?: string,
  ): Promise<ScheduleRuleListResponseDto> {
    const student = await this.prisma.student.findFirst({
      where: {
        id: studentId,
        organizationId,
        teachers: teacherId ? { some: { teacherId } } : undefined,
      },
      select: {
        status: true,
        organization: { select: { timezone: true } },
      },
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    const now = new Date();
    const today = dateOnly(schoolToday(student.organization.timezone, now));
    const rules = await this.prisma.scheduleRule.findMany({
      where: {
        studentId,
        teacherId,
        OR: [{ validTo: null }, { validTo: { gte: today } }],
      },
      include: ruleInclude,
      orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }, { validFrom: 'asc' }],
    });
    const plansLessons =
      student.status === StudentStatus.ACTIVE ||
      student.status === StudentStatus.LEAD;
    const conflicts = plansLessons
      ? await this.findConflicts(
          rules,
          await loadVacationPeriods(this.prisma, {
            organizationId,
            studentId,
            timezone: student.organization.timezone,
            now,
          }),
          now,
        )
      : new Map<string, string[]>();

    return {
      items: rules.map((rule) => {
        const { weekday, startTime, timezone, validFrom, validTo } =
          toSlotRule(rule);

        return {
          id: rule.id,
          teacher: rule.teacher,
          weekday,
          startTime,
          durationMin: rule.durationMin,
          timezone,
          validFrom,
          validTo,
          conflictDates: conflicts.get(rule.id) ?? [],
        };
      }),
    };
  }

  /** Даты, на которые занятие не встало: преподаватель в это время занят. */
  private async findConflicts(
    rules: RuleWithTeacher[],
    vacations: VacationPeriod[],
    now: Date,
  ): Promise<Map<string, string[]>> {
    const conflicts = new Map<string, string[]>();

    if (rules.length === 0) {
      return conflicts;
    }

    const [ownLessons, busyLessons] = await Promise.all([
      this.prisma.lesson.findMany({
        where: {
          scheduleRuleId: { in: rules.map((rule) => rule.id) },
          startsAt: { gt: now },
        },
        select: { scheduleRuleId: true, startsAt: true },
      }),
      this.prisma.lesson.findMany({
        where: {
          teacherId: { in: rules.map((rule) => rule.teacherId) },
          status: { notIn: FREE_LESSON_STATUSES },
          endsAt: { gt: now },
        },
        select: { teacherId: true, startsAt: true, endsAt: true },
      }),
    ]);

    for (const rule of rules) {
      const planned = new Set(
        ownLessons
          .filter((lesson) => lesson.scheduleRuleId === rule.id)
          .map((lesson) => schoolToday(rule.timezone, lesson.startsAt)),
      );
      const dates = scheduleSlots(toSlotRule(rule), now)
        .filter(({ date, startsAt }) => {
          const endsAt = new Date(
            startsAt.getTime() + rule.durationMin * MINUTE_MS,
          );

          return (
            !planned.has(date) &&
            !isOnVacation(vacations, startsAt) &&
            busyLessons.some(
              (lesson) =>
                lesson.teacherId === rule.teacherId &&
                lesson.startsAt < endsAt &&
                startsAt < lesson.endsAt,
            )
          );
        })
        .map(({ date }) => date);

      conflicts.set(rule.id, dates);
    }

    return conflicts;
  }

  private async lockStudent(
    tx: Tx,
    organizationId: string,
    studentId: string,
  ): Promise<{ lessonDuration: number | null }> {
    await lockStudentSchedule(tx, studentId);
    const student = await tx.student.findFirst({
      where: { id: studentId, organizationId },
      select: { status: true, lessonDuration: true },
    });

    if (!student) {
      throw new BadRequestException('Student not found');
    }

    if (student.status === StudentStatus.ARCHIVED) {
      throw new BadRequestException('Student is archived');
    }

    return student;
  }

  private async assertTeacher(
    tx: Tx,
    organizationId: string,
    teacherId: string,
  ): Promise<void> {
    await lockTeachers(tx, [teacherId]);
    const teacher = await tx.teacher.findFirst({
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

  private async findRule(db: Tx, organizationId: string, id: string) {
    const rule = await db.scheduleRule.findFirst({
      where: { id, organizationId },
    });

    if (!rule) {
      throw new NotFoundException('Schedule rule not found');
    }

    return rule;
  }

  private assertNotEnded(rule: { validTo: Date | null }, from: string): void {
    if (rule.validTo && rule.validTo < dateOnly(from)) {
      throw new ConflictException('Schedule rule has already ended');
    }
  }

  private assertStartDay(date: string, timezone: string): void {
    const today = schoolToday(timezone);

    if (date < today) {
      throw new BadRequestException('Schedule cannot start in the past');
    }

    if (date > addDays(today, MAX_START_DAYS_AHEAD)) {
      throw new BadRequestException(
        'Schedule cannot start more than a year ahead',
      );
    }
  }

  private getOrganization(organizationId: string) {
    return this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { timezone: true, lessonDurations: true },
    });
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new ForbiddenException('Active organization is required');
    }

    return organizationId;
  }
}
