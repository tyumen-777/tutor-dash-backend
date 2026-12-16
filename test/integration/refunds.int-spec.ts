import { ConflictException } from '@nestjs/common';

import {
  createSchool,
  createSchoolWithStudent,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  useDatabase,
} from './harness.js';

describe('Возвраты (реальная база)', () => {
  const {
    prisma,
    payments,
    refunds,
    lessons,
    students,
    periodLocks,
    dashboard,
  } = useDatabase();

  const refundOf5 = {
    lessonsCount: 5,
    amount: 7500,
    refundedOn: '2026-12-15',
    method: 'TRANSFER',
  } as const;

  /** Пакет 8 занятий за 12 000 ₽ (1500 ₽ за занятие), проведено `held`. */
  async function packageWithLessons(held = 3, paidOn = '2026-12-01') {
    const school = await createSchoolWithStudent(prisma);
    const { session, student, teacher } = school;
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 12000,
      lessonsCount: 8,
      paidOn,
      method: 'CARD',
    });
    const hold = (day: number, time = '10:00') =>
      lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow(`2026-12-${String(day).padStart(2, '0')}`, time),
        durationMin: 60,
      });
    const heldLessons = [];

    for (let day = 2; day < 2 + held; day += 1) {
      heldLessons.push(await hold(day));
    }

    return { ...school, payment, hold, heldLessons };
  }

  it('возврат остатка не меняет выручку, обнуляет остаток и предоплату', async () => {
    const { session, student, payment } = await packageWithLessons();
    const before = await dashboard.getSummary(session);
    const refunded = await refunds.createRefund(session, payment.id, refundOf5);
    const after = await dashboard.getSummary(session);

    expect(refunded).toMatchObject({
      status: 'COMPLETED',
      amount: '12000.00',
      lessonsCount: 8,
      lessonsLeft: 0,
      refundedAmount: '7500.00',
      refundedLessonsCount: 5,
      refunds: [{ amount: '7500.00', refundedOn: '2026-12-15' }],
    });
    expect(await students.getStudentBalance(session, student.id)).toMatchObject(
      { lessonsTotal: 8, lessonsUsed: 3, lessonsRefunded: 5, lessonsLeft: 0 },
    );

    expect(before.finance?.prepaid).toBe('7500.00');
    expect(after.finance).toMatchObject({
      revenue: '4500.00',
      refundDifference: '0.00',
      profit: before.finance?.profit,
      cashFlow: '4500.00',
      prepaid: '0.00',
    });
    expect(after.income).toMatchObject({
      amount: '4500.00',
      refundedAmount: '7500.00',
      paymentsCount: 1,
    });
    await expectLedgerConsistent(prisma, student.id);
  });

  it('удержанная часть увеличивает прибыль, переплата — уменьшает', async () => {
    const { session, payment } = await packageWithLessons();
    const before = await dashboard.getSummary(session);
    const profitBefore = Number(before.finance?.profit);
    const kept = await refunds.createRefund(session, payment.id, {
      ...refundOf5,
      amount: 6000,
    });

    expect((await dashboard.getSummary(session)).finance).toMatchObject({
      refundDifference: '1500.00',
      profit: (profitBefore + 1500).toFixed(2),
    });

    await refunds.cancelRefund(session, payment.id, kept.refunds[0].id);
    await refunds.createRefund(session, payment.id, {
      ...refundOf5,
      amount: 8000,
    });

    expect((await dashboard.getSummary(session)).finance).toMatchObject({
      refundDifference: '-500.00',
      profit: (profitBefore - 500).toFixed(2),
    });
  });

  it('частичные возвраты складываются, а сверх остатка и суммы не пройдут', async () => {
    const { session, student, payment } = await packageWithLessons();

    await refunds.createRefund(session, payment.id, {
      ...refundOf5,
      lessonsCount: 2,
      amount: 3000,
    });
    await expect(
      refunds.createRefund(session, payment.id, {
        ...refundOf5,
        lessonsCount: 4,
        amount: 100,
      }),
    ).rejects.toThrow('Package has only 3 unused lessons');
    await expect(
      refunds.createRefund(session, payment.id, {
        ...refundOf5,
        lessonsCount: 3,
        amount: 9000.01,
      }),
    ).rejects.toThrow('Refund amount cannot exceed 9000.00');

    const second = await refunds.createRefund(session, payment.id, {
      ...refundOf5,
      lessonsCount: 3,
      amount: 4500,
    });

    expect(second).toMatchObject({
      refundedAmount: '7500.00',
      refundedLessonsCount: 5,
      lessonsLeft: 0,
    });
    await expectLedgerConsistent(prisma, student.id);
  });

  it('возврат относится к своему месяцу: закрытый месяц оплаты не мешает', async () => {
    const { session, payment } = await packageWithLessons(0, '2026-11-10');

    await periodLocks.closePeriod(session, '2026-11');
    await expect(
      refunds.createRefund(session, payment.id, {
        ...refundOf5,
        refundedOn: '2026-11-20',
      }),
    ).rejects.toThrow('Period 2026-11 is closed');
    await refunds.createRefund(session, payment.id, refundOf5);

    const { income, finance } = await dashboard.getSummary(session);

    expect(income).toMatchObject({
      amount: '-7500.00',
      previousAmount: '12000.00',
      refundedAmount: '7500.00',
    });
    expect(finance?.cashFlow).toBe('-7500.00');

    const list = (query: object) =>
      payments.listPayments(session, { limit: 20, offset: 0, ...query });
    const december = { from: '2026-12-01', to: '2026-12-31' };

    // Декабрь: оплат нет, но есть возврат ноябрьской
    expect(await list(december)).toMatchObject({
      total: 0,
      summary: {
        totalAmount: '0.00',
        refundedAmount: '7500.00',
        netAmount: '-7500.00',
      },
    });
    expect((await list({ ...december, hasRefunds: true })).items).toMatchObject(
      [{ id: payment.id }],
    );
    expect(
      (await list({ from: '2026-11-01', to: '2026-11-30' })).summary,
    ).toMatchObject({ totalAmount: '12000.00', refundedAmount: '0.00' });
    expect(
      (await list({ ...december, status: 'CANCELED' })).summary.refundedAmount,
    ).toBe('0.00');
  });

  it('возврат в закрытом месяце нельзя отменить', async () => {
    const { session, payment } = await packageWithLessons(0, '2026-11-10');
    const { refunds: created } = await refunds.createRefund(
      session,
      payment.id,
      { ...refundOf5, refundedOn: '2026-11-20' },
    );

    await periodLocks.closePeriod(session, '2026-11');

    await expect(
      refunds.cancelRefund(session, payment.id, created[0].id),
    ).rejects.toThrow('Period 2026-11 is closed');
  });

  it('дата возврата — не в будущем и не раньше оплаты', async () => {
    const { session, payment } = await packageWithLessons(0, '2026-12-05');
    const refundOn = (refundedOn: string) =>
      refunds.createRefund(session, payment.id, { ...refundOf5, refundedOn });

    await expect(refundOn('2026-12-16')).rejects.toThrow('in the future');
    await expect(refundOn('2026-12-04')).rejects.toThrow(
      'earlier than the payment',
    );
  });

  it('деньги можно вернуть ученику в архиве, но не из чужой школы', async () => {
    const { session, student, payment } = await packageWithLessons();
    const stranger = await createSchool(prisma);

    await students.archiveStudent(session, student.id);
    await expect(
      refunds.createRefund(stranger.session, payment.id, refundOf5),
    ).rejects.toThrow('Payment not found');

    const { refunds: created } = await refunds.createRefund(
      session,
      payment.id,
      refundOf5,
    );

    await expect(
      refunds.cancelRefund(stranger.session, payment.id, created[0].id),
    ).rejects.toThrow('Payment not found');
    expect(await lessonsLeft(prisma, student.id)).toBe(0);
  });

  it('отмена возврата возвращает занятия и гасит появившийся долг', async () => {
    const { session, student, payment, hold } = await packageWithLessons();
    const { refunds: created } = await refunds.createRefund(
      session,
      payment.id,
      refundOf5,
    );

    // Остатка больше нет — занятие уходит в долг
    await hold(10);
    expect(
      (await students.getStudentBalance(session, student.id)).lessonsLeft,
    ).toBe(-1);

    const results = await Promise.allSettled([
      refunds.cancelRefund(session, payment.id, created[0].id),
      refunds.cancelRefund(session, payment.id, created[0].id),
    ]);

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(await students.getStudentBalance(session, student.id)).toMatchObject(
      { lessonsUsed: 4, lessonsRefunded: 0, lessonsLeft: 4, debts: [] },
    );
    expect(await payments.getPayment(session, payment.id)).toMatchObject({
      refunds: [],
      refundedAmount: '0.00',
    });
    expect(
      await prisma.financeLog.findMany({
        where: { entityType: 'REFUND', studentId: student.id },
        orderBy: { createdAt: 'asc' },
        select: { action: true, entityId: true },
      }),
    ).toEqual(
      expect.arrayContaining([
        { action: 'CREATED', entityId: created[0].id },
        { action: 'CANCELED', entityId: created[0].id },
      ]),
    );
    await expectLedgerConsistent(prisma, student.id);
  });

  it('занятие, отменённое после возврата, можно вернуть отдельно', async () => {
    const { session, student, payment, heldLessons } =
      await packageWithLessons();

    await refunds.createRefund(session, payment.id, refundOf5);
    await lessons.cancelLesson(session, heldLessons[0].id, {});
    expect(await lessonsLeft(prisma, student.id)).toBe(1);

    const refunded = await refunds.createRefund(session, payment.id, {
      ...refundOf5,
      lessonsCount: 1,
      amount: 1500,
    });

    expect(refunded).toMatchObject({
      refundedLessonsCount: 6,
      refundedAmount: '9000.00',
      lessonsLeft: 0,
    });
    await expectLedgerConsistent(prisma, student.id);
  });

  it('оплату с возвратом нельзя отменить и пересчитать, но можно уточнить', async () => {
    const { session, payment } = await packageWithLessons(0);
    const { refunds: created } = await refunds.createRefund(
      session,
      payment.id,
      refundOf5,
    );

    await expect(payments.cancelPayment(session, payment.id)).rejects.toThrow(
      'Payment has refunds',
    );

    for (const change of [
      { amount: 10000 },
      { lessonsCount: 10 },
      { paidOn: '2026-12-02' },
    ]) {
      await expect(
        payments.updatePayment(session, payment.id, change),
      ).rejects.toThrow('Payment has refunds');
    }

    // Форма отправляет все поля: неизменённые сумма и дата не мешают
    expect(
      await payments.updatePayment(session, payment.id, {
        amount: 12000,
        lessonsCount: 8,
        paidOn: '2026-12-01',
        method: 'CASH',
        comment: 'уточнение',
      }),
    ).toMatchObject({ method: 'CASH', comment: 'уточнение', lessonsLeft: 3 });

    // После отмены возврата ограничений нет
    await refunds.cancelRefund(session, payment.id, created[0].id);
    expect((await payments.cancelPayment(session, payment.id)).status).toBe(
      'CANCELED',
    );
    await expect(
      refunds.createRefund(session, payment.id, refundOf5),
    ).rejects.toThrow('Only completed payments can be refunded');
  });

  it('одновременные операции не ломают баланс', async () => {
    for (let round = 0; round < 8; round += 1) {
      const { session, student, payment, hold } = await packageWithLessons(0);
      const refundAll = () =>
        refunds.createRefund(session, payment.id, {
          ...refundOf5,
          lessonsCount: 8,
          amount: 6000,
        });
      const results = await Promise.allSettled([
        refundAll(),
        refundAll(),
        hold(10),
        payments.cancelPayment(session, payment.id),
        payments.updatePayment(session, payment.id, { lessonsCount: 9 }),
      ]);

      // Отказы — только осмысленные: ни дедлоков, ни ошибок базы
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(ConflictException);
        }
      }

      const stored = await payments.getPayment(session, payment.id);

      expect(
        results.slice(0, 2).filter(({ status }) => status === 'fulfilled')
          .length,
      ).toBeLessThanOrEqual(1);
      expect(stored.status === 'CANCELED' && stored.refunds.length > 0).toBe(
        false,
      );
      await expectLedgerConsistent(prisma, student.id);
    }
  });
});
