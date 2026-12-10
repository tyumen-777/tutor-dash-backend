import {
  createSchoolWithStudent,
  expectLedgerConsistent,
  moscow,
  useDatabase,
  type Harness,
  type Session,
} from './harness.js';

describe('Занятия в долг (реальная база)', () => {
  const {
    prisma,
    payments,
    lessons,
    students,
    dashboard,
    periodLocks,
    payouts,
  } = useDatabase();

  const holdLesson = (
    session: Session,
    ids: { studentId: string; teacherId: string },
    date: string,
    time = '15:00',
  ): ReturnType<Harness['lessons']['createLesson']> =>
    lessons.createLesson(session, {
      ...ids,
      startsAt: moscow(date, time),
      durationMin: 60,
    });

  const balance = (session: Session, studentId: string) =>
    students.getStudentBalance(session, studentId);

  it('без оплаченных занятий занятие проводится в долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };

    const lesson = await holdLesson(session, ids, '2026-12-10');

    expect(lesson.status).toBe('COMPLETED');
    // Преподавателю начисляется сразу, как за обычное занятие
    expect(lesson.teacherPay).toBe('600.00');
    expect(lesson.debt).toEqual({ settledAt: null });
    expect(await prisma.subscriptionUsage.count()).toBe(0);

    await holdLesson(session, ids, '2026-12-11');

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(-2);
    expect(current.debts.map((debt) => debt.lessonId)[0]).toBe(lesson.id);
    expect((await students.getStudent(session, student.id)).lessonsLeft).toBe(
      -2,
    );
  });

  it('оплата гасит долги сегодняшним числом, от старых к новым', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };
    const first = await holdLesson(session, ids, '2026-12-08');
    const second = await holdLesson(session, ids, '2026-12-09');
    const third = await holdLesson(session, ids, '2026-12-10');

    // Пакет меньше долга: гасятся два самых старых
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    expect(payment.debtLessonsSettled).toBe(2);
    const settled = await prisma.lessonDebt.findMany({
      where: { settledAt: { not: null } },
      select: { lessonId: true, settledAt: true },
    });
    expect(settled.map((debt) => debt.lessonId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    for (const debt of settled) {
      expect(debt.settledAt).toEqual(new Date());
    }

    const usages = await prisma.subscriptionUsage.findMany({
      where: { type: 'LESSON' },
      select: { lessonId: true, createdAt: true },
    });
    expect(usages).toHaveLength(2);
    expect(usages[0]!.createdAt).toEqual(new Date());

    const afterFirst = await balance(session, student.id);
    expect(afterFirst.lessonsLeft).toBe(-1);
    expect(afterFirst.debts.map((debt) => debt.lessonId)).toEqual([third.id]);

    // Следующая оплата гасит остаток долга и даёт плюс
    await payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    const afterSecond = await balance(session, student.id);
    expect(afterSecond.lessonsLeft).toBe(3);
    expect(afterSecond.debts).toEqual([]);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('оплату, которая погасила долг, нельзя отменить', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await holdLesson(
      session,
      { studentId: student.id, teacherId: teacher.id },
      '2026-12-10',
    );
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    await expect(payments.cancelPayment(session, payment.id)).rejects.toThrow();
    expect((await balance(session, student.id)).lessonsLeft).toBe(1);
  });

  it('отмена и удаление неоплаченного долгового занятия снимают долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };
    const canceled = await holdLesson(session, ids, '2026-12-10');
    const deleted = await holdLesson(session, ids, '2026-12-11');

    await lessons.cancelLesson(session, canceled.id, { reason: 'Заболел' });
    await lessons.deleteLesson(session, deleted.id, { reason: 'Ошибка' });

    expect((await balance(session, student.id)).lessonsLeft).toBe(0);
    expect(await prisma.lessonDebt.count()).toBe(0);
  });

  it('отмена оплаченного занятия при долге сразу гасит долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    const paid = await holdLesson(session, ids, '2026-12-09');
    const onCredit = await holdLesson(session, ids, '2026-12-10');

    expect(onCredit.debt).toEqual({ settledAt: null });

    await lessons.cancelLesson(session, paid.id, {});

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(0);
    expect(current.debts).toEqual([]);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('увеличение пакета в оплате гасит долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    await holdLesson(session, ids, '2026-12-09');
    await holdLesson(session, ids, '2026-12-10');
    expect((await balance(session, student.id)).lessonsLeft).toBe(-1);

    await payments.updatePayment(session, payment.id, { lessonsCount: 3 });

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(1);
    expect(current.debts).toEqual([]);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('выручка за долговое занятие — в месяце погашения', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    // Ноябрьское занятие в долг, оплачено в декабре
    await holdLesson(
      session,
      { studentId: student.id, teacherId: teacher.id },
      '2026-11-20',
    );
    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1500,
      lessonsCount: 1,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    const summary = await dashboard.getSummary(session);

    expect(summary.finance?.revenue).toBe('1500.00');
    // Начисление преподавателю осталось в ноябре
    expect(summary.finance?.teacherPay).toBe('0.00');
  });

  it('должник попадает в список с низким остатком с минусом', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    await holdLesson(
      session,
      { studentId: student.id, teacherId: teacher.id },
      '2026-12-10',
    );

    const summary = await dashboard.getSummary(session);

    expect(summary.lowBalanceStudents).toMatchObject([
      { id: student.id, lessonsLeft: -1 },
    ]);
  });

  it('одновременные оплата и занятие не оставляют долг при оплаченном пакете', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await Promise.all([
      holdLesson(
        session,
        { studentId: student.id, teacherId: teacher.id },
        '2026-12-10',
      ),
      payments.createPayment(session, {
        studentId: student.id,
        amount: 2000,
        lessonsCount: 2,
        paidOn: '2026-12-15',
        method: 'CASH',
      }),
    ]);

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(1);
    expect(current.debts).toEqual([]);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('долг за закрытый месяц гасится, а выручка этого месяца не меняется', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const lesson = await holdLesson(
      session,
      { studentId: student.id, teacherId: teacher.id },
      '2026-11-20',
    );

    await periodLocks.closePeriod(session, '2026-11');

    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 1500,
      lessonsCount: 1,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    expect(payment.debtLessonsSettled).toBe(1);
    expect((await balance(session, student.id)).lessonsLeft).toBe(0);
    // Само ноябрьское занятие в закрытом месяце по-прежнему не трогается
    await expect(lessons.cancelLesson(session, lesson.id, {})).rejects.toThrow(
      'Period 2026-11 is closed',
    );

    const december = await dashboard.getSummary(session);
    expect(december.finance?.revenue).toBe('1500.00');

    // Сводка за ноябрь: смотрим «из конца ноября», погашение туда не попало
    vi.setSystemTime(new Date('2026-11-30T12:00:00.000Z'));
    const november = await dashboard.getSummary(session);
    expect(november.finance?.revenue).toBe('0.00');
    expect(november.finance?.teacherPay).toBe('600.00');
    await expectLedgerConsistent(prisma, student.id);
  });

  it('отмена и удаление погашенного долгового занятия возвращают его в пакет', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };
    const canceled = await holdLesson(session, ids, '2026-12-08');
    const deleted = await holdLesson(session, ids, '2026-12-09');
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 3000,
      lessonsCount: 3,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    expect(payment.debtLessonsSettled).toBe(2);
    expect((await balance(session, student.id)).lessonsLeft).toBe(1);

    await lessons.cancelLesson(session, canceled.id, { reason: 'Заболел' });
    await lessons.deleteLesson(session, deleted.id, { reason: 'Ошибка' });

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(3);
    expect(current.debts).toEqual([]);

    // Занятия вернулись именно в пакет, которым был погашен долг
    const subscription = await prisma.studentSubscription.findFirstOrThrow({
      where: { payments: { some: { id: payment.id } } },
      select: { lessonsLeft: true, status: true },
    });
    expect(subscription).toEqual({ lessonsLeft: 3, status: 'ACTIVE' });

    // Записи о погашении остаются историей, новых долгов не появилось
    expect(
      await prisma.lessonDebt.count({ where: { settledAt: { not: null } } }),
    ).toBe(2);
    expect(await prisma.lessonDebt.count({ where: { settledAt: null } })).toBe(
      0,
    );

    // Отменённые и удалённые занятия не дают выручки
    const summary = await dashboard.getSummary(session);
    expect(summary.finance?.revenue).toBe('0.00');
    await expectLedgerConsistent(prisma, student.id);
  });

  it('пакет, погасивший долги, нельзя уменьшить ниже погашенного', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };

    await holdLesson(session, ids, '2026-12-08');
    await holdLesson(session, ids, '2026-12-09');
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-15',
      method: 'CASH',
    });

    await expect(
      payments.updatePayment(session, payment.id, { lessonsCount: 1 }),
    ).rejects.toThrow('Package already has 2 used lessons');

    // До числа погашенных уменьшить можно
    await payments.updatePayment(session, payment.id, { lessonsCount: 2 });

    const current = await balance(session, student.id);
    expect(current.lessonsLeft).toBe(0);
    expect(current.debts).toEqual([]);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('долговое занятие входит в выплату преподавателю до оплаты учеником', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const lesson = await holdLesson(
      session,
      { studentId: student.id, teacherId: teacher.id },
      '2026-12-10',
    );

    const report = await payouts.getReport(session, {
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(report.totals.due).toBe('600.00');

    const payout = await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'TRANSFER',
    });
    expect(payout.amount).toBe('600.00');

    // Выплаченное долговое занятие закрыто от отмены, как обычное
    await expect(lessons.cancelLesson(session, lesson.id, {})).rejects.toThrow(
      'Lesson is included in a teacher payout',
    );

    // Погашение долга выплату не трогает
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-15',
      method: 'CASH',
    });
    expect(payment.debtLessonsSettled).toBe(1);

    const stored = await prisma.lesson.findUniqueOrThrow({
      where: { id: lesson.id },
      select: { payoutExpenseId: true, teacherPay: true },
    });
    expect(stored.payoutExpenseId).toBe(payout.id);
    expect(stored.teacherPay?.toFixed(2)).toBe('600.00');
    await expectLedgerConsistent(prisma, student.id);
  });
});
