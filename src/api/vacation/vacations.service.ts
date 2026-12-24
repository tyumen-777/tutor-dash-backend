import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import type { Prisma, Vacation } from '../../generated/prisma/client.js';
import { LessonStatus, StudentStatus } from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { getOrgMember, type OrgMemberSession } from '../auth/org-member.js';
import { addDays, schoolToday } from '../dashboard/school-date.js';
import { ScheduleTopUp } from '../schedule/schedule-top-up.js';
import {
  dateOnly,
  removeFutureRuleLessons,
} from '../schedule/student-schedule.js';
import { lockOrganization } from '../shared/period-lock.js';
import { resolveTeacherScope } from '../shared/teacher-scope.js';
import { vacationPeriod } from '../shared/vacation.js';
import type {
  CreateVacationDto,
  ListVacationsQueryDto,
  PreviewVacationDto,
  UpdateVacationDto,
  VacationListResponseDto,
  VacationPreviewResponseDto,
  VacationResponseDto,
} from './dto/vacation.dto.js';

type Tx = Prisma.TransactionClient;

type Days = { dateFrom: string; dateTo: string };

const MAX_START_DAYS_AHEAD = 365;
const CANCEL_REASON = 'Каникулы';

// Каникулы всей школы убирают занятия у всех, поэтому менеджеру недоступны
const SCHOOL_VACATION_ROLES = ['owner', 'admin'];

const toDay = (date: Date) => date.toISOString().slice(0, 10);

@Injectable()
export class VacationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scheduleTopUp: ScheduleTopUp,
  ) {}

  async listVacations(
    session: OrgMemberSession,
    { studentId }: ListVacationsQueryDto,
  ): Promise<VacationListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await resolveTeacherScope(
      this.prisma,
      organizationId,
      session,
    );

    if (studentId) {
      // Преподаватель видит каникулы только своих учеников
      const student = await this.prisma.student.findFirst({
        where: {
          id: studentId,
          organizationId,
          teachers: scope
            ? { some: { teacherId: scope.teacherId } }
            : undefined,
        },
        select: { id: true },
      });

      if (!student) {
        throw new NotFoundException('Student not found');
      }
    }

    const items = await this.prisma.vacation.findMany({
      where: {
        organizationId,
        OR: [{ studentId: null }, ...(studentId ? [{ studentId }] : [])],
      },
      orderBy: [{ dateFrom: 'asc' }, { id: 'asc' }],
    });

    return { items: items.map((item) => this.toResponse(item)) };
  }

  /** Что исчезнет из календаря, если сохранить каникулы на эти дни. */
  async previewVacation(
    session: OrgMemberSession,
    dto: PreviewVacationDto,
  ): Promise<VacationPreviewResponseDto> {
    const organizationId = this.getOrganizationId(session);
    await this.assertCanManage(organizationId, session, dto.studentId);
    const { timezone } = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { timezone: true },
    });

    if (dto.studentId) {
      await this.assertStudent(this.prisma, organizationId, dto.studentId);
    }

    const lessons = await this.prisma.lesson.findMany({
      where: {
        ...this.lessonsOf(organizationId, dto.studentId, dto, timezone),
        AND: { status: LessonStatus.SCHEDULED, startsAt: { gt: new Date() } },
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        startsAt: true,
        scheduleRuleId: true,
        teacher: { select: { fullName: true } },
        participants: {
          select: {
            student: { select: { id: true, firstName: true, lastName: true } },
          },
        },
      },
    });
    const regular = lessons.filter((lesson) => lesson.scheduleRuleId);

    return {
      lessonsCount: regular.length,
      studentsCount: new Set(
        regular.flatMap(({ participants }) =>
          participants.map(({ student }) => student.id),
        ),
      ).size,
      singleLessons: lessons
        .filter((lesson) => !lesson.scheduleRuleId)
        .map(({ id, startsAt, teacher, participants }) => ({
          id,
          startsAt: startsAt.toISOString(),
          studentName:
            participants
              .map(({ student }) =>
                [student.firstName, student.lastName].filter(Boolean).join(' '),
              )
              .join(', ') || null,
          teacherName: teacher.fullName,
        })),
    };
  }

  async createVacation(
    session: OrgMemberSession,
    dto: CreateVacationDto,
  ): Promise<VacationResponseDto> {
    const organizationId = this.getOrganizationId(session);
    await this.assertCanManage(organizationId, session, dto.studentId);

    const vacation = await this.prisma.$transaction(async (tx) => {
      const timezone = await lockOrganization(tx, organizationId, 'schedule');

      if (dto.studentId) {
        await this.assertStudent(tx, organizationId, dto.studentId);
      }

      this.assertStartDay(dto.dateFrom, timezone);
      await this.assertNoOverlap(tx, organizationId, dto.studentId, dto);

      const created = await tx.vacation.create({
        data: {
          organizationId,
          studentId: dto.studentId,
          name: dto.name || null,
          dateFrom: dateOnly(dto.dateFrom),
          dateTo: dateOnly(dto.dateTo),
          createdByUserId: session.user.id,
        },
      });

      await this.clearCalendar(tx, created, timezone, dto.cancelSingleLessons);

      return created;
    });

    return this.toResponse(vacation);
  }

  /**
   * Меняет дни каникул. В добавленные дни занятия убираются, в
   * освободившиеся — возвращаются по расписанию.
   */
  async updateVacation(
    session: OrgMemberSession,
    id: string,
    dto: UpdateVacationDto,
  ): Promise<VacationResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const { studentId } = await this.findVacation(
      this.prisma,
      organizationId,
      id,
    );
    await this.assertCanManage(organizationId, session, studentId);

    const vacation = await this.prisma.$transaction(async (tx) => {
      const timezone = await lockOrganization(tx, organizationId, 'schedule');
      const current = await this.findVacation(tx, organizationId, id);

      if (toDay(current.dateTo) < schoolToday(timezone)) {
        throw new ConflictException('Vacation has already ended');
      }

      // У начавшихся каникул первый день уже в прошлом и может остаться
      if (dto.dateFrom !== toDay(current.dateFrom)) {
        this.assertStartDay(dto.dateFrom, timezone);
      }

      await this.assertNoOverlap(tx, organizationId, studentId, dto, id);

      const updated = await tx.vacation.update({
        where: { id },
        data: {
          name: dto.name === undefined ? undefined : dto.name || null,
          dateFrom: dateOnly(dto.dateFrom),
          dateTo: dateOnly(dto.dateTo),
        },
      });

      await this.clearCalendar(tx, updated, timezone, dto.cancelSingleLessons);

      return updated;
    });

    await this.refillCalendar(organizationId, studentId);

    return this.toResponse(vacation);
  }

  async deleteVacation(session: OrgMemberSession, id: string): Promise<void> {
    const organizationId = this.getOrganizationId(session);
    const { studentId } = await this.findVacation(
      this.prisma,
      organizationId,
      id,
    );
    await this.assertCanManage(organizationId, session, studentId);

    await this.prisma.$transaction(async (tx) => {
      await lockOrganization(tx, organizationId, 'schedule');
      await tx.vacation.deleteMany({ where: { id, organizationId } });
    });
    await this.refillCalendar(organizationId, studentId);
  }

  private async clearCalendar(
    tx: Tx,
    vacation: Vacation,
    timezone: string,
    cancelSingleLessons = false,
  ): Promise<void> {
    const now = new Date();
    const where = this.lessonsOf(
      vacation.organizationId,
      vacation.studentId,
      { dateFrom: toDay(vacation.dateFrom), dateTo: toDay(vacation.dateTo) },
      timezone,
    );

    await removeFutureRuleLessons(tx, where, now);

    if (cancelSingleLessons) {
      await tx.lesson.updateMany({
        where: {
          ...where,
          AND: { status: LessonStatus.SCHEDULED, startsAt: { gt: now } },
        },
        data: {
          status: LessonStatus.CANCELED,
          cancelReason: vacation.name ?? CANCEL_REASON,
        },
      });
    }
  }

  /**
   * После коммита и по одному ученику: блокировка школы уже снята. Если
   * сервер в этот момент упадёт, занятия вернёт ежечасное пополнение.
   */
  private async refillCalendar(
    organizationId: string,
    studentId: string | null,
  ): Promise<void> {
    await this.scheduleTopUp.topUp({
      organizationId,
      id: studentId ?? undefined,
    });
  }

  private lessonsOf(
    organizationId: string,
    studentId: string | null | undefined,
    { dateFrom, dateTo }: Days,
    timezone: string,
  ) {
    const { from, until } = vacationPeriod(dateFrom, dateTo, timezone);

    return {
      organizationId,
      startsAt: { gte: from, lt: until },
      participants: studentId ? { some: { studentId } } : undefined,
    } satisfies Prisma.LessonWhereInput;
  }

  // Каникулы ученика могут пересекаться с каникулами школы, но не со своими
  private async assertNoOverlap(
    tx: Tx,
    organizationId: string,
    studentId: string | null | undefined,
    { dateFrom, dateTo }: Days,
    exceptId?: string,
  ): Promise<void> {
    const overlap = await tx.vacation.findFirst({
      where: {
        organizationId,
        studentId: studentId ?? null,
        id: exceptId ? { not: exceptId } : undefined,
        dateFrom: { lte: dateOnly(dateTo) },
        dateTo: { gte: dateOnly(dateFrom) },
      },
      select: { id: true },
    });

    if (overlap) {
      throw new ConflictException('Vacation overlaps another one');
    }
  }

  private async assertCanManage(
    organizationId: string,
    session: OrgMemberSession,
    studentId: string | null | undefined,
  ): Promise<void> {
    if (studentId) {
      return;
    }

    const member = await getOrgMember(this.prisma, organizationId, session);

    if (!member?.roles.some((role) => SCHOOL_VACATION_ROLES.includes(role))) {
      throw new ForbiddenException('Insufficient permissions');
    }
  }

  private async assertStudent(
    db: Tx,
    organizationId: string,
    studentId: string,
  ): Promise<void> {
    const student = await db.student.findFirst({
      where: { id: studentId, organizationId },
      select: { status: true },
    });

    if (!student) {
      throw new BadRequestException('Student not found');
    }

    if (student.status === StudentStatus.ARCHIVED) {
      throw new BadRequestException('Student is archived');
    }
  }

  private async findVacation(
    db: Tx,
    organizationId: string,
    id: string,
  ): Promise<Vacation> {
    const vacation = await db.vacation.findFirst({
      where: { id, organizationId },
    });

    if (!vacation) {
      throw new NotFoundException('Vacation not found');
    }

    return vacation;
  }

  private assertStartDay(date: string, timezone: string): void {
    const today = schoolToday(timezone);

    if (date < today) {
      throw new BadRequestException('Vacation cannot start in the past');
    }

    if (date > addDays(today, MAX_START_DAYS_AHEAD)) {
      throw new BadRequestException(
        'Vacation cannot start more than a year ahead',
      );
    }
  }

  private toResponse(vacation: Vacation): VacationResponseDto {
    return {
      id: vacation.id,
      studentId: vacation.studentId,
      name: vacation.name,
      dateFrom: toDay(vacation.dateFrom),
      dateTo: toDay(vacation.dateTo),
    };
  }

  private getOrganizationId(session: OrgMemberSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new ForbiddenException('Active organization is required');
    }

    return organizationId;
  }
}
