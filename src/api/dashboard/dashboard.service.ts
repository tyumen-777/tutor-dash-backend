import { BadRequestException, Injectable } from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import {
  AttendanceStatus,
  ExpenseStatus,
  LessonStatus,
  PaymentStatus,
  RefundStatus,
  StudentStatus,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { getOrgMember, type OrgMemberSession } from '../auth/org-member.js';
import { getStudentBalances } from '../shared/lesson-debt.js';
import type { DashboardSummaryResponseDto } from './dto/dashboard-summary-response.dto.js';
import { buildFinance } from './finance.js';
import {
  addDays,
  previousMonthRange,
  schoolToday,
  startOfSchoolDay,
} from './school-date.js';
import { getAttendance, getRenewals } from './student-metrics.js';

type OrganizationSession = OrgMemberSession;

// Совпадает с доступом к GET /expenses
const EXPENSE_ROLES = ['owner', 'admin', 'accountant'];

const LOW_BALANCE_THRESHOLD = 1;
const LOW_BALANCE_LIMIT = 10;
const ATTENTION_LIMIT = 5;
const NEW_STUDENTS_DAYS = 30;
const MINUTE_MS = 60_000;

const studentRefSelect = {
  id: true,
  firstName: true,
  lastName: true,
} satisfies Prisma.StudentSelect;

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(
    session: OrganizationSession,
  ): Promise<DashboardSummaryResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const [organization, member] = await Promise.all([
      this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { currency: true, timezone: true },
      }),
      getOrgMember(this.prisma, organizationId, session),
    ]);
    const { timezone } = organization;
    const canSeeExpenses = (member?.roles ?? []).some((role) =>
      EXPENSE_ROLES.includes(role),
    );

    const today = schoolToday(timezone);
    const from = `${today.slice(0, 7)}-01`;
    const previous = previousMonthRange(from, today);
    const monthLessons = {
      gte: startOfSchoolDay(from, timezone),
      lt: startOfSchoolDay(addDays(today, 1), timezone),
    };
    const previousLessons = {
      gte: startOfSchoolDay(previous.from, timezone),
      lt: startOfSchoolDay(addDays(previous.to, 1), timezone),
    };
    const metricsParams = { organizationId, today, timezone };

    const [
      income,
      previousIncome,
      expenses,
      earnings,
      students,
      lessons,
      todayLessons,
      teachers,
      lowBalanceStudents,
      unmarkedLessons,
      lessonDebts,
      withoutLessons,
      attendance,
      renewals,
    ] = await Promise.all([
      this.sumPayments(organizationId, from, today),
      this.sumPayments(organizationId, previous.from, previous.to),
      canSeeExpenses
        ? this.getExpenses(organizationId, from, today)
        : Promise.resolve(null),
      canSeeExpenses
        ? this.getEarnings(
            organizationId,
            from,
            today,
            monthLessons,
            previousLessons,
          )
        : Promise.resolve(null),
      this.getStudentCounts(organizationId, today),
      this.getLessonCounts(organizationId, monthLessons, today, timezone),
      this.getTodayLessons(organizationId, today, timezone),
      this.getTeacherWorkload(organizationId, monthLessons),
      this.getLowBalanceStudents(organizationId),
      this.getUnmarkedLessons(organizationId),
      this.getLessonDebts(organizationId),
      this.getStudentsWithoutLessons(organizationId),
      getAttendance(this.prisma, metricsParams),
      getRenewals(this.prisma, metricsParams),
    ]);

    return {
      currency: organization.currency,
      today,
      period: { from, to: today },
      income: {
        amount: income.amount.toFixed(2),
        previousAmount: previousIncome.amount.toFixed(2),
        refundedAmount: income.refunded.toFixed(2),
        paymentsCount: income.count,
      },
      expenses: expenses && {
        paidAmount: expenses.paidAmount.toFixed(2),
        pendingAmount: expenses.pendingAmount.toFixed(2),
        pendingCount: expenses.pendingCount,
      },
      finance:
        expenses && earnings
          ? buildFinance({
              income: income.amount,
              paidExpenses: expenses.paidAmount,
              ...earnings,
            })
          : null,
      students: {
        ...students,
        ...attendance,
        lowBalanceCount: lowBalanceStudents.count,
      },
      renewals,
      lessons,
      todayLessons,
      teachers,
      lowBalanceStudents: lowBalanceStudents.items,
      attention: { unmarkedLessons, lessonDebts, withoutLessons },
    };
  }

  /**
   * Поступления за вычетом возвратов; возврат относится к своей дате, а не
   * к дате оплаты. Обе даты хранятся как полдень UTC, поэтому границы —
   * сутки UTC.
   */
  private async sumPayments(organizationId: string, from: string, to: string) {
    const period = {
      gte: new Date(`${from}T00:00:00.000Z`),
      lte: new Date(`${to}T23:59:59.999Z`),
    };
    const [payments, refunds] = await this.prisma.$transaction([
      this.prisma.payment.aggregate({
        where: {
          organizationId,
          status: PaymentStatus.COMPLETED,
          paidAt: period,
        },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      this.prisma.paymentRefund.aggregate({
        where: {
          organizationId,
          status: RefundStatus.COMPLETED,
          refundedAt: period,
        },
        _sum: { amount: true },
      }),
    ]);
    const zero = new Prisma.Decimal(0);
    const refunded = refunds._sum.amount ?? zero;

    return {
      amount: (payments._sum.amount ?? zero).minus(refunded),
      refunded,
      count: payments._count._all,
    };
  }

  private async getExpenses(organizationId: string, from: string, to: string) {
    const [paid, pending] = await this.prisma.$transaction([
      this.prisma.expense.aggregate({
        where: {
          organizationId,
          status: ExpenseStatus.PAID,
          spentOn: {
            gte: new Date(`${from}T00:00:00.000Z`),
            lte: new Date(`${to}T00:00:00.000Z`),
          },
        },
        _sum: { amount: true },
      }),
      this.prisma.expense.aggregate({
        where: { organizationId, status: ExpenseStatus.PENDING },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ]);

    return {
      paidAmount: paid._sum.amount ?? new Prisma.Decimal(0),
      pendingAmount: pending._sum.amount ?? new Prisma.Decimal(0),
      pendingCount: pending._count._all,
    };
  }

  private revenueQuery(
    organizationId: string,
    period: { gte: Date; lt: Date },
  ) {
    return this.prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
      SELECT ROUND(SUM(s."price" / s."lessonsTotal"), 2) AS "amount"
      FROM "subscription_usages" u
      JOIN "lessons" l ON l."id" = u."lessonId"
      JOIN "student_subscriptions" s ON s."id" = u."subscriptionId"
      LEFT JOIN "lesson_debts" d
        ON d."lessonId" = u."lessonId" AND d."studentId" = u."studentId"
      WHERE u."organizationId" = ${organizationId}
        AND u."type" = 'LESSON'
        AND l."status" = 'COMPLETED'
        AND COALESCE(d."settledAt", l."startsAt") >= ${period.gte}
        AND COALESCE(d."settledAt", l."startsAt") < ${period.lt}`;
  }

  /**
   * Заработанное за месяц и обязательства школы на сегодня.
   * Цена занятия — цена пакета, из которого оно списано, делённая на
   * количество занятий в пакете. Занятие, проведённое в долг, попадает
   * в месяц погашения долга, а не в месяц проведения.
   */
  private async getEarnings(
    organizationId: string,
    from: string,
    to: string,
    monthLessons: { gte: Date; lt: Date },
    previousLessons: { gte: Date; lt: Date },
  ) {
    const zero = new Prisma.Decimal(0);
    const [
      [earned],
      [previousEarned],
      [prepaid],
      teacherPay,
      otherExpenses,
      teacherDebt,
      [refunds],
    ] = await this.prisma.$transaction([
      this.revenueQuery(organizationId, monthLessons),
      this.revenueQuery(organizationId, previousLessons),
      this.prisma.$queryRaw<{ amount: Prisma.Decimal | null }[]>`
          SELECT ROUND(SUM(s."price" * s."lessonsLeft" / s."lessonsTotal"), 2)
            AS "amount"
          FROM "student_subscriptions" s
          WHERE s."organizationId" = ${organizationId}
            AND s."status" <> 'CANCELED'
            AND s."lessonsLeft" > 0`,
      this.prisma.lesson.aggregate({
        where: {
          organizationId,
          status: LessonStatus.COMPLETED,
          startsAt: monthLessons,
        },
        _sum: { teacherPay: true },
      }),
      // Выплаты преподавателям уже учтены начислением за занятия
      this.prisma.expense.aggregate({
        where: {
          organizationId,
          status: ExpenseStatus.PAID,
          payoutLessons: { none: {} },
          spentOn: {
            gte: new Date(`${from}T00:00:00.000Z`),
            lte: new Date(`${to}T00:00:00.000Z`),
          },
        },
        _sum: { amount: true },
      }),
      this.prisma.lesson.aggregate({
        where: {
          organizationId,
          status: LessonStatus.COMPLETED,
          payoutExpenseId: null,
        },
        _sum: { teacherPay: true },
      }),
      // Цена занятия — как в revenueQuery и prepaid
      this.prisma.$queryRaw<{ difference: Prisma.Decimal | null }[]>`
          SELECT SUM(
            ROUND(s."price" * r."lessonsCount" / s."lessonsTotal", 2)
              - r."amount"
          ) AS "difference"
          FROM "payment_refunds" r
          JOIN "student_subscriptions" s ON s."id" = r."subscriptionId"
          WHERE r."organizationId" = ${organizationId}
            AND r."status" = 'COMPLETED'
            AND r."refundedAt" >= ${new Date(`${from}T00:00:00.000Z`)}
            AND r."refundedAt" <= ${new Date(`${to}T23:59:59.999Z`)}`,
    ]);

    return {
      revenue: new Prisma.Decimal(earned?.amount ?? zero),
      previousRevenue: new Prisma.Decimal(previousEarned?.amount ?? zero),
      prepaid: new Prisma.Decimal(prepaid?.amount ?? zero),
      teacherPay: teacherPay._sum.teacherPay ?? zero,
      otherExpenses: otherExpenses._sum.amount ?? zero,
      teacherDebt: teacherDebt._sum.teacherPay ?? zero,
      refundDifference: new Prisma.Decimal(refunds?.difference ?? zero),
    };
  }

  private async getStudentCounts(organizationId: string, today: string) {
    const [byStatus, newCount] = await this.prisma.$transaction([
      this.prisma.student.groupBy({
        by: ['status'],
        where: { organizationId },
        orderBy: { status: 'asc' },
        _count: { _all: true },
      }),
      this.prisma.student.count({
        where: {
          organizationId,
          status: { not: StudentStatus.ARCHIVED },
          createdAt: {
            gte: new Date(
              `${addDays(today, -NEW_STUDENTS_DAYS)}T00:00:00.000Z`,
            ),
          },
        },
      }),
    ]);
    const countOf = (status: StudentStatus) => {
      const group = byStatus.find((item) => item.status === status);
      const groupCount = group?._count;

      return typeof groupCount === 'object' ? (groupCount._all ?? 0) : 0;
    };

    return {
      activeCount: countOf(StudentStatus.ACTIVE),
      pausedCount: countOf(StudentStatus.PAUSED),
      newCount,
    };
  }

  private async getLessonCounts(
    organizationId: string,
    monthLessons: Prisma.DateTimeFilter,
    today: string,
    timezone: string,
  ) {
    const [completed, canceledCount, todayCount, missedCount] =
      await this.prisma.$transaction([
        this.prisma.lesson.aggregate({
          where: {
            organizationId,
            status: LessonStatus.COMPLETED,
            startsAt: monthLessons,
          },
          _sum: { teacherPay: true },
          _count: { _all: true },
        }),
        this.prisma.lesson.count({
          where: {
            organizationId,
            status: LessonStatus.CANCELED,
            startsAt: monthLessons,
          },
        }),
        this.prisma.lesson.count({
          where: {
            organizationId,
            status: { in: [LessonStatus.SCHEDULED, LessonStatus.COMPLETED] },
            startsAt: this.dayRange(today, timezone),
          },
        }),
        // Пропуски входят в проведённые: занятие списано и начислено
        this.prisma.lesson.count({
          where: {
            organizationId,
            status: LessonStatus.COMPLETED,
            startsAt: monthLessons,
            participants: { some: { attendance: AttendanceStatus.MISSED } },
          },
        }),
      ]);

    return {
      todayCount,
      completedCount: completed._count._all,
      missedCount,
      canceledCount,
      teacherPayTotal: (
        completed._sum.teacherPay ?? new Prisma.Decimal(0)
      ).toFixed(2),
    };
  }

  private async getTodayLessons(
    organizationId: string,
    today: string,
    timezone: string,
  ) {
    const lessons = await this.prisma.lesson.findMany({
      where: {
        organizationId,
        status: { not: LessonStatus.DELETED },
        startsAt: this.dayRange(today, timezone),
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        startsAt: true,
        endsAt: true,
        status: true,
        topic: true,
        teacher: { select: { id: true, fullName: true } },
        participants: {
          select: {
            attendance: true,
            student: { select: studentRefSelect },
          },
          take: 1,
        },
      },
    });

    return lessons.map((lesson) => ({
      id: lesson.id,
      startsAt: lesson.startsAt.toISOString(),
      durationMin: Math.round(
        (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
      ),
      status: lesson.status,
      attendance: this.toAttendance(lesson.participants[0]?.attendance),
      topic: lesson.topic,
      teacher: lesson.teacher,
      student: lesson.participants[0]?.student ?? null,
    }));
  }

  private toAttendance(attendance: AttendanceStatus | undefined) {
    return attendance === AttendanceStatus.ATTENDED ||
      attendance === AttendanceStatus.MISSED
      ? attendance
      : null;
  }

  private async getTeacherWorkload(
    organizationId: string,
    monthLessons: Prisma.DateTimeFilter,
  ) {
    const teachers = await this.prisma.teacher.findMany({
      where: { organizationId, isActive: true },
      select: {
        id: true,
        fullName: true,
        lessons: {
          where: { status: LessonStatus.COMPLETED, startsAt: monthLessons },
          select: {
            startsAt: true,
            endsAt: true,
            participants: { select: { studentId: true } },
          },
        },
      },
    });

    return teachers
      .map((teacher) => ({
        id: teacher.id,
        fullName: teacher.fullName,
        lessonsCount: teacher.lessons.length,
        minutes: teacher.lessons.reduce(
          (sum, lesson) =>
            sum +
            Math.round(
              (lesson.endsAt.getTime() - lesson.startsAt.getTime()) / MINUTE_MS,
            ),
          0,
        ),
        studentsCount: new Set(
          teacher.lessons.flatMap((lesson) =>
            lesson.participants.map((participant) => participant.studentId),
          ),
        ).size,
      }))
      .sort(
        (a, b) =>
          b.minutes - a.minutes || a.fullName.localeCompare(b.fullName, 'ru'),
      );
  }

  // Остаток — как в GET /students/:id/balance: пакеты минус долг
  private async getLowBalanceStudents(organizationId: string) {
    const students = await this.prisma.student.findMany({
      where: { organizationId, status: StudentStatus.ACTIVE },
      select: {
        ...studentRefSelect,
        teachers: {
          select: { teacher: { select: { id: true, fullName: true } } },
          orderBy: { teacher: { fullName: 'asc' } },
        },
      },
    });
    const lessonsLeftByStudent = await getStudentBalances(
      this.prisma,
      students.map((student) => student.id),
    );
    const lowBalance = students
      .map((student) => ({
        ...student,
        lessonsLeft: lessonsLeftByStudent.get(student.id) ?? 0,
      }))
      .filter((student) => student.lessonsLeft <= LOW_BALANCE_THRESHOLD)
      .sort(
        (a, b) =>
          a.lessonsLeft - b.lessonsLeft ||
          a.firstName.localeCompare(b.firstName, 'ru'),
      );
    const top = lowBalance.slice(0, LOW_BALANCE_LIMIT);
    const studentIds = top.map((student) => student.id);

    const [lastPayments, lastLessons, unpaidLessons] = await Promise.all([
      this.prisma.payment.groupBy({
        by: ['studentId'],
        where: {
          organizationId,
          studentId: { in: studentIds },
          status: PaymentStatus.COMPLETED,
        },
        _max: { paidAt: true },
      }),
      // По одному запросу на ученика: их не больше LOW_BALANCE_LIMIT,
      // а distinct в Prisma выбрал бы все занятия и отфильтровал в памяти
      Promise.all(
        studentIds.map((studentId) =>
          this.prisma.lesson.findFirst({
            where: {
              organizationId,
              status: LessonStatus.COMPLETED,
              participants: { some: { studentId } },
            },
            orderBy: { startsAt: 'desc' },
            select: { startsAt: true },
          }),
        ),
      ),
      // Первое запланированное занятие, на которое уже не хватит оплаченных.
      // Неотмеченные прошедшие тоже считаются: отметка спишет и их
      Promise.all(
        top.map((student) =>
          this.prisma.lesson.findFirst({
            where: {
              organizationId,
              status: LessonStatus.SCHEDULED,
              participants: { some: { studentId: student.id } },
            },
            orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
            skip: Math.max(0, student.lessonsLeft),
            select: { startsAt: true },
          }),
        ),
      ),
    ]);
    const lastPaidAtByStudent = new Map(
      lastPayments.map((payment) => [payment.studentId, payment._max.paidAt]),
    );

    return {
      count: lowBalance.length,
      items: top.map((student, index) => {
        const lastPaidAt = lastPaidAtByStudent.get(student.id);

        const { teachers, ...ref } = student;

        return {
          ...ref,
          teachers: teachers.map((link) => link.teacher),
          // Оплата хранится как полдень UTC, поэтому дата берётся из UTC
          lastPaidOn: lastPaidAt ? lastPaidAt.toISOString().slice(0, 10) : null,
          lastLessonAt: lastLessons[index]?.startsAt.toISOString() ?? null,
          firstUnpaidLessonAt:
            unpaidLessons[index]?.startsAt.toISOString() ?? null,
        };
      }),
    };
  }

  // Отметка ставится вручную: пока её нет, занятие не попадает ни в выручку,
  // ни в зарплату, ни в остатки. Условие — как в календаре занятий
  private async getUnmarkedLessons(organizationId: string) {
    const unmarked = await this.prisma.lesson.aggregate({
      where: {
        organizationId,
        status: LessonStatus.SCHEDULED,
        endsAt: { lte: new Date() },
      },
      _count: { _all: true },
      _min: { startsAt: true },
    });

    return {
      count: unmarked._count._all,
      oldestStartsAt: unmarked._min.startsAt?.toISOString() ?? null,
    };
  }

  // Архивные ученики тоже считаются: долг остаётся и после ухода
  private async getLessonDebts(organizationId: string) {
    const debtors = await this.prisma.student.findMany({
      where: { organizationId, lessonDebts: { some: { settledAt: null } } },
      select: {
        ...studentRefSelect,
        _count: { select: { lessonDebts: { where: { settledAt: null } } } },
      },
    });
    const students = debtors
      .map(({ _count, ...student }) => ({
        ...student,
        lessonsCount: _count.lessonDebts,
      }))
      .sort(
        (a, b) =>
          b.lessonsCount - a.lessonsCount ||
          a.firstName.localeCompare(b.firstName, 'ru'),
      );

    return {
      studentsCount: students.length,
      lessonsCount: students.reduce((sum, item) => sum + item.lessonsCount, 0),
      students: students.slice(0, ATTENTION_LIMIT),
    };
  }

  /**
   * Активные ученики, у которых впереди нет ни одного занятия. Если школа
   * не планирует занятия в календаре вовсе, под условие попали бы все
   * ученики, поэтому в этом случае список пуст.
   */
  private async getStudentsWithoutLessons(organizationId: string) {
    const upcoming = {
      organizationId,
      status: LessonStatus.SCHEDULED,
      startsAt: { gt: new Date() },
    } satisfies Prisma.LessonWhereInput;
    const usesSchedule = await this.prisma.lesson.findFirst({
      where: upcoming,
      select: { id: true },
    });

    if (!usesSchedule) {
      return { count: 0, students: [] };
    }

    const where = {
      organizationId,
      status: StudentStatus.ACTIVE,
      lessons: { none: { lesson: upcoming } },
    } satisfies Prisma.StudentWhereInput;
    const [count, students] = await this.prisma.$transaction([
      this.prisma.student.count({ where }),
      this.prisma.student.findMany({
        where,
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
        take: ATTENTION_LIMIT,
        select: studentRefSelect,
      }),
    ]);

    return { count, students };
  }

  private dayRange(date: string, timezone: string): Prisma.DateTimeFilter {
    return {
      gte: startOfSchoolDay(date, timezone),
      lt: startOfSchoolDay(addDays(date, 1), timezone),
    };
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
