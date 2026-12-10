import { createSchoolWithStudent, moscow, useDatabase } from './harness.js';

describe('Финансы на дашборде (реальная база)', () => {
  const { prisma, payments, lessons, expenses, payouts, dashboard } =
    useDatabase();

  /**
   * Декабрь:
   * - оплаты 8000 ₽ за 8 занятий (1000 ₽/зан.) и 4500 ₽ за 3 (1500 ₽/зан.);
   * - проведено 3 занятия (60, 60, 45 мин при 600 ₽/ч), все из первого пакета;
   * - одно занятие внесено и отменено — в цифры не попадает;
   * - аренда 1000 ₽, оплачена; ещё 5000 ₽ аренды ждут оплаты;
   * - ноябрьская оплата 2000 ₽ (10.11) — в поступления декабря не входит,
   *   но попадает в сравнение с тем же отрезком прошлого месяца (1–15 ноября).
   */
  async function december() {
    const school = await createSchoolWithStudent(prisma);
    const { session, student, teacher } = school;
    const ids = { studentId: student.id, teacherId: teacher.id };

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-11-10',
      method: 'CASH',
    });
    // Ноябрьский пакет уходит на ноябрьские занятия
    for (const day of ['2026-11-21', '2026-11-22']) {
      await lessons.createLesson(session, {
        ...ids,
        startsAt: moscow(day, '15:00'),
        durationMin: 60,
      });
    }

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 8000,
      lessonsCount: 8,
      paidOn: '2026-12-01',
      method: 'TRANSFER',
    });
    await payments.createPayment(session, {
      studentId: student.id,
      amount: 4500,
      lessonsCount: 3,
      paidOn: '2026-12-02',
      method: 'CARD',
    });

    await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-03', '15:00'),
      durationMin: 60,
    });
    await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-04', '15:00'),
      durationMin: 60,
    });
    await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-05', '15:00'),
      durationMin: 45,
    });
    const canceled = await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-06', '15:00'),
      durationMin: 60,
    });

    await lessons.cancelLesson(session, canceled.id, { reason: 'Перенос' });

    await expenses.createExpense(session, {
      spentOn: '2026-12-05',
      amount: 1000,
      category: 'RENT',
      method: 'TRANSFER',
      status: 'PAID',
      description: 'Аренда кабинета',
    });
    await expenses.createExpense(session, {
      spentOn: '2026-12-10',
      amount: 5000,
      category: 'RENT',
      method: 'TRANSFER',
      status: 'PENDING',
      description: 'Аренда кабинета, счёт',
    });

    return school;
  }

  it('выручка и прибыль считаются по проведённым занятиям, а не по поступлениям', async () => {
    const { session } = await december();
    const summary = await dashboard.getSummary(session);

    expect(summary.income).toEqual({
      amount: '12500.00',
      previousAmount: '2000.00',
      paymentsCount: 2,
    });
    expect(summary.lessons).toMatchObject({
      completedCount: 3,
      canceledCount: 1,
      teacherPayTotal: '1650.00',
    });
    expect(summary.expenses).toEqual({
      paidAmount: '1000.00',
      pendingAmount: '5000.00',
      pendingCount: 1,
    });
    expect(summary.finance).toEqual({
      // 3 занятия × 1000 ₽ из первого декабрьского пакета
      revenue: '3000.00',
      teacherPay: '1650.00',
      otherExpenses: '1000.00',
      profit: '350.00',
      // 12 500 поступлений − 1000 оплаченных расходов
      cashFlow: '11500.00',
      // 5 × 1000 + 3 × 1500
      prepaid: '9500.00',
      // ноябрь 2 × 600 + декабрь 1650
      teacherDebt: '2850.00',
    });
  });

  it('выплата преподавателю не уменьшает прибыль второй раз', async () => {
    const { session, teacher } = await december();

    await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-11-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'TRANSFER',
    });

    const summary = await dashboard.getSummary(session);

    expect(summary.expenses?.paidAmount).toBe('3850.00');
    expect(summary.finance).toMatchObject({
      revenue: '3000.00',
      teacherPay: '1650.00',
      // Зарплата уже учтена начислением, в прочие расходы не идёт
      otherExpenses: '1000.00',
      profit: '350.00',
      // Деньги при этом ушли: 12 500 − 1000 − 2850
      cashFlow: '8650.00',
      teacherDebt: '0.00',
    });
  });

  it('ученик без остатка попадает в список «мало занятий»', async () => {
    const { session, student, teacher } = await december();
    const before = await dashboard.getSummary(session);

    expect(before.students.lowBalanceCount).toBe(0);

    // Списываем всё, что осталось: 5 + 3 занятия
    for (let day = 7; day <= 14; day += 1) {
      await lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow(`2026-12-${String(day).padStart(2, '0')}`, '10:00'),
        durationMin: 60,
      });
    }

    const after = await dashboard.getSummary(session);

    expect(after.students.lowBalanceCount).toBe(1);
    expect(after.lowBalanceStudents[0]).toMatchObject({
      id: student.id,
      lessonsLeft: 0,
      lastPaidOn: '2026-12-02',
      teachers: [{ id: teacher.id, fullName: teacher.fullName }],
    });
    expect(after.finance?.prepaid).toBe('0.00');
  });
});
