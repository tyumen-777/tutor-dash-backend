import {
  type ExecutionContext,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { OrgAccessGuard } from '../../src/api/auth/org-access.guard.js';
import type { OrgMemberSession } from '../../src/api/auth/org-member.js';
import type { PrismaService } from '../../src/infra/prisma/prisma.service.js';
import {
  createSchool,
  createSchoolWithStudent,
  createStudent,
  createTeacher,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  type Session,
  useDatabase,
} from './harness.js';

/**
 * Изоляция данных: чужая школа, кабинет преподавателя, смена школы и отзыв
 * роли, а также повторная отправка денежных операций. Сервисы вызываются
 * напрямую, роли на уровне контроллеров проверяет access-matrix.spec.ts.
 */

const ALL_ROLES = ['owner', 'admin', 'manager', 'accountant', 'teacher'];
const FINANCE_ROLES = ['owner', 'admin', 'accountant'];

// Запрос списка учеников со значениями по умолчанию, как после валидации
const ALL_STUDENTS = {
  limit: 100,
  offset: 0,
  sort: 'name',
  order: 'asc',
} as const;

/** Всё, что лежит в базе у школы: до и после атаки должно совпасть. */
async function snapshot(prisma: PrismaService, organizationId: string) {
  const where = { where: { organizationId }, orderBy: { id: 'asc' as const } };

  return {
    students: await prisma.student.findMany(where),
    teachers: await prisma.teacher.findMany(where),
    rates: await prisma.teacherRate.findMany(where),
    lessons: await prisma.lesson.findMany(where),
    subscriptions: await prisma.studentSubscription.findMany(where),
    usages: await prisma.subscriptionUsage.findMany(where),
    payments: await prisma.payment.findMany(where),
    expenses: await prisma.expense.findMany(where),
    financeLogs: await prisma.financeLog.count({ where: { organizationId } }),
  };
}

/** Участник с одной ролью teacher, привязанный к карточке преподавателя. */
async function teacherMember(
  prisma: PrismaService,
  organizationId: string,
  teacherId: string,
): Promise<Session> {
  const id = `t-${teacherId}`;

  await prisma.user.create({
    data: { id, name: 'Преподаватель', email: `${teacherId}@example.test` },
  });
  await prisma.member.create({
    data: { id, organizationId, userId: id, role: 'teacher' },
  });
  await prisma.teacher.update({
    where: { id: teacherId },
    data: { memberId: id },
  });

  return { user: { id }, session: { activeOrganizationId: organizationId } };
}

/** Прогон OrgAccessGuard на настоящей базе, как перед вызовом эндпоинта. */
function guardFor(prisma: PrismaService, roles: string[]) {
  const reflector = {
    getAllAndOverride: () => roles,
  } as unknown as Reflector;
  const guard = new OrgAccessGuard(reflector, prisma);

  return (session: OrgMemberSession) =>
    guard.canActivate({
      getHandler: () => () => undefined,
      getClass: () => class {},
      switchToHttp: () => ({ getRequest: () => ({ session }) }),
    } as unknown as ExecutionContext);
}

describe('Изоляция школ: чужие данные по id (реальная база)', () => {
  const h = useDatabase();
  const { prisma } = h;

  /** Школа-жертва с учеником, оплатой, занятием и расходом. */
  async function victimSchool() {
    const school = await createSchoolWithStudent(prisma);
    const { session, student, teacher } = school;
    const payment = await h.payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CARD',
    });
    const lesson = await h.lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });
    const expense = await h.expenses.createExpense(session, {
      spentOn: '2026-12-05',
      amount: 1000,
      category: 'RENT',
      method: 'CARD',
      status: 'PAID',
      description: 'Аренда за декабрь',
    });
    const rates = await h.teacherRates.listRates(session, teacher.id);

    return { ...school, payment, lesson, expense, rate: rates.items[0] };
  }

  it('владелец другой школы не читает и не меняет ничего по чужим id', async () => {
    const victim = await victimSchool();
    const attacker = await createSchoolWithStudent(prisma);
    const as = attacker.session;
    const before = await snapshot(prisma, victim.organization.id);

    const attempts: [string, () => Promise<unknown>][] = [
      ['getStudent', () => h.students.getStudent(as, victim.student.id)],
      [
        'getStudentBalance',
        () => h.students.getStudentBalance(as, victim.student.id),
      ],
      [
        'updateStudent',
        () =>
          h.students.updateStudent(as, victim.student.id, {
            firstName: 'Взлом',
          }),
      ],
      [
        'archiveStudent',
        () => h.students.archiveStudent(as, victim.student.id),
      ],
      [
        'restoreStudent',
        () => h.students.restoreStudent(as, victim.student.id),
      ],
      ['deleteStudent', () => h.students.deleteStudent(as, victim.student.id)],

      ['getLesson', () => h.lessons.getLesson(as, victim.lesson.id)],
      [
        'updateLesson',
        () => h.lessons.updateLesson(as, victim.lesson.id, { topic: 'Взлом' }),
      ],
      [
        'updateLesson → свой преподаватель',
        () =>
          h.lessons.updateLesson(as, victim.lesson.id, {
            teacherId: attacker.teacher.id,
          }),
      ],
      ['cancelLesson', () => h.lessons.cancelLesson(as, victim.lesson.id, {})],
      [
        'deleteLesson',
        () =>
          h.lessons.deleteLesson(as, victim.lesson.id, {
            reason: 'Внесено дважды',
          }),
      ],
      [
        'createLesson с чужим учеником',
        () =>
          h.lessons.createLesson(as, {
            studentId: victim.student.id,
            teacherId: attacker.teacher.id,
            startsAt: moscow('2026-12-11', '15:00'),
            durationMin: 60,
          }),
      ],
      [
        'createLesson с чужим преподавателем',
        () =>
          h.lessons.createLesson(as, {
            studentId: attacker.student.id,
            teacherId: victim.teacher.id,
            startsAt: moscow('2026-12-11', '16:00'),
            durationMin: 60,
          }),
      ],
      [
        'scheduleLesson с чужим учеником',
        () =>
          h.lessons.scheduleLesson(as, {
            studentId: victim.student.id,
            teacherId: attacker.teacher.id,
            startsAt: moscow('2026-12-20', '15:00'),
            durationMin: 60,
          }),
      ],

      ['getPayment', () => h.payments.getPayment(as, victim.payment.id)],
      [
        'updatePayment',
        () =>
          h.payments.updatePayment(as, victim.payment.id, { comment: 'Взлом' }),
      ],
      ['cancelPayment', () => h.payments.cancelPayment(as, victim.payment.id)],
      [
        'createPayment чужому ученику',
        () =>
          h.payments.createPayment(as, {
            studentId: victim.student.id,
            amount: 1,
            lessonsCount: 100,
            paidOn: '2026-12-01',
            method: 'CASH',
          }),
      ],
      [
        'createRefund',
        () =>
          h.refunds.createRefund(as, victim.payment.id, {
            lessonsCount: 1,
            amount: 1000,
            refundedOn: '2026-12-15',
            method: 'TRANSFER',
          }),
      ],

      ['getExpense', () => h.expenses.getExpense(as, victim.expense.id)],
      [
        'updateExpense',
        () =>
          h.expenses.updateExpense(as, victim.expense.id, {
            description: 'Взлом расхода',
          }),
      ],
      ['cancelExpense', () => h.expenses.cancelExpense(as, victim.expense.id)],

      ['getTeacher', () => h.teachers.getTeacher(as, victim.teacher.id)],
      [
        'updateTeacher',
        () =>
          h.teachers.updateTeacher(as, victim.teacher.id, {
            fullName: 'Взлом Взломович',
          }),
      ],
      [
        'archiveTeacher',
        () => h.teachers.archiveTeacher(as, victim.teacher.id, {}),
      ],
      ['deleteTeacher', () => h.teachers.deleteTeacher(as, victim.teacher.id)],
      [
        'previewRate',
        () =>
          h.teacherRates.previewRate(as, victim.teacher.id, {
            hourlyRate: 1,
            effectiveFrom: '2026-12-01',
          }),
      ],
      [
        'deleteRate чужого преподавателя',
        () => h.teacherRates.deleteRate(as, victim.teacher.id, victim.rate.id),
      ],
      [
        'deleteRate: свой преподаватель, чужая ставка',
        () =>
          h.teacherRates.deleteRate(as, attacker.teacher.id, victim.rate.id),
      ],
      [
        'createPayout чужому преподавателю',
        () =>
          h.payouts.createPayout(as, {
            teacherId: victim.teacher.id,
            from: '2026-12-01',
            to: '2026-12-31',
            paidOn: '2026-12-15',
            method: 'TRANSFER',
          }),
      ],
    ];

    const leaked: string[] = [];

    for (const [name, attempt] of attempts) {
      const result = await attempt().then(
        () => 'fulfilled',
        (error: unknown) => error,
      );

      // Отказ должен быть понятной HTTP-ошибкой, а не падением на 500
      if (!(result instanceof HttpException) || result.getStatus() >= 500) {
        leaked.push(`${name}: ${String(result)}`);
      }
    }

    expect(leaked).toEqual([]);
    expect(await snapshot(prisma, victim.organization.id)).toEqual(before);
  });

  it('списки не отдают чужие записи по фильтру с чужим id', async () => {
    const victim = await victimSchool();
    const { session: as } = await createSchool(prisma);

    const students = await h.students.listStudents(as, {
      ...ALL_STUDENTS,
      teacherId: victim.teacher.id,
    });
    const lessons = await h.lessons.listLessons(as, {
      studentId: victim.student.id,
      teacherId: victim.teacher.id,
      upcoming: true,
      limit: 100,
      offset: 0,
    });
    const payments = await h.payments.listPayments(as, {
      studentId: victim.student.id,
      limit: 100,
      offset: 0,
    });
    const calendar = await h.lessons.getCalendar(as, {
      from: '2026-12-01',
      to: '2026-12-31',
      teacherId: victim.teacher.id,
    });

    expect(students.items).toEqual([]);
    expect(lessons.items).toEqual([]);
    expect(payments.items).toEqual([]);
    expect(payments.summary.paymentsCount).toBe(0);
    expect(calendar.items).toEqual([]);
  });
});

describe('Кабинет преподавателя: только свои ученики и занятия (реальная база)', () => {
  const h = useDatabase();
  const { prisma } = h;

  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    const { session, organization, teacher, student } = school;
    const other = await createTeacher(prisma, organization.id);
    const otherStudent = await createStudent(prisma, organization.id, other.id);

    for (const id of [student.id, otherStudent.id]) {
      await h.payments.createPayment(session, {
        studentId: id,
        amount: 4000,
        lessonsCount: 4,
        paidOn: '2026-12-01',
        method: 'CARD',
      });
    }

    const own = await h.lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });
    const foreign = await h.lessons.createLesson(session, {
      studentId: otherStudent.id,
      teacherId: other.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });
    const me = await teacherMember(prisma, organization.id, teacher.id);

    return { ...school, other, otherStudent, own, foreign, me };
  }

  it('видит только своих учеников, даже с фильтром по коллеге', async () => {
    const { me, student, other, otherStudent } = await setup();

    const all = await h.students.listStudents(me, ALL_STUDENTS);
    const filtered = await h.students.listStudents(me, {
      ...ALL_STUDENTS,
      teacherId: other.id,
    });

    expect(all.items.map(({ id }) => id)).toEqual([student.id]);
    expect(filtered.items.map(({ id }) => id)).not.toContain(otherStudent.id);
    await expect(h.students.getStudent(me, otherStudent.id)).rejects.toThrow(
      HttpException,
    );
    await expect(
      h.students.getStudentBalance(me, otherStudent.id),
    ).rejects.toThrow(HttpException);
  });

  it('видит и меняет только свои занятия', async () => {
    const { me, own, foreign, other } = await setup();

    const list = await h.lessons.listLessons(me, {
      teacherId: other.id,
      upcoming: true,
      limit: 100,
      offset: 0,
    });

    expect(list.items.map(({ id }) => id)).toEqual([own.id]);
    await expect(h.lessons.getLesson(me, foreign.id)).rejects.toThrow(
      HttpException,
    );
    await expect(
      h.lessons.updateLesson(me, foreign.id, { topic: 'Чужая тема' }),
    ).rejects.toThrow(HttpException);
    expect(
      (await prisma.lesson.findUniqueOrThrow({ where: { id: foreign.id } }))
        .topic,
    ).toBeNull();
  });

  it('не вносит занятия за коллегу и чужому ученику', async () => {
    const { me, teacher, student, other, otherStudent } = await setup();

    await expect(
      h.lessons.createLesson(me, {
        studentId: student.id,
        teacherId: other.id,
        startsAt: moscow('2026-12-11', '15:00'),
        durationMin: 60,
      }),
    ).rejects.toThrow(HttpException);
    await expect(
      h.lessons.createLesson(me, {
        studentId: otherStudent.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-11', '15:00'),
        durationMin: 60,
      }),
    ).rejects.toThrow(HttpException);

    // Остатки не тронуты: ни одно занятие не списалось
    expect(await lessonsLeft(prisma, student.id)).toBe(3);
    expect(await lessonsLeft(prisma, otherStudent.id)).toBe(3);
  });

  it('не передаёт своё занятие коллеге', async () => {
    const { me, own, other, teacher } = await setup();

    await expect(
      h.lessons.updateLesson(me, own.id, { teacherId: other.id }),
    ).rejects.toThrow(HttpException);
    expect(
      (await prisma.lesson.findUniqueOrThrow({ where: { id: own.id } }))
        .teacherId,
    ).toBe(teacher.id);
  });
});

describe('Смена школы и отзыв роли (реальная база)', () => {
  const h = useDatabase();
  const { prisma } = h;

  it('запрос в школу, где пользователь не состоит, отклоняется', async () => {
    const mine = await createSchool(prisma);
    const foreign = await createSchoolWithStudent(prisma);
    // Подменённый activeOrganizationId в сессии
    const forged: OrgMemberSession = {
      user: { id: mine.user.id },
      session: { activeOrganizationId: foreign.organization.id },
    };

    await expect(guardFor(prisma, ALL_ROLES)(forged)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('после смены школы права берутся из новой школы, а не из прошлой', async () => {
    // Владелец школы A и только преподаватель в школе B
    const a = await createSchool(prisma);
    const b = await createSchoolWithStudent(prisma);
    const colleague = await createTeacher(prisma, b.organization.id);
    const colleagueStudent = await createStudent(
      prisma,
      b.organization.id,
      colleague.id,
    );
    const myCard = await createTeacher(prisma, b.organization.id);
    const myStudent = await createStudent(prisma, b.organization.id, myCard.id);
    const memberId = `m-${a.user.id}`;

    await prisma.member.create({
      data: {
        id: memberId,
        organizationId: b.organization.id,
        userId: a.user.id,
        role: 'teacher',
      },
    });
    await prisma.teacher.update({
      where: { id: myCard.id },
      data: { memberId },
    });

    // Тот же объект сессии: guard уже положил в него участника школы A
    const session: OrgMemberSession = {
      user: { id: a.user.id },
      session: { activeOrganizationId: a.organization.id },
    };

    await guardFor(prisma, ALL_ROLES)(session);
    expect(session.orgMember?.roles).toEqual(['owner']);

    session.session.activeOrganizationId = b.organization.id;

    // В школе B — только кабинет преподавателя, к деньгам не пускает
    await expect(guardFor(prisma, FINANCE_ROLES)(session)).rejects.toThrow(
      ForbiddenException,
    );

    // Даже если guard не вызывался, сервис не берёт роль owner из школы A
    const stale: OrgMemberSession = {
      user: { id: a.user.id },
      session: { activeOrganizationId: b.organization.id },
      orgMember: {
        ...session.orgMember!,
        organizationId: a.organization.id,
        roles: ['owner'],
      },
    };
    const visible = await h.students.listStudents(stale, ALL_STUDENTS);

    expect(visible.items.map(({ id }) => id)).toEqual([myStudent.id]);
    expect(visible.items.map(({ id }) => id)).not.toContain(
      colleagueStudent.id,
    );
  });

  it('удалённый участник теряет доступ со следующего запроса', async () => {
    const school = await createSchoolWithStudent(prisma);
    const admin = await prisma.user.create({
      data: { id: 'admin-1', name: 'Админ', email: 'admin-1@example.test' },
    });

    await prisma.member.create({
      data: {
        id: 'member-admin-1',
        organizationId: school.organization.id,
        userId: admin.id,
        role: 'admin',
      },
    });

    const session = (): OrgMemberSession => ({
      user: { id: admin.id },
      session: { activeOrganizationId: school.organization.id },
    });

    await expect(guardFor(prisma, FINANCE_ROLES)(session())).resolves.toBe(
      true,
    );

    await prisma.member.delete({ where: { id: 'member-admin-1' } });

    // Сессия та же (cookie не отзывали), но участника в базе уже нет
    await expect(guardFor(prisma, ALL_ROLES)(session())).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      h.students.listStudents(session(), ALL_STUDENTS),
    ).rejects.toThrow(ForbiddenException);
  });

  it('понижение роли до преподавателя закрывает деньги сразу', async () => {
    const school = await createSchoolWithStudent(prisma);
    const user = await prisma.user.create({
      data: { id: 'acc-1', name: 'Бухгалтер', email: 'acc-1@example.test' },
    });

    await prisma.member.create({
      data: {
        id: 'member-acc-1',
        organizationId: school.organization.id,
        userId: user.id,
        role: 'accountant',
      },
    });

    const session = (): OrgMemberSession => ({
      user: { id: user.id },
      session: { activeOrganizationId: school.organization.id },
    });

    await expect(guardFor(prisma, FINANCE_ROLES)(session())).resolves.toBe(
      true,
    );

    await prisma.member.update({
      where: { id: 'member-acc-1' },
      data: { role: 'teacher' },
    });

    await expect(guardFor(prisma, FINANCE_ROLES)(session())).rejects.toThrow(
      ForbiddenException,
    );
    // Без привязанной карточки преподавателю не видно никого
    await expect(
      h.students.listStudents(session(), ALL_STUDENTS),
    ).rejects.toThrow('Teacher profile is not linked');
  });

  it('архив преподавателя закрывает кабинет, возврат из архива его не открывает', async () => {
    const { session, organization, teacher } =
      await createSchoolWithStudent(prisma);
    const me = await teacherMember(prisma, organization.id, teacher.id);

    expect((await h.students.listStudents(me, ALL_STUDENTS)).total).toBe(1);

    // Участник с одной ролью teacher удаляется из школы целиком
    await h.teachers.archiveTeacher(session, teacher.id, {});
    await expect(guardFor(prisma, ALL_ROLES)(me)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(h.students.listStudents(me, ALL_STUDENTS)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      h.lessons.listLessons(me, { upcoming: true, limit: 100, offset: 0 }),
    ).rejects.toThrow(ForbiddenException);

    // Кабинет открывают заново приглашением, сам он не возвращается
    await h.teachers.restoreTeacher(session, teacher.id);
    await expect(guardFor(prisma, ALL_ROLES)(me)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('отвязанная карточка не даёт доступа даже участнику школы', async () => {
    const { organization, teacher } = await createSchoolWithStudent(prisma);
    const me = await teacherMember(prisma, organization.id, teacher.id);

    await prisma.teacher.update({
      where: { id: teacher.id },
      data: { memberId: null },
    });

    // Участник остался, но кабинет пуст: ни учеников, ни занятий
    await expect(guardFor(prisma, ALL_ROLES)(me)).resolves.toBe(true);
    await expect(h.students.listStudents(me, ALL_STUDENTS)).rejects.toThrow(
      'Teacher profile is not linked',
    );
    await expect(
      h.lessons.listLessons(me, { upcoming: true, limit: 100, offset: 0 }),
    ).rejects.toThrow('Teacher profile is not linked');
  });
});

describe('Повторная отправка денежных операций (реальная база)', () => {
  const h = useDatabase();
  const { prisma } = h;

  // ИЗВЕСТНАЯ ДЫРА: у оплаты нет ключа идемпотентности. Двойной клик или
  // повтор запроса после обрыва сети создаёт вторую оплату и второй пакет.
  // it.fails проходит, пока дыра есть, и покраснеет, когда её закроют —
  // тогда замените на обычный it.
  it.fails('повторная отправка той же оплаты не создаёт вторую', async () => {
    const { session, student } = await createSchoolWithStudent(prisma);
    const dto = {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CARD' as const,
    };

    await Promise.allSettled([
      h.payments.createPayment(session, dto),
      h.payments.createPayment(session, dto),
    ]);

    expect(
      await prisma.payment.count({ where: { studentId: student.id } }),
    ).toBe(1);
  });

  it('два одновременных возврата всего остатка: проходит один', async () => {
    const { session, student } = await createSchoolWithStudent(prisma);
    const payment = await h.payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CARD',
    });
    const refund = {
      lessonsCount: 4,
      amount: 4000,
      refundedOn: '2026-12-15',
      method: 'TRANSFER',
    } as const;

    const results = await Promise.allSettled([
      h.refunds.createRefund(session, payment.id, refund),
      h.refunds.createRefund(session, payment.id, refund),
    ]);

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(await lessonsLeft(prisma, student.id)).toBe(0);
    await expectLedgerConsistent(prisma, student.id);
  });
});

describe('Ставки преподавателей: гонки и чужие id (реальная база)', () => {
  const h = useDatabase();
  const { prisma } = h;

  it('две одновременные ставки на одну дату: одна запись, без ошибки 500', async () => {
    const { session, teacher } = await createSchoolWithStudent(prisma);

    const results = await Promise.allSettled([
      h.teacherRates.setRate(session, teacher.id, {
        hourlyRate: 700,
        effectiveFrom: '2027-01-01',
      }),
      h.teacherRates.setRate(session, teacher.id, {
        hourlyRate: 800,
        effectiveFrom: '2027-01-01',
      }),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(HttpException);
      }
    }

    const rates = await prisma.teacherRate.findMany({
      where: { teacherId: teacher.id, effectiveFrom: new Date('2027-01-01') },
    });

    expect(rates).toHaveLength(1);
    expect(['700', '800']).toContain(rates[0].hourlyRate.toString());
  });

  it('повтор той же ставки не дублирует её и журнал не ломается', async () => {
    const { session, teacher } = await createSchoolWithStudent(prisma);
    const dto = { hourlyRate: 750, effectiveFrom: '2027-02-01' };

    await Promise.allSettled([
      h.teacherRates.setRate(session, teacher.id, dto),
      h.teacherRates.setRate(session, teacher.id, dto),
    ]);

    const rates = await h.teacherRates.listRates(session, teacher.id);

    expect(
      rates.items.filter(({ effectiveFrom }) => effectiveFrom === '2027-02-01'),
    ).toHaveLength(1);
  });

  it('удаление и изменение одной будущей ставки одновременно не оставляют мусора', async () => {
    const { session, teacher } = await createSchoolWithStudent(prisma);
    const { items } = await h.teacherRates.setRate(session, teacher.id, {
      hourlyRate: 700,
      effectiveFrom: '2027-03-01',
    });
    const future = items.find(
      ({ effectiveFrom }) => effectiveFrom === '2027-03-01',
    )!;

    const results = await Promise.allSettled([
      h.teacherRates.deleteRate(session, teacher.id, future.id),
      h.teacherRates.setRate(session, teacher.id, {
        hourlyRate: 900,
        effectiveFrom: '2027-03-01',
      }),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(HttpException);
      }
    }

    const left = await prisma.teacherRate.findMany({
      where: { teacherId: teacher.id, effectiveFrom: new Date('2027-03-01') },
    });

    // Либо ставки нет, либо она одна — но не две и не «полуудалённая»
    expect(left.length).toBeLessThanOrEqual(1);
    // Начальная ставка с даты найма не пострадала
    expect(
      await prisma.teacherRate.count({ where: { teacherId: teacher.id } }),
    ).toBe(1 + left.length);
  });
});
