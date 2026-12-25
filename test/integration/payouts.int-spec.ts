import {
  createSchoolWithStudent,
  moscow,
  type Harness,
  type Session,
  useDatabase,
} from './harness.js';

/** Оплата 10 занятий и занятия в указанное время 10 декабря. */
async function holdLessons(
  { payments, lessons }: Harness,
  session: Session,
  ids: { studentId: string; teacherId: string },
  lessonsToHold: { time: string; durationMin: 45 | 60 }[],
) {
  await payments.createPayment(session, {
    studentId: ids.studentId,
    amount: 10000,
    lessonsCount: 10,
    paidOn: '2026-12-01',
    method: 'TRANSFER',
  });

  const held = [];

  for (const { time, durationMin } of lessonsToHold) {
    held.push(
      await lessons.createLesson(session, {
        ...ids,
        startsAt: moscow('2026-12-10', time),
        durationMin,
      }),
    );
  }

  return held;
}

describe('Выплаты преподавателям (реальная база)', () => {
  const harness = useDatabase();
  const { prisma, payouts, lessons, expenses } = harness;

  it('выплата равна начисленному и закрывает занятия от отмены', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const held = await holdLessons(
      harness,
      session,
      { studentId: student.id, teacherId: teacher.id },
      [
        { time: '10:00', durationMin: 60 },
        // 45 минут при 600 ₽/ч = 450 ₽
        { time: '11:00', durationMin: 45 },
      ],
    );

    const before = await payouts.getReport(session, {
      from: '2026-12-01',
      to: '2026-12-31',
    });

    expect(before.totals).toEqual({
      accrued: '1050.00',
      paid: '0.00',
      due: '1050.00',
      dueBefore: '0.00',
    });

    const payout = await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'TRANSFER',
    });

    expect(payout.amount).toBe('1050.00');
    expect(payout.category).toBe('SALARY');

    const after = await payouts.getReport(session, {
      from: '2026-12-01',
      to: '2026-12-31',
    });

    expect(after.totals.paid).toBe('1050.00');
    expect(after.totals.due).toBe('0.00');

    // Выплаченное занятие нельзя отменить, удалить или перенести
    await expect(lessons.cancelLesson(session, held[0].id, {})).rejects.toThrow(
      'Lesson is included in a teacher payout',
    );
    await expect(
      lessons.updateLesson(session, held[0].id, { durationMin: 45 }),
    ).rejects.toThrow('Lesson is included in a teacher payout');
    // Тему поправить можно
    await lessons.updateLesson(session, held[0].id, {
      topic: 'Present Perfect',
    });

    // Повторная выплата за тот же период — нечего платить
    await expect(
      payouts.createPayout(session, {
        teacherId: teacher.id,
        from: '2026-12-01',
        to: '2026-12-31',
        paidOn: '2026-12-15',
        method: 'TRANSFER',
      }),
    ).rejects.toThrow('No unpaid lessons in this period');

    // Отмена выплаты отвязывает занятия, и их снова можно отменить
    await expenses.cancelExpense(session, payout.id);
    expect(
      await prisma.lesson.count({ where: { payoutExpenseId: { not: null } } }),
    ).toBe(0);
    await lessons.cancelLesson(session, held[0].id, {});
  });

  it('одновременные выплаты не оплачивают занятие дважды', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await holdLessons(
      harness,
      session,
      { studentId: student.id, teacherId: teacher.id },
      [
        { time: '10:00', durationMin: 60 },
        { time: '11:00', durationMin: 60 },
        { time: '12:00', durationMin: 45 },
      ],
    );

    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        payouts.createPayout(session, {
          teacherId: teacher.id,
          from: '2026-12-01',
          to: '2026-12-31',
          paidOn: '2026-12-15',
          method: 'CASH',
        }),
      ),
    );

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);

    const { _sum, _count } = await prisma.expense.aggregate({
      where: { category: 'SALARY', status: 'PAID' },
      _sum: { amount: true },
      _count: { _all: true },
    });

    expect(_count._all).toBe(1);
    expect(_sum.amount?.toFixed(2)).toBe('1650.00');
    expect(
      await prisma.lesson.count({ where: { payoutExpenseId: null } }),
    ).toBe(0);
  });

  it('занятие, внесённое после выплаты, попадает в долг, а не в выплаченное', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await holdLessons(
      harness,
      session,
      { studentId: student.id, teacherId: teacher.id },
      [{ time: '10:00', durationMin: 60 }],
    );
    await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'CASH',
    });
    await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-11', '10:00'),
      durationMin: 60,
    });

    const report = await payouts.getReport(session, {
      from: '2026-12-01',
      to: '2026-12-31',
    });

    expect(report.totals).toEqual({
      accrued: '1200.00',
      paid: '600.00',
      due: '600.00',
      dueBefore: '0.00',
    });
  });

  it('выплата по вчерашний день не захватывает сегодняшние занятия', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };

    await holdLessons(harness, session, ids, [
      { time: '10:00', durationMin: 60 },
      // Поздний вечер ещё относится к 10 декабря
      { time: '23:00', durationMin: 45 },
    ]);
    // Полночь по времени школы — уже следующий день, хотя в UTC ещё 10-е
    const today = await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-11', '00:00'),
      durationMin: 60,
    });

    const payout = await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-10',
      paidOn: '2026-12-11',
      method: 'TRANSFER',
    });

    expect(payout.amount).toBe('1050.00');

    const unpaid = await prisma.lesson.findMany({
      where: { payoutExpenseId: null },
      select: { id: true },
    });

    expect(unpaid).toEqual([{ id: today.id }]);

    const report = await payouts.getReport(session, {
      from: '2026-12-01',
      to: '2026-12-31',
      teacherId: teacher.id,
    });

    expect(report.totals).toEqual({
      accrued: '1650.00',
      paid: '1050.00',
      due: '600.00',
      dueBefore: '0.00',
    });
  });
});
