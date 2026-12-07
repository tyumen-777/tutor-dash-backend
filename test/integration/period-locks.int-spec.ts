import {
  createSchoolWithStudent,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  useDatabase,
} from './harness.js';

const CLOSED = 'Period 2026-11 is closed';

describe('Закрытый месяц (реальная база)', () => {
  const { prisma, payments, lessons, expenses, periodLocks } = useDatabase();

  async function closedNovember() {
    const school = await createSchoolWithStudent(prisma);
    const { session, student, teacher } = school;
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 5000,
      lessonsCount: 5,
      paidOn: '2026-11-10',
      method: 'TRANSFER',
    });
    const lesson = await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-11-20', '15:00'),
      durationMin: 60,
    });

    await periodLocks.closePeriod(session, '2026-11');

    return { ...school, payment, lesson };
  }

  it('блокирует новые оплаты, занятия и расходы в закрытом месяце', async () => {
    const { session, student, teacher } = await closedNovember();

    await expect(
      payments.createPayment(session, {
        studentId: student.id,
        amount: 1000,
        lessonsCount: 1,
        paidOn: '2026-11-25',
        method: 'CASH',
      }),
    ).rejects.toThrow(CLOSED);
    await expect(
      lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-11-21', '15:00'),
        durationMin: 60,
      }),
    ).rejects.toThrow(CLOSED);
    await expect(
      expenses.createExpense(session, {
        spentOn: '2026-11-05',
        amount: 30000,
        category: 'RENT',
        method: 'TRANSFER',
        status: 'PAID',
        description: 'Аренда за ноябрь',
      }),
    ).rejects.toThrow(CLOSED);

    // Ничего не записалось: в ноябрьском пакете по-прежнему 4 занятия
    expect(await lessonsLeft(prisma, student.id)).toBe(4);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('блокирует изменение и отмену того, что уже было в закрытом месяце', async () => {
    const { session, payment, lesson } = await closedNovember();

    await expect(
      payments.updatePayment(session, payment.id, { amount: 4500 }),
    ).rejects.toThrow(CLOSED);
    await expect(lessons.cancelLesson(session, lesson.id, {})).rejects.toThrow(
      CLOSED,
    );
    await expect(
      lessons.deleteLesson(session, lesson.id, { reason: 'Ошибка' }),
    ).rejects.toThrow(CLOSED);

    // Комментарий и тему занятия поправить можно: на деньги они не влияют
    const updated = await payments.updatePayment(session, payment.id, {
      comment: 'Чек № 15',
    });

    expect(updated.comment).toBe('Чек № 15');
    await lessons.updateLesson(session, lesson.id, { homework: 'Стр. 12' });
  });

  it('оплату декабря нельзя перенести в закрытый ноябрь', async () => {
    const { session, student } = await closedNovember();
    const december = await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    await expect(
      payments.updatePayment(session, december.id, { paidOn: '2026-11-30' }),
    ).rejects.toThrow(CLOSED);
  });

  it('декабрьское занятие списывается из ноябрьского пакета', async () => {
    const { session, student, teacher } = await closedNovember();

    await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    expect(await lessonsLeft(prisma, student.id)).toBe(3);
  });

  it('текущий месяц закрыть нельзя, а после открытия ноябрь снова доступен', async () => {
    const { session, student } = await closedNovember();

    await expect(periodLocks.closePeriod(session, '2026-12')).rejects.toThrow(
      'Only months that have already ended can be closed',
    );

    await periodLocks.reopenPeriod(session, '2026-11');
    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-11-25',
      method: 'CASH',
    });

    expect(await lessonsLeft(prisma, student.id)).toBe(5);
  });

  it('месяц не закрывается посреди оплаты: оплата либо успела, либо отклонена', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { session, student } = await createSchoolWithStudent(prisma);

      const [payment, close] = await Promise.allSettled([
        payments.createPayment(session, {
          studentId: student.id,
          amount: 1000,
          lessonsCount: 1,
          paidOn: '2026-11-25',
          method: 'CASH',
        }),
        periodLocks.closePeriod(session, '2026-11'),
      ]);

      expect(close.status).toBe('fulfilled');

      // Если оплата прошла, она записана целиком; если нет — следов не осталось
      const stored = await prisma.payment.count({
        where: { studentId: student.id },
      });

      if (payment.status === 'fulfilled') {
        expect(stored).toBe(1);
        expect(await lessonsLeft(prisma, student.id)).toBe(1);
      } else {
        expect(String(payment.reason)).toContain(CLOSED);
        expect(stored).toBe(0);
        expect(await lessonsLeft(prisma, student.id)).toBe(0);
      }
    }
  });
});
