import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import {
  LessonStatus,
  PaymentStatus,
  RefundStatus,
  StudentStatus,
  SubscriptionStatus,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { assertLessonDurationAllowed } from '../shared/lesson-duration.js';
import { getStudentBalances } from '../shared/lesson-debt.js';
import { schoolToday } from '../dashboard/school-date.js';
import {
  fillStudentSchedule,
  pauseStudentSchedule,
} from '../schedule/student-schedule.js';
import {
  resolveTeacherScope,
  type TeacherScope,
} from '../shared/teacher-scope.js';
import type { CreateStudentDto } from './dto/create-student.dto.js';
import type { ListStudentsQueryDto } from './dto/list-students-query.dto.js';
import type { UpdateStudentDto } from './dto/update-student.dto.js';
import type {
  StudentBalanceResponseDto,
  StudentListResponseDto,
  StudentResponseDto,
} from './dto/student-response.dto.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

const studentInclude = {
  teachers: {
    select: {
      teacher: { select: { id: true, fullName: true, isActive: true } },
    },
    orderBy: { teacher: { fullName: 'asc' } },
  },
  level: { select: { id: true, code: true, name: true } },
} satisfies Prisma.StudentInclude;

type StudentWithTeacher = Prisma.StudentGetPayload<{
  include: typeof studentInclude;
}>;

/**
 * Преподаватель не знает, кто ещё занимается с его учеником: в ответе
 * остаётся только он сам. Остальным ролям видны все преподаватели.
 */
function studentIncludeFor(scope: TeacherScope) {
  if (!scope) {
    return studentInclude;
  }

  return {
    ...studentInclude,
    teachers: {
      ...studentInclude.teachers,
      where: { teacherId: scope.teacherId },
    },
  } satisfies Prisma.StudentInclude;
}

@Injectable()
export class StudentsService {
  constructor(private readonly prisma: PrismaService) {}

  async listStudents(
    session: OrganizationSession,
    query: ListStudentsQueryDto,
  ): Promise<StudentListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const where: Prisma.StudentWhereInput = { organizationId };

    if (!query.status) {
      where.status = { not: StudentStatus.ARCHIVED };
    } else if (query.status !== 'ALL') {
      where.status = query.status;
    }

    // Каждое слово должно найтись хотя бы в одном поле — так находится
    // и «Смирнова», и «Анна Смирнова»
    const words = query.search?.split(/\s+/).filter(Boolean) ?? [];
    if (words.length) {
      where.AND = words.map((word) => {
        const contains = { contains: word, mode: 'insensitive' as const };
        return {
          OR: [
            { firstName: contains },
            { lastName: contains },
            { email: contains },
            { phone: contains },
            { telegram: contains },
          ],
        };
      });
    }

    // Преподаватель видит только закреплённых за ним учеников
    const teacherId = scope?.teacherId ?? query.teacherId;

    if (teacherId) {
      where.teachers = { some: { teacherId } };
    }

    // При сортировке по остатку равные остатки идут по ФИО от А до Я
    const orderBy = this.nameOrder(query.sort === 'name' ? query.order : 'asc');

    if (query.sort === 'name' && !query.focusId) {
      const [students, total] = await this.prisma.$transaction([
        this.prisma.student.findMany({
          where,
          orderBy,
          take: query.limit,
          skip: query.offset,
          include: studentIncludeFor(scope),
        }),
        this.prisma.student.count({ where }),
      ]);

      return this.toStudentList(students, total, query.limit, query.offset);
    }

    // Остаток считается из абонементов, а позицию нужного ученика нужно
    // знать до выборки страницы, поэтому упорядочиваем id всех подходящих
    // учеников в памяти (их сотни, не миллионы) и берём нужный срез
    const rows = await this.prisma.student.findMany({
      where,
      orderBy,
      select: { id: true },
    });
    let ids = rows.map((row) => row.id);

    if (query.sort === 'lessonsLeft') {
      const balances = await this.getLessonsLeft(ids);
      const direction = query.order === 'desc' ? -1 : 1;
      const position = new Map(ids.map((id, index) => [id, index]));
      ids = [...ids].sort(
        (a, b) =>
          direction * ((balances.get(a) ?? 0) - (balances.get(b) ?? 0)) ||
          position.get(a)! - position.get(b)!,
      );
    }

    let offset = query.offset;
    const focusIndex = query.focusId ? ids.indexOf(query.focusId) : -1;
    if (focusIndex !== -1) {
      offset = Math.floor(focusIndex / query.limit) * query.limit;
    }

    const pageIds = ids.slice(offset, offset + query.limit);
    const students = await this.prisma.student.findMany({
      where: { id: { in: pageIds } },
      include: studentIncludeFor(scope),
    });
    const byId = new Map(students.map((student) => [student.id, student]));
    const page = pageIds
      .map((id) => byId.get(id))
      .filter((student) => student !== undefined);

    return this.toStudentList(page, ids.length, query.limit, offset);
  }

  private nameOrder(
    order: 'asc' | 'desc',
  ): Prisma.StudentOrderByWithRelationInput[] {
    return [
      { lastName: { sort: order, nulls: 'last' } },
      { firstName: order },
      { id: order },
    ];
  }

  private async toStudentList(
    students: StudentWithTeacher[],
    total: number,
    limit: number,
    offset: number,
  ): Promise<StudentListResponseDto> {
    const lessonsLeft = await this.getLessonsLeft(
      students.map((student) => student.id),
    );

    return {
      items: students.map((student) =>
        this.toStudentResponse(student, lessonsLeft.get(student.id) ?? 0),
      ),
      total,
      limit,
      offset,
    };
  }

  async getStudent(
    session: OrganizationSession,
    id: string,
  ): Promise<StudentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    const student = await this.findStudent(
      organizationId,
      id,
      studentIncludeFor(scope),
      scope,
    );
    const lessonsLeft = await this.getLessonsLeft([student.id]);

    return this.toStudentResponse(student, lessonsLeft.get(student.id) ?? 0);
  }

  async getStudentBalance(
    session: OrganizationSession,
    id: string,
  ): Promise<StudentBalanceResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const scope = await this.getScope(organizationId, session);
    await this.findStudent(organizationId, id, undefined, scope);

    const [packages, lastPayment, debts, nextPackage, refunds] =
      await this.prisma.$transaction([
        this.prisma.studentSubscription.aggregate({
          where: {
            studentId: id,
            status: { not: SubscriptionStatus.CANCELED },
          },
          _sum: { lessonsTotal: true, lessonsLeft: true },
        }),
        this.prisma.payment.findFirst({
          where: { studentId: id, status: PaymentStatus.COMPLETED },
          orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
          select: { paidAt: true },
        }),
        this.prisma.lessonDebt.findMany({
          where: { studentId: id, settledAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { lessonId: true, lesson: { select: { startsAt: true } } },
        }),
        // Пакет, с которого спишется следующее занятие (тот же порядок, что
        // в LessonsService.deductLesson)
        this.prisma.studentSubscription.findFirst({
          where: {
            studentId: id,
            status: SubscriptionStatus.ACTIVE,
            lessonsLeft: { gt: 0 },
          },
          orderBy: [
            { purchasedOn: 'asc' },
            { createdAt: 'asc' },
            { id: 'asc' },
          ],
          select: { lessonDuration: true },
        }),
        this.prisma.paymentRefund.aggregate({
          where: { studentId: id, status: RefundStatus.COMPLETED },
          _sum: { lessonsCount: true },
        }),
      ]);

    const lessonsTotal = packages._sum.lessonsTotal ?? 0;
    const packagesLeft = packages._sum.lessonsLeft ?? 0;
    const lessonsRefunded = refunds._sum.lessonsCount ?? 0;

    return {
      lessonsTotal,
      lessonsUsed: lessonsTotal - packagesLeft - lessonsRefunded,
      lessonsRefunded,
      lessonsLeft: packagesLeft - debts.length,
      debts: debts.map((debt) => ({
        lessonId: debt.lessonId,
        startsAt: debt.lesson.startsAt.toISOString(),
      })),
      lastPaidOn: lastPayment ? this.formatDate(lastPayment.paidAt) : null,
      nextLessonDuration: nextPackage?.lessonDuration ?? null,
    };
  }

  async createStudent(
    session: OrganizationSession,
    dto: CreateStudentDto,
  ): Promise<StudentResponseDto> {
    const organizationId = this.getOrganizationId(session);

    await this.assertActiveTeachers(organizationId, dto.teacherIds);

    if (dto.levelId) {
      await this.assertStudyLevel(organizationId, dto.levelId);
    }

    if (dto.lessonDuration) {
      await this.assertLessonDuration(organizationId, dto.lessonDuration);
    }

    const student = await this.prisma.student.create({
      data: {
        organizationId,
        teachers: {
          create: dto.teacherIds.map((teacherId) => ({
            organizationId,
            teacherId,
          })),
        },
        firstName: dto.firstName,
        lastName: dto.lastName ?? null,
        email: dto.email ?? null,
        phone: dto.phone ?? null,
        telegram: dto.telegram ?? null,
        levelId: dto.levelId ?? null,
        birthDate: dto.birthDate ? this.parseDate(dto.birthDate) : null,
        timezone: dto.timezone ?? null,
        lessonDuration: dto.lessonDuration ?? null,
        status: dto.status,
        note: dto.note ?? null,
      },
      include: studentInclude,
    });

    return this.toStudentResponse(student, 0);
  }

  async updateStudent(
    session: OrganizationSession,
    id: string,
    dto: UpdateStudentDto,
  ): Promise<StudentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const student = await this.findStudent(organizationId, id, {
      teachers: { select: { teacherId: true } },
    });

    // Из архива ученика возвращает только POST /students/:id/restore
    if (
      dto.status !== undefined &&
      dto.status !== student.status &&
      student.status === StudentStatus.ARCHIVED
    ) {
      throw new ConflictException(
        'Archived student status cannot be changed; restore the student instead',
      );
    }

    const currentTeacherIds = student.teachers.map((link) => link.teacherId);
    const addedTeacherIds =
      dto.teacherIds?.filter(
        (teacherId) => !currentTeacherIds.includes(teacherId),
      ) ?? [];
    const removedTeacherIds = dto.teacherIds
      ? currentTeacherIds.filter(
          (teacherId) => !dto.teacherIds!.includes(teacherId),
        )
      : [];

    // Уже назначенных преподавателей оставляем, даже если они в архиве
    await this.assertActiveTeachers(organizationId, addedTeacherIds);

    if (dto.levelId && dto.levelId !== student.levelId) {
      await this.assertStudyLevel(organizationId, dto.levelId);
    }

    // Прежнюю длительность школа могла отключить — она остаётся у ученика
    if (dto.lessonDuration && dto.lessonDuration !== student.lessonDuration) {
      await this.assertLessonDuration(organizationId, dto.lessonDuration);
    }

    const data: Prisma.StudentUncheckedUpdateInput = {
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email,
      phone: dto.phone,
      telegram: dto.telegram,
      teachers:
        addedTeacherIds.length || removedTeacherIds.length
          ? {
              deleteMany: removedTeacherIds.length
                ? { teacherId: { in: removedTeacherIds } }
                : undefined,
              create: addedTeacherIds.map((teacherId) => ({
                organizationId,
                teacherId,
              })),
            }
          : undefined,
      levelId: dto.levelId,
      birthDate:
        dto.birthDate === undefined
          ? undefined
          : dto.birthDate && this.parseDate(dto.birthDate),
      timezone: dto.timezone,
      lessonDuration: dto.lessonDuration,
      status: dto.status,
      note: dto.note,
    };

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const saved = await tx.student.update({
          where: { id },
          data,
          include: studentInclude,
        });

        // На паузе занятия убираются, при возвращении появляются снова
        // (форма присылает статус всегда — важна только его смена)
        if (saved.status !== student.status) {
          if (saved.status === StudentStatus.PAUSED) {
            await pauseStudentSchedule(tx, id);
          } else {
            await fillStudentSchedule(tx, id);
          }
        }

        return saved;
      });
      const lessonsLeft = await this.getLessonsLeft([updated.id]);

      return this.toStudentResponse(updated, lessonsLeft.get(updated.id) ?? 0);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2025'
      ) {
        throw new NotFoundException('Student not found');
      }

      throw error;
    }
  }

  /**
   * Переводит ученика в архив: история занятий и оплат остаётся,
   * будущие запланированные занятия отменяются, шаблоны расписания
   * закрываются сегодняшней датой. Неизрасходованный остаток пакетов
   * сохраняется и вернётся вместе с учеником.
   */
  async archiveStudent(
    session: OrganizationSession,
    id: string,
  ): Promise<StudentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const student = await this.findStudent(organizationId, id, {
      organization: { select: { timezone: true } },
    });

    if (student.status === StudentStatus.ARCHIVED) {
      throw new ConflictException('Student is already archived');
    }

    const now = new Date();
    const today = new Date(
      `${schoolToday(student.organization.timezone, now)}T00:00:00.000Z`,
    );

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.student.updateMany({
        where: { id, organizationId, status: { not: StudentStatus.ARCHIVED } },
        data: { status: StudentStatus.ARCHIVED },
      });

      if (count === 0) {
        throw new ConflictException('Student is already archived');
      }

      await tx.lesson.updateMany({
        where: {
          organizationId,
          status: LessonStatus.SCHEDULED,
          startsAt: { gte: now },
          participants: { some: { studentId: id } },
        },
        data: {
          status: LessonStatus.CANCELED,
          cancelReason: 'Ученик переведён в архив',
        },
      });

      // Шаблоны, которые ещё не начали действовать, не нужны
      await tx.scheduleRule.deleteMany({
        where: { studentId: id, validFrom: { gt: today } },
      });

      await tx.scheduleRule.updateMany({
        where: {
          studentId: id,
          OR: [{ validTo: null }, { validTo: { gt: today } }],
        },
        data: { validTo: today },
      });
    });

    return this.getStudent(session, id);
  }

  async restoreStudent(
    session: OrganizationSession,
    id: string,
  ): Promise<StudentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    await this.findStudent(organizationId, id);

    const { count } = await this.prisma.student.updateMany({
      where: { id, organizationId, status: StudentStatus.ARCHIVED },
      data: { status: StudentStatus.ACTIVE },
    });

    if (count === 0) {
      throw new ConflictException('Student is not archived');
    }

    return this.getStudent(session, id);
  }

  async deleteStudent(session: OrganizationSession, id: string): Promise<void> {
    const organizationId = this.getOrganizationId(session);
    const student = await this.findStudent(organizationId, id, {
      _count: {
        select: {
          lessons: true,
          subscriptions: true,
          usages: true,
          payments: true,
        },
      },
    });

    const { lessons, subscriptions, usages, payments } = student._count;

    if (lessons + subscriptions + usages + payments > 0) {
      throw this.studentHasHistoryException();
    }

    try {
      // Шаблоны расписания и связи с родителями удаляются каскадно
      await this.prisma.student.delete({ where: { id } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        // Занятие или платёж могли появиться между проверкой и удалением
        if (error.code === 'P2003') {
          throw this.studentHasHistoryException();
        }

        if (error.code === 'P2025') {
          throw new NotFoundException('Student not found');
        }
      }

      throw error;
    }
  }

  private async findStudent<
    TInclude extends Prisma.StudentInclude = Record<never, never>,
  >(
    organizationId: string,
    id: string,
    include?: TInclude,
    scope: TeacherScope = null,
  ): Promise<Prisma.StudentGetPayload<{ include: TInclude }>> {
    // Чужой ученик для преподавателя выглядит как несуществующий
    const student = await this.prisma.student.findFirst({
      where: {
        id,
        organizationId,
        teachers: scope ? { some: { teacherId: scope.teacherId } } : undefined,
      },
      include,
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    return student as Prisma.StudentGetPayload<{ include: TInclude }>;
  }

  private getScope(
    organizationId: string,
    session: OrganizationSession,
  ): Promise<TeacherScope> {
    return resolveTeacherScope(this.prisma, organizationId, session);
  }

  private async assertActiveTeachers(
    organizationId: string,
    teacherIds: string[],
  ): Promise<void> {
    if (!teacherIds.length) {
      return;
    }

    const teachers = await this.prisma.teacher.findMany({
      where: { id: { in: teacherIds }, organizationId },
      select: { isActive: true },
    });

    if (teachers.length !== teacherIds.length) {
      throw new BadRequestException('Teacher not found');
    }

    if (teachers.some((teacher) => !teacher.isActive)) {
      throw new BadRequestException('Teacher is archived');
    }
  }

  private async assertStudyLevel(
    organizationId: string,
    levelId: string,
  ): Promise<void> {
    const level = await this.prisma.studyLevel.findFirst({
      where: { id: levelId, organizationId },
      select: { id: true },
    });

    if (!level) {
      throw new BadRequestException('Study level not found');
    }
  }

  private async assertLessonDuration(
    organizationId: string,
    durationMin: number,
  ): Promise<void> {
    const { lessonDurations } =
      await this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { lessonDurations: true },
      });

    assertLessonDurationAllowed(durationMin, lessonDurations);
  }

  // Отрицательный остаток — занятия, проведённые в долг
  private getLessonsLeft(studentIds: string[]): Promise<Map<string, number>> {
    return getStudentBalances(this.prisma, studentIds);
  }

  private studentHasHistoryException(): ConflictException {
    return new ConflictException(
      'Student has lessons, subscriptions or payments and cannot be deleted; archive the student instead',
    );
  }

  private parseDate(date: string): Date {
    return new Date(`${date}T00:00:00.000Z`);
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }

  private toStudentResponse(
    student: StudentWithTeacher,
    lessonsLeft: number,
  ): StudentResponseDto {
    return {
      id: student.id,
      firstName: student.firstName,
      lastName: student.lastName,
      email: student.email,
      phone: student.phone,
      telegram: student.telegram,
      teachers: student.teachers.map((link) => link.teacher),
      level: student.level,
      birthDate: student.birthDate ? this.formatDate(student.birthDate) : null,
      timezone: student.timezone,
      lessonDuration: student.lessonDuration,
      status: student.status,
      note: student.note,
      lessonsLeft,
      createdAt: student.createdAt.toISOString(),
    };
  }

  private formatDate(date: Date): string {
    return date.toISOString().slice(0, 10);
  }
}
