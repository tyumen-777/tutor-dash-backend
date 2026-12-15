import {
  createSchoolWithStudent,
  createTeacher,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  useDatabase,
  type Session,
} from './harness.js';

describe('Запланированные занятия (реальная база)', () => {
  const { prisma, payments, lessons, dashboard, periodLocks } = useDatabase();

  const buyPackage = (session: Session, studentId: string) =>
    payments.createPayment(session, {
      studentId,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

  /** Занятие 16 декабря в 15:00 по Москве; «сейчас» — 15 декабря, 15:00. */
  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    await buyPackage(school.session, school.student.id);
    const lesson = await lessons.scheduleLesson(school.session, {
      studentId: school.student.id,
      teacherId: school.teacher.id,
      startsAt: moscow('2026-12-16', '15:00'),
      durationMin: 60,
    });

    return { ...school, lesson };
  }

  const afterLesson = () =>
    vi.setSystemTime(new Date(moscow('2026-12-16', '16:30')));

  /** Отдельный вход преподавателя с единственной ролью teacher. */
  async function teacherSession(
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

    return {
      user: { id },
      session: { activeOrganizationId: organizationId },
    };
  }

  it('план ничего не списывает и не попадает в деньги', async () => {
    const { session, student, lesson } = await setup();

    expect(lesson).toMatchObject({
      status: 'SCHEDULED',
      attendance: null,
      teacherPay: null,
      debt: null,
    });
    expect(await lessonsLeft(prisma, student.id)).toBe(4);

    const summary = await dashboard.getSummary(session);
    expect(summary.lessons.completedCount).toBe(0);
    expect(summary.lessons.teacherPayTotal).toBe('0.00');
  });

  it('отметка «проведено» списывает занятие и начисляет оплату', async () => {
    const { session, student, lesson } = await setup();
    afterLesson();

    const held = await lessons.completeLesson(session, lesson.id, {
      attendance: 'ATTENDED',
      topic: 'Дроби',
    });

    expect(held).toMatchObject({
      status: 'COMPLETED',
      attendance: 'ATTENDED',
      teacherPay: '600.00',
      topic: 'Дроби',
    });
    expect(await lessonsLeft(prisma, student.id)).toBe(3);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('отметка «пропущено» платит преподавателю долю школы', async () => {
    const { session, student, lesson } = await setup();
    afterLesson();

    const held = await lessons.completeLesson(session, lesson.id, {
      attendance: 'MISSED',
    });

    expect(held.attendance).toBe('MISSED');
    expect(held.teacherPay).toBe('400.00');
    expect(await lessonsLeft(prisma, student.id)).toBe(3);
  });

  it('одновременные отметки списывают только одно занятие', async () => {
    const { session, student, lesson } = await setup();
    afterLesson();

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        lessons.completeLesson(session, lesson.id, { attendance: 'ATTENDED' }),
      ),
    );

    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(await lessonsLeft(prisma, student.id)).toBe(3);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('отметка и отмена одновременно: побеждает одна, остаток сходится', async () => {
    const { session, student, lesson } = await setup();
    afterLesson();

    const [completed] = await Promise.allSettled([
      lessons.completeLesson(session, lesson.id, { attendance: 'ATTENDED' }),
      lessons.cancelLesson(session, lesson.id, {}),
    ]);
    const { status } = await lessons.getLesson(session, lesson.id);

    expect(status).toBe(
      completed.status === 'fulfilled' ? 'COMPLETED' : 'CANCELED',
    );
    expect(await lessonsLeft(prisma, student.id)).toBe(
      status === 'COMPLETED' ? 3 : 4,
    );
    await expectLedgerConsistent(prisma, student.id);
  });

  it('без остатка занятие уходит в долг', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const lesson = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-16', '15:00'),
      durationMin: 60,
    });
    afterLesson();

    const held = await lessons.completeLesson(session, lesson.id, {
      attendance: 'ATTENDED',
    });

    expect(held.debt).toEqual({ settledAt: null });
  });

  it('будущее занятие нельзя отметить, прошедшее время — запланировать', async () => {
    const { session, student, teacher, lesson } = await setup();

    await expect(
      lessons.completeLesson(session, lesson.id, { attendance: 'ATTENDED' }),
    ).rejects.toThrow('not started');
    await expect(
      lessons.scheduleLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-15', '10:00'),
        durationMin: 60,
      }),
    ).rejects.toThrow('must be in the future');
  });

  it('перенос сохраняет исходное в истории и может пересекаться с ним', async () => {
    const { session, student, lesson } = await setup();

    const moved = await lessons.rescheduleLesson(session, lesson.id, {
      startsAt: moscow('2026-12-16', '15:30'),
    });

    expect(moved.status).toBe('SCHEDULED');
    expect(moved.student?.id).toBe(student.id);
    expect((await lessons.getLesson(session, lesson.id)).status).toBe(
      'RESCHEDULED',
    );
    await expect(
      lessons.rescheduleLesson(session, lesson.id, {
        startsAt: moscow('2026-12-17', '15:00'),
      }),
    ).rejects.toThrow('no longer planned');

    const calendar = await lessons.getCalendar(session, {
      from: '2026-12-14',
      to: '2026-12-20',
    });
    expect(calendar.items.map(({ id }) => id)).toEqual([moved.id]);
  });

  it('занятое время преподавателя отклоняется, исходное занятие не теряется', async () => {
    const { session, student, teacher, lesson } = await setup();
    const busy = {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-17', '15:00'),
      durationMin: 60 as const,
    };
    await lessons.scheduleLesson(session, busy);

    await expect(
      lessons.scheduleLesson(session, {
        ...busy,
        startsAt: moscow('2026-12-17', '15:30'),
      }),
    ).rejects.toThrow('already has a lesson');
    await expect(
      lessons.rescheduleLesson(session, lesson.id, {
        startsAt: busy.startsAt,
      }),
    ).rejects.toThrow('already has a lesson');
    expect((await lessons.getLesson(session, lesson.id)).status).toBe(
      'SCHEDULED',
    );
  });

  it('отмена плана не меняет остаток', async () => {
    const { session, student, lesson } = await setup();

    const canceled = await lessons.cancelLesson(session, lesson.id, {
      reason: 'Заболел',
    });

    expect(canceled).toMatchObject({
      status: 'CANCELED',
      cancelReason: 'Заболел',
    });
    expect(await lessonsLeft(prisma, student.id)).toBe(4);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('в закрытом месяце отметить нельзя, отменить можно', async () => {
    const { session, lesson } = await setup();
    vi.setSystemTime(new Date(moscow('2027-01-10', '12:00')));
    await periodLocks.closePeriod(session, '2026-12');

    await expect(
      lessons.completeLesson(session, lesson.id, { attendance: 'ATTENDED' }),
    ).rejects.toThrow('is closed');
    expect((await lessons.cancelLesson(session, lesson.id, {})).status).toBe(
      'CANCELED',
    );
  });

  it('календарь считает неотмеченные занятия за всё время', async () => {
    const { session, lesson } = await setup();
    const week = { from: '2026-12-21', to: '2026-12-27' };

    expect((await lessons.getCalendar(session, week)).unmarked.count).toBe(0);

    afterLesson();
    expect((await lessons.getCalendar(session, week)).unmarked).toEqual({
      count: 1,
      oldestStartsAt: lesson.startsAt,
    });
  });

  it('преподаватель видит и отмечает только свои занятия', async () => {
    const { session, organization, student, teacher, lesson } = await setup();
    const other = await createTeacher(prisma, organization.id);
    const foreign = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: other.id,
      startsAt: moscow('2026-12-16', '12:00'),
      durationMin: 60,
    });
    const own = await teacherSession(organization.id, teacher.id);
    afterLesson();

    const calendar = await lessons.getCalendar(own, {
      from: '2026-12-14',
      to: '2026-12-20',
      teacherId: other.id,
    });
    expect(calendar.items.map(({ id }) => id)).toEqual([lesson.id]);
    expect(calendar.unmarked.count).toBe(1);

    await expect(
      lessons.completeLesson(own, foreign.id, { attendance: 'ATTENDED' }),
    ).rejects.toThrow('not found');
    expect(
      (
        await lessons.completeLesson(own, lesson.id, {
          attendance: 'ATTENDED',
        })
      ).status,
    ).toBe('COMPLETED');
  });
});
