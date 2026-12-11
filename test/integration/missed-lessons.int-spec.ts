import { OrganizationService } from '../../src/api/organization/organization.service.js';
import {
  createSchoolWithStudent,
  createTeacher,
  expectLedgerConsistent,
  moscow,
  useDatabase,
  type Session,
} from './harness.js';

describe('Пропущенные занятия (реальная база)', () => {
  const { prisma, payments, lessons, students, dashboard, payouts } =
    useDatabase();
  const organizations = new OrganizationService(prisma);

  const ids = (student: { id: string }, teacher: { id: string }) => ({
    studentId: student.id,
    teacherId: teacher.id,
  });

  const buyPackage = (session: Session, studentId: string, lessonsCount = 4) =>
    payments.createPayment(session, {
      studentId,
      amount: 4000,
      lessonsCount,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

  it('пропуск списывает занятие целиком, преподавателю 2/3 ставки вверх до 5', async () => {
    const { session, organization, student } =
      await createSchoolWithStudent(prisma);
    // 1000 ₽/ч: 2/3 = 666,67 → 670 ₽ (вверх до 5)
    const teacher = await createTeacher(prisma, organization.id, 1000);
    await buyPackage(session, student.id);

    const lesson = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
      attendance: 'MISSED',
    });

    expect(lesson.status).toBe('COMPLETED');
    expect(lesson.attendance).toBe('MISSED');
    expect(lesson.missedPayShare).toEqual({ numerator: 2, denominator: 3 });
    expect(lesson.teacherPay).toBe('670.00');
    expect(
      (await students.getStudentBalance(session, student.id)).lessonsLeft,
    ).toBe(3);
    await expectLedgerConsistent(prisma, student.id);

    const list = await lessons.listLessons(session, {
      limit: 20,
      offset: 0,
    });
    expect(list.summary.missedCount).toBe(1);
    expect(list.summary.lessonsCount).toBe(1);

    const summary = await dashboard.getSummary(session);
    expect(summary.lessons.missedCount).toBe(1);
    expect(summary.lessons.completedCount).toBe(1);
    expect(summary.lessons.teacherPayTotal).toBe('670.00');
  });

  it('без отметки занятие проведено и оплачивается полностью', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await buyPackage(session, student.id);

    const lesson = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    expect(lesson.attendance).toBe('ATTENDED');
    expect(lesson.missedPayShare).toBeNull();
    expect(lesson.teacherPay).toBe('600.00');
  });

  it('пропуск без оплаченного остатка уходит в долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    const lesson = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 45,
      attendance: 'MISSED',
    });

    // 600 ₽/ч × 45 мин × 2/3 = 300 ₽
    expect(lesson.teacherPay).toBe('300.00');
    expect(lesson.debt).toEqual({ settledAt: null });
    expect(
      (await students.getStudentBalance(session, student.id)).lessonsLeft,
    ).toBe(-1);
  });

  it('доля берётся из настроек школы и фиксируется в занятии', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await buyPackage(session, student.id);

    await organizations.updateOrganization(session, {
      missedLessonPayShare: { numerator: 1, denominator: 2 },
    });
    const half = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-09', '15:00'),
      durationMin: 60,
      attendance: 'MISSED',
    });
    expect(half.teacherPay).toBe('300.00');

    await organizations.updateOrganization(session, {
      missedLessonPayShare: { numerator: 0, denominator: 1 },
    });
    const unpaid = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
      attendance: 'MISSED',
    });
    expect(unpaid.teacherPay).toBe('0.00');

    // Правка темы не пересчитывает старое занятие по новой настройке
    const edited = await lessons.updateLesson(session, half.id, {
      topic: 'Повторение',
      durationMin: 60,
    });
    expect(edited.teacherPay).toBe('300.00');
    expect(edited.missedPayShare).toEqual({ numerator: 1, denominator: 2 });
  });

  it('смена отметки пересчитывает начисление, списание не меняется', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await buyPackage(session, student.id);

    const lesson = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    const missed = await lessons.updateLesson(session, lesson.id, {
      attendance: 'MISSED',
    });
    expect(missed.attendance).toBe('MISSED');
    expect(missed.teacherPay).toBe('400.00');

    const attended = await lessons.updateLesson(session, lesson.id, {
      attendance: 'ATTENDED',
    });
    expect(attended.attendance).toBe('ATTENDED');
    expect(attended.missedPayShare).toBeNull();
    expect(attended.teacherPay).toBe('600.00');

    expect(
      (await students.getStudentBalance(session, student.id)).lessonsLeft,
    ).toBe(3);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('выплата берёт сумму за пропуск, после выплаты отметку не поменять', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await buyPackage(session, student.id);

    const lesson = await lessons.createLesson(session, {
      ...ids(student, teacher),
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
      attendance: 'MISSED',
    });

    const payout = await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'TRANSFER',
    });
    expect(payout.amount).toBe('400.00');

    await expect(
      lessons.updateLesson(session, lesson.id, { attendance: 'ATTENDED' }),
    ).rejects.toThrow('Lesson is included in a teacher payout');
  });
});
