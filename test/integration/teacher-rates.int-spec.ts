import {
  createSchoolWithStudent,
  createTeacher,
  moscow,
  type Session,
  useDatabase,
} from './harness.js';

describe('Ставки преподавателей с датой начала (реальная база)', () => {
  const { prisma, lessons, payouts, periodLocks, teachers, teacherRates } =
    useDatabase();

  /** Проведённое занятие 60 минут. */
  const hold = (
    session: Session,
    ids: { studentId: string; teacherId: string },
    date: string,
    time = '10:00',
    attendance?: 'MISSED',
  ) =>
    lessons.createLesson(session, {
      ...ids,
      startsAt: moscow(date, time),
      durationMin: 60,
      attendance,
    });

  const payOf = async (id: string) => {
    const lesson = await prisma.lesson.findUniqueOrThrow({ where: { id } });

    return [lesson.teacherRate?.toFixed(2), lesson.teacherPay?.toFixed(2)];
  };

  async function setup() {
    const school = await createSchoolWithStudent(prisma);

    return {
      ...school,
      ids: { studentId: school.student.id, teacherId: school.teacher.id },
    };
  }

  it('занятие оплачивается по ставке на свою дату, когда бы его ни отметили', async () => {
    const { session, teacher, ids } = await setup();
    const [december, january] = [
      await lessons.scheduleLesson(session, {
        ...ids,
        startsAt: moscow('2026-12-30', '10:00'),
        durationMin: 60,
      }),
      await lessons.scheduleLesson(session, {
        ...ids,
        startsAt: moscow('2027-01-01', '10:00'),
        durationMin: 60,
      }),
    ];

    // Повышение внесено заранее
    await teacherRates.setRate(session, teacher.id, {
      hourlyRate: 1000,
      effectiveFrom: '2027-01-01',
    });
    expect((await teachers.getTeacher(session, teacher.id)).hourlyRate).toBe(
      '600.00',
    );

    vi.setSystemTime(new Date('2027-01-02T12:00:00.000Z'));
    await lessons.completeLesson(session, december.id, {
      attendance: 'ATTENDED',
    });
    await lessons.completeLesson(session, january.id, {
      attendance: 'ATTENDED',
    });
    // И внесённое задним числом — тоже по старой
    const backdated = await hold(session, ids, '2026-12-31');

    expect(await payOf(december.id)).toEqual(['600.00', '600.00']);
    expect(await payOf(january.id)).toEqual(['1000.00', '1000.00']);
    expect(await payOf(backdated.id)).toEqual(['600.00', '600.00']);
    expect(await teachers.getTeacher(session, teacher.id)).toMatchObject({
      hourlyRate: '1000.00',
      rateHistory: [
        { effectiveFrom: '2026-01-01', hourlyRate: '600.00' },
        { effectiveFrom: '2027-01-01', hourlyRate: '1000.00' },
      ],
    });
  });

  it('без ответа о пересчёте ставка задним числом не сохраняется', async () => {
    const { session, teacher, ids } = await setup();
    const lesson = await hold(session, ids, '2026-12-10');
    const change = { hourlyRate: 1000, effectiveFrom: '2026-12-05' };

    expect(await teacherRates.previewRate(session, teacher.id, change)).toEqual(
      {
        currency: 'RUB',
        lessonsCount: 1,
        payBefore: '600.00',
        payAfter: '1000.00',
        paidLessonsCount: 0,
      },
    );
    await expect(
      teacherRates.setRate(session, teacher.id, change),
    ).rejects.toThrow('recalculateLessons is required');
    expect(await prisma.teacherRate.count()).toBe(1);

    // «Оставить как есть»: ставка новая, начисление прежнее
    await teacherRates.setRate(session, teacher.id, {
      ...change,
      recalculateLessons: false,
    });
    expect(await payOf(lesson.id)).toEqual(['600.00', '600.00']);

    // Правка времени в тот же день решение не отменяет
    await lessons.updateLesson(session, lesson.id, {
      startsAt: moscow('2026-12-10', '12:00'),
    });
    expect(await payOf(lesson.id)).toEqual(['600.00', '600.00']);

    // Новое занятие — по новой ставке
    const next = await hold(session, ids, '2026-12-11');
    expect(await payOf(next.id)).toEqual(['1000.00', '1000.00']);

    const log = await prisma.financeLog.findFirstOrThrow({
      where: { entityType: 'RATE' },
    });
    expect(log.description).toContain('1 зан. оставлены без пересчёта');
  });

  it('пересчёт меняет только невыплаченные занятия до следующей ставки', async () => {
    const { session, teacher, ids } = await setup();
    const before = await hold(session, ids, '2026-12-01');
    const paid = await hold(session, ids, '2026-12-05');
    await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-05',
      to: '2026-12-05',
      paidOn: '2026-12-06',
      method: 'CASH',
    });
    const held = await hold(session, ids, '2026-12-08');
    const missed = await hold(session, ids, '2026-12-09', '10:00', 'MISSED');
    await teacherRates.setRate(session, teacher.id, {
      hourlyRate: 700,
      effectiveFrom: '2026-12-12',
    });
    const after = await hold(session, ids, '2026-12-13');

    const change = { hourlyRate: 900, effectiveFrom: '2026-12-04' };
    // 600 + 400 (две трети) → 900 + 600
    expect(
      await teacherRates.previewRate(session, teacher.id, change),
    ).toMatchObject({
      lessonsCount: 2,
      payBefore: '1000.00',
      payAfter: '1500.00',
      paidLessonsCount: 1,
    });
    await teacherRates.setRate(session, teacher.id, {
      ...change,
      recalculateLessons: true,
    });

    expect(await payOf(before.id)).toEqual(['600.00', '600.00']);
    expect(await payOf(paid.id)).toEqual(['600.00', '600.00']);
    expect(await payOf(held.id)).toEqual(['900.00', '900.00']);
    expect(await payOf(missed.id)).toEqual(['900.00', '600.00']);
    expect(await payOf(after.id)).toEqual(['700.00', '700.00']);

    const payout = await payouts.createPayout(session, {
      teacherId: teacher.id,
      from: '2026-12-01',
      to: '2026-12-31',
      paidOn: '2026-12-15',
      method: 'CASH',
    });
    expect(payout.amount).toBe('2800.00');
  });

  it('ставка не меняет закрытый месяц', async () => {
    const { session, teacher, ids } = await setup();
    await hold(session, ids, '2026-11-10');
    await periodLocks.closePeriod(session, '2026-11');

    for (const effectiveFrom of ['2026-11-20', '2026-10-01']) {
      const change = { hourlyRate: 900, effectiveFrom };

      await expect(
        teacherRates.setRate(session, teacher.id, {
          ...change,
          recalculateLessons: true,
        }),
      ).rejects.toThrow('Period 2026-11 is closed');
      await expect(
        teacherRates.previewRate(session, teacher.id, change),
      ).rejects.toThrow('Period 2026-11 is closed');
    }

    await teacherRates.setRate(session, teacher.id, {
      hourlyRate: 900,
      effectiveFrom: '2026-12-01',
    });
  });

  it('при переносе и смене преподавателя берётся ставка на дату занятия', async () => {
    const { session, teacher, organization, ids } = await setup();
    const other = await createTeacher(prisma, organization.id, 500);
    for (const id of [teacher.id, other.id]) {
      await teacherRates.setRate(session, id, {
        hourlyRate: 1000,
        effectiveFrom: '2026-12-10',
      });
    }
    const lesson = await hold(session, ids, '2026-12-11');

    await lessons.updateLesson(session, lesson.id, {
      startsAt: moscow('2026-12-09', '10:00'),
    });
    expect(await payOf(lesson.id)).toEqual(['600.00', '600.00']);

    await lessons.updateLesson(session, lesson.id, { teacherId: other.id });
    expect(await payOf(lesson.id)).toEqual(['500.00', '500.00']);
  });

  it('ставка на ту же дату заменяется, удалить можно только будущую', async () => {
    const { session, teacher } = await setup();
    const set = (hourlyRate: number) =>
      teacherRates.setRate(session, teacher.id, {
        hourlyRate,
        effectiveFrom: '2027-01-01',
      });

    await set(1000);
    const { items } = await set(1100);
    expect(items).toMatchObject([
      { hourlyRate: '1100.00', status: 'UPCOMING' },
      { hourlyRate: '600.00', status: 'CURRENT' },
    ]);

    await expect(
      teacherRates.deleteRate(session, teacher.id, items[1].id),
    ).rejects.toThrow('Only an upcoming rate can be deleted');
    expect(
      (await teacherRates.deleteRate(session, teacher.id, items[0].id)).items,
    ).toHaveLength(1);
  });

  it('чужая школа не видит и не меняет ставки', async () => {
    const { teacher } = await setup();
    const { session } = await setup();

    await expect(teacherRates.listRates(session, teacher.id)).rejects.toThrow(
      'Teacher not found',
    );
    await expect(
      teacherRates.setRate(session, teacher.id, {
        hourlyRate: 1,
        effectiveFrom: '2027-01-01',
      }),
    ).rejects.toThrow('Teacher not found');
  });

  it('параллельные отметка, выплата и пересчёт не расходятся в суммах', async () => {
    const { session, teacher, ids } = await setup();
    for (const day of ['01', '02', '03', '04']) {
      await hold(session, ids, `2026-12-${day}`);
    }

    const [rate, payout, lesson] = await Promise.allSettled([
      teacherRates.setRate(session, teacher.id, {
        hourlyRate: 900,
        effectiveFrom: '2026-12-01',
        recalculateLessons: true,
      }),
      payouts.createPayout(session, {
        teacherId: teacher.id,
        from: '2026-12-01',
        to: '2026-12-31',
        paidOn: '2026-12-15',
        method: 'CASH',
      }),
      hold(session, ids, '2026-12-05'),
    ]);

    expect([rate.status, payout.status, lesson.status]).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);

    const expense = await prisma.expense.findFirstOrThrow({
      include: { payoutLessons: true },
    });
    const sum = expense.payoutLessons.reduce(
      (total, { teacherPay }) => total + Number(teacherPay),
      0,
    );
    expect(Number(expense.amount)).toBe(sum);
    // Невыплаченных занятий по старой ставке не осталось
    expect(
      await prisma.lesson.count({
        where: { payoutExpenseId: null, teacherRate: 600 },
      }),
    ).toBe(0);
  });

  it('новый преподаватель получает первую ставку с даты начала работы', async () => {
    const { session } = await setup();
    const created = await teachers.createTeacher(session, {
      fullName: 'Новый Преподаватель',
      hourlyRate: 800,
      startedOn: '2027-02-01',
    });

    expect(created.hourlyRate).toBe('800.00');
    expect((await teacherRates.listRates(session, created.id)).items).toEqual([
      expect.objectContaining({
        effectiveFrom: '2027-02-01',
        status: 'UPCOMING',
      }),
    ]);
  });
});
