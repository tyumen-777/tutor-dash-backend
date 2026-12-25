import {
  createSchoolWithStudent,
  createStudent,
  createTeacher,
  moscow,
  useDatabase,
} from './harness.js';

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
      refundedAmount: '0.00',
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
      // Ноябрьские занятия были 21-го и 22-го, а сравниваются 1–15 ноября
      previousRevenue: '0.00',
      teacherPay: '1650.00',
      otherExpenses: '1000.00',
      refundDifference: '0.00',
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

describe('Что требует действий на дашборде (реальная база)', () => {
  const { prisma, lessons, dashboard } = useDatabase();

  it('новая школа: действий нет', async () => {
    const { session } = await createSchoolWithStudent(prisma);

    // Занятий в календаре нет вообще, поэтому ученик без занятий — не сигнал
    expect((await dashboard.getSummary(session)).attention).toEqual({
      unmarkedLessons: { count: 0, oldestStartsAt: null },
      lessonDebts: { studentsCount: 0, lessonsCount: 0, students: [] },
      withoutLessons: { count: 0, students: [] },
    });
  });

  it('занятие без отметки видно после окончания и пропадает после отметки', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const startsAt = moscow('2026-12-15', '16:00');
    const lesson = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt,
      durationMin: 60,
    });
    const unmarked = async () =>
      (await dashboard.getSummary(session)).attention.unmarkedLessons;

    vi.setSystemTime(new Date(moscow('2026-12-15', '16:30')));
    expect(await unmarked()).toEqual({ count: 0, oldestStartsAt: null });

    vi.setSystemTime(new Date(moscow('2026-12-15', '17:30')));
    expect(await unmarked()).toEqual({ count: 1, oldestStartsAt: startsAt });

    await lessons.completeLesson(session, lesson.id, {
      attendance: 'ATTENDED',
    });
    expect(await unmarked()).toEqual({ count: 0, oldestStartsAt: null });
  });

  it('в расписании дня видно, пришёл ли ученик', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const ids = { studentId: student.id, teacherId: teacher.id };

    vi.setSystemTime(new Date(moscow('2026-12-15', '13:30')));
    await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-15', '10:00'),
      durationMin: 60,
      attendance: 'MISSED',
    });
    await lessons.createLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-15', '12:00'),
      durationMin: 60,
    });
    await lessons.scheduleLesson(session, {
      ...ids,
      startsAt: moscow('2026-12-15', '16:00'),
      durationMin: 60,
    });

    const { todayLessons } = await dashboard.getSummary(session);

    expect(todayLessons.map((lesson) => lesson.attendance)).toEqual([
      'MISSED',
      'ATTENDED',
      null,
    ]);
  });

  it('долги считаются по ученикам и занятиям, чужая школа не видна', async () => {
    const school = await createSchoolWithStudent(prisma);
    const other = await createSchoolWithStudent(prisma);

    for (const day of ['2026-12-10', '2026-12-11']) {
      await lessons.createLesson(school.session, {
        studentId: school.student.id,
        teacherId: school.teacher.id,
        startsAt: moscow(day, '15:00'),
        durationMin: 60,
      });
    }

    const { attention } = await dashboard.getSummary(school.session);

    expect(attention.lessonDebts).toEqual({
      studentsCount: 1,
      lessonsCount: 2,
      students: [
        {
          id: school.student.id,
          firstName: school.student.firstName,
          lastName: school.student.lastName,
          lessonsCount: 2,
        },
      ],
    });
    expect(
      (await dashboard.getSummary(other.session)).attention.lessonDebts
        .studentsCount,
    ).toBe(0);
  });

  it('без будущих занятий — только активные ученики', async () => {
    const { session, organization, student, teacher } =
      await createSchoolWithStudent(prisma);
    const idle = await createStudent(prisma, organization.id, teacher.id);
    const paused = await createStudent(prisma, organization.id, teacher.id);

    await prisma.student.update({
      where: { id: paused.id },
      data: { status: 'PAUSED' },
    });
    await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-16', '15:00'),
      durationMin: 60,
    });

    const { attention } = await dashboard.getSummary(session);

    expect(attention.withoutLessons.count).toBe(1);
    expect(attention.withoutLessons.students.map(({ id }) => id)).toEqual([
      idle.id,
    ]);
  });

  it('в загрузке видны все преподаватели, в том числе без занятий', async () => {
    const { session, organization } = await createSchoolWithStudent(prisma);

    for (let index = 0; index < 6; index += 1) {
      await createTeacher(prisma, organization.id);
    }

    expect((await dashboard.getSummary(session)).teachers).toHaveLength(7);
  });
});

describe('Ученики и продления на дашборде (реальная база)', () => {
  const { prisma, payments, lessons, dashboard } = useDatabase();

  /** «Сегодня» — 15 декабря: 30 дней — с 16 ноября, 60 дней — с 17 октября. */
  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    const { session, organization, teacher } = school;
    let hour = 8;

    return {
      ...school,
      addStudent: () => createStudent(prisma, organization.id, teacher.id),
      pay: (studentId: string, paidOn: string, lessonsCount = 1) =>
        payments.createPayment(session, {
          studentId,
          amount: 1000 * lessonsCount,
          lessonsCount,
          paidOn,
          method: 'CASH',
        }),
      // Каждое занятие в свой час: у преподавателя они не пересекаются
      hold: (
        studentId: string,
        day: string,
        attendance: 'ATTENDED' | 'MISSED' = 'ATTENDED',
      ) =>
        lessons.createLesson(session, {
          studentId,
          teacherId: teacher.id,
          startsAt: moscow(day, `${String(hour++).padStart(2, '0')}:00`),
          durationMin: 60,
          attendance,
        }),
      setStatus: (id: string, status: 'PAUSED' | 'ARCHIVED') =>
        prisma.student.update({ where: { id }, data: { status } }),
      summary: () => dashboard.getSummary(session),
    };
  }

  it('занимающиеся, пришедшие и ушедшие считаются по занятиям', async () => {
    const school = await setup();
    const { student: regular, addStudent, hold, setStatus } = school;
    const [joined, left, archived, paused, missed, longGone] = [
      await addStudent(),
      await addStudent(),
      await addStudent(),
      await addStudent(),
      await addStudent(),
      await addStudent(),
    ];

    await hold(regular.id, '2026-11-10');
    await hold(regular.id, '2026-12-10');
    // Граница: ровно 30-й день, считая сегодня
    await hold(joined.id, '2026-11-16');
    await hold(left.id, '2026-11-15');
    await hold(archived.id, '2026-12-05');
    await setStatus(archived.id, 'ARCHIVED');
    await hold(paused.id, '2026-11-12');
    await setStatus(paused.id, 'PAUSED');
    // Пропуск — не посещение
    await hold(missed.id, '2026-12-11', 'MISSED');
    await hold(longGone.id, '2026-10-10');

    expect((await school.summary()).students).toMatchObject({
      attendingCount: 2,
      joinedCount: 1,
      leftCount: 2,
    });
  });

  it('продления: заранее, в срок, поздно и ещё не ясно', async () => {
    const school = await setup();
    const { student: early, addStudent, pay, hold, setStatus } = school;
    const [onTime, late, never, undecided, paused] = [
      await addStudent(),
      await addStudent(),
      await addStudent(),
      await addStudent(),
      await addStudent(),
    ];

    for (const { id } of [early, onTime, late, never, paused]) {
      await pay(id, '2026-11-02');
      await hold(id, '2026-11-20');
    }

    await pay(early.id, '2026-11-18');
    await pay(onTime.id, '2026-12-04');
    await pay(late.id, '2026-12-05');
    await setStatus(paused.id, 'PAUSED');
    // С окончания прошло меньше 14 дней
    await pay(undecided.id, '2026-11-02');
    await hold(undecided.id, '2026-12-08');

    expect((await school.summary()).renewals).toEqual({
      from: '2026-11-01',
      to: '2026-11-30',
      endedCount: 4,
      renewedCount: 2,
    });
  });

  it('новая школа: продлений и занимающихся нет', async () => {
    const { summary } = await setup();
    const { students, renewals } = await summary();

    expect(students).toMatchObject({
      attendingCount: 0,
      joinedCount: 0,
      leftCount: 0,
    });
    expect(renewals).toMatchObject({ endedCount: 0, renewedCount: 0 });
  });

  it('выручка сравнивается с теми же днями прошлого месяца', async () => {
    const { student, pay, hold, summary } = await setup();

    await pay(student.id, '2026-11-01', 4);
    await hold(student.id, '2026-11-15');
    // 16 ноября в сравнение с 1–15 декабря не входит
    await hold(student.id, '2026-11-16');
    await hold(student.id, '2026-12-01');

    expect((await summary()).finance).toMatchObject({
      revenue: '1000.00',
      previousRevenue: '1000.00',
    });
  });

  it('срок оплаты — первое занятие, на которое не хватает пакета', async () => {
    const { session, student, teacher, pay, hold, summary } = await setup();
    const plan = (day: string) =>
      lessons.scheduleLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow(day, '15:00'),
        durationMin: 60,
      });
    const deadline = async () =>
      (await summary()).lowBalanceStudents[0].firstUnpaidLessonAt;

    expect(await deadline()).toBeNull();

    await pay(student.id, '2026-12-01');
    await plan('2026-12-16');
    // Единственное занятие в расписании оплачено
    expect(await deadline()).toBeNull();

    await plan('2026-12-18');
    expect(await deadline()).toBe(moscow('2026-12-18', '15:00'));

    // Пакет закончился, следующее занятие уже не оплачено
    await hold(student.id, '2026-12-14');
    expect(await deadline()).toBe(moscow('2026-12-16', '15:00'));
  });
});
