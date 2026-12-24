import { AuthService } from '@thallesp/nestjs-better-auth';
import { randomUUID } from 'node:crypto';

import { type AppAuth, createAuth } from '../../src/api/auth/auth.js';

import { DashboardService } from '../../src/api/dashboard/dashboard.service.js';
import { ExpensesService } from '../../src/api/expense/expenses.service.js';
import { LessonsService } from '../../src/api/lesson/lessons.service.js';
import { PaymentsService } from '../../src/api/payment/payments.service.js';
import { RefundsService } from '../../src/api/payment/refunds.service.js';
import { PayoutsService } from '../../src/api/payout/payouts.service.js';
import { PeriodLocksService } from '../../src/api/period-lock/period-locks.service.js';
import { ScheduleRulesService } from '../../src/api/schedule/schedule-rules.service.js';
import { ScheduleTopUp } from '../../src/api/schedule/schedule-top-up.js';
import { StudentsService } from '../../src/api/student/students.service.js';
import { TeacherRatesService } from '../../src/api/teacher/teacher-rates.service.js';
import { TeachersService } from '../../src/api/teacher/teachers.service.js';
import { VacationsService } from '../../src/api/vacation/vacations.service.js';
import { PrismaService } from '../../src/infra/prisma/prisma.service.js';

/**
 * «Сейчас» во всех тестах: середина декабря, 15:00 по Москве.
 * Текущий месяц — декабрь 2026, ноябрь уже закончился и его можно закрыть.
 */
export const NOW = new Date('2026-12-15T12:00:00.000Z');

export type Session = {
  user: { id: string };
  session: { activeOrganizationId: string };
};

/**
 * Настоящий PrismaService и сервисы поверх него. HTTP и авторизация
 * не участвуют: сервисы принимают сессию как обычный объект.
 */
export function createHarness() {
  const prisma = new PrismaService();
  const expenses = new ExpensesService(prisma);
  const scheduleTopUp = new ScheduleTopUp(prisma);

  return {
    prisma,
    payments: new PaymentsService(prisma),
    refunds: new RefundsService(prisma),
    lessons: new LessonsService(prisma),
    students: new StudentsService(prisma),
    scheduleRules: new ScheduleRulesService(prisma),
    scheduleTopUp,
    vacations: new VacationsService(prisma, scheduleTopUp),
    teachers: new TeachersService(prisma),
    teacherRates: new TeacherRatesService(prisma),
    expenses,
    payouts: new PayoutsService(prisma, expenses),
    periodLocks: new PeriodLocksService(prisma),
    dashboard: new DashboardService(prisma),
  };
}

export type Harness = ReturnType<typeof createHarness>;

/**
 * better-auth поверх того же PrismaService, как в приложении. Секрет и адреса
 * тестовые: cookie сессий в тестах только читаются из ответа.
 */
export function createTestAuth(prisma: PrismaService): AuthService<AppAuth> {
  return new AuthService<AppAuth>({
    auth: createAuth(prisma, {
      BETTER_AUTH_URL: 'http://localhost:3000',
      BETTER_AUTH_SECRET: 'integration-test-secret-integration-test-secret',
      FRONTEND_ORIGIN: 'http://localhost:5173',
      COOKIE_DOMAIN: undefined,
      TRUSTED_PROXIES: [],
    }),
  });
}

/**
 * Подключает базу, замораживает часы на NOW и очищает данные перед каждым
 * тестом. Таблица миграций не трогается.
 */
export function useDatabase(): Harness {
  const harness = createHarness();

  beforeAll(async () => {
    await harness.prisma.$connect();
  });

  beforeEach(async () => {
    // Подменяем только Date: таймеры нужны драйверу Postgres настоящие
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    // CASCADE очищает все таблицы, которые ссылаются на школы и пользователей
    await harness.prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "organization", "user" CASCADE',
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await harness.prisma.$disconnect();
  });

  return harness;
}

/** Школа (Москва, рубли) с владельцем; сессия владельца. */
export async function createSchool(prisma: PrismaService) {
  const id = randomUUID().slice(0, 8);
  const user = await prisma.user.create({
    data: {
      id: `user-${id}`,
      name: 'Владелец',
      email: `owner-${id}@example.test`,
    },
  });
  const organization = await prisma.organization.create({
    data: {
      id: `org-${id}`,
      name: 'Тестовая школа',
      slug: `school-${id}`,
      timezone: 'Europe/Moscow',
      currency: 'RUB',
      // Без Telegram-уведомлений: они не относятся к деньгам
      lowBalanceNotifyAt: null,
      notifyLessonCompleted: false,
    },
  });

  await prisma.member.create({
    data: {
      id: `member-${id}`,
      organizationId: organization.id,
      userId: user.id,
      role: 'owner',
    },
  });

  const session: Session = {
    user: { id: user.id },
    session: { activeOrganizationId: organization.id },
  };

  return { organization, user, session };
}

export function createTeacher(
  prisma: PrismaService,
  organizationId: string,
  hourlyRate = 600,
) {
  return prisma.teacher.create({
    data: {
      organizationId,
      fullName: `Преподаватель ${randomUUID().slice(0, 4)}`,
      startedOn: new Date('2026-01-01T00:00:00.000Z'),
      rates: {
        create: {
          organizationId,
          hourlyRate,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      },
    },
  });
}

export function createStudent(
  prisma: PrismaService,
  organizationId: string,
  teacherId?: string,
) {
  return prisma.student.create({
    data: {
      organizationId,
      teachers: teacherId
        ? { create: { organizationId, teacherId } }
        : undefined,
      firstName: 'Анна',
      lastName: `Ученица ${randomUUID().slice(0, 4)}`,
    },
  });
}

/** Типовая школа: владелец, преподаватель (600 ₽/ч) и его ученик. */
export async function createSchoolWithStudent(prisma: PrismaService) {
  const school = await createSchool(prisma);
  const teacher = await createTeacher(prisma, school.organization.id);
  const student = await createStudent(
    prisma,
    school.organization.id,
    teacher.id,
  );

  return { ...school, teacher, student };
}

/** Остаток ученика по неотменённым пакетам — как в карточке ученика. */
export async function lessonsLeft(
  prisma: PrismaService,
  studentId: string,
): Promise<number> {
  const { _sum } = await prisma.studentSubscription.aggregate({
    where: { studentId, status: { not: 'CANCELED' } },
    _sum: { lessonsLeft: true },
  });

  return _sum.lessonsLeft ?? 0;
}

/**
 * Главный инвариант учёта: остаток каждого пакета равен сумме движений
 * по нему в журнале SubscriptionUsage. Если они разошлись, занятие
 * списалось или вернулось «мимо журнала».
 */
export async function expectLedgerConsistent(
  prisma: PrismaService,
  studentId: string,
): Promise<void> {
  const [subscriptions, usages] = await Promise.all([
    prisma.studentSubscription.findMany({
      where: { studentId },
      select: { id: true, lessonsLeft: true, lessonsTotal: true },
    }),
    prisma.subscriptionUsage.groupBy({
      by: ['subscriptionId'],
      where: { studentId },
      _sum: { lessonsDelta: true },
    }),
  ]);
  const deltas = new Map(
    usages.map((usage) => [usage.subscriptionId, usage._sum.lessonsDelta]),
  );

  for (const subscription of subscriptions) {
    expect(subscription.lessonsLeft).toBeGreaterThanOrEqual(0);
    expect(subscription.lessonsLeft).toBeLessThanOrEqual(
      subscription.lessonsTotal,
    );
    expect(deltas.get(subscription.id) ?? 0).toBe(subscription.lessonsLeft);
  }
}

/** Момент времени по Москве (UTC+3) в формате ISO для startsAt. */
export function moscow(date: string, time: string): string {
  return new Date(`${date}T${time}:00+03:00`).toISOString();
}
