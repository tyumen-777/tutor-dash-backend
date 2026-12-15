import {
  createSchool,
  createSchoolWithStudent,
  createStudent,
  createTeacher,
  moscow,
  useDatabase,
  type Session,
} from './harness.js';

// «Сейчас» — вторник 15 декабря 2026, 15:00 по Москве
describe('Постоянное расписание (реальная база)', () => {
  const { prisma, lessons, students, scheduleRules, scheduleTopUp } =
    useDatabase();

  /** Вторник в 16:00: 15, 22, 29 декабря, 5 и 12 января. */
  const tuesday = (studentId: string, teacherId: string) => ({
    studentId,
    teacherId,
    weekdays: [2],
    startTime: '16:00',
    durationMin: 60 as const,
    validFrom: '2026-12-15',
  });
  const TUESDAYS = [
    '2026-12-15 16:00',
    '2026-12-22 16:00',
    '2026-12-29 16:00',
    '2027-01-05 16:00',
    '2027-01-12 16:00',
  ];

  async function planned(studentId: string): Promise<string[]> {
    const items = await prisma.lesson.findMany({
      where: { status: 'SCHEDULED', participants: { some: { studentId } } },
      orderBy: { startsAt: 'asc' },
    });

    return items.map((lesson) =>
      new Date(lesson.startsAt.getTime() + 3 * 3_600_000)
        .toISOString()
        .slice(0, 16)
        .replace('T', ' '),
    );
  }

  const lessonAt = (studentId: string, date: string, time: string) =>
    prisma.lesson.findFirstOrThrow({
      where: {
        startsAt: moscow(date, time),
        participants: { some: { studentId } },
      },
    });

  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    const { items } = await scheduleRules.createRules(
      school.session,
      tuesday(school.student.id, school.teacher.id),
    );

    return { ...school, rule: items[0] };
  }

  it('ставит занятия на 4 недели вперёд', async () => {
    const { student, rule } = await setup();

    expect(await planned(student.id)).toEqual(TUESDAYS);
    expect(rule).toMatchObject({
      weekday: 2,
      startTime: '16:00',
      validFrom: '2026-12-15',
      validTo: null,
      conflictDates: [],
    });
  });

  it('создаёт отдельное правило на каждый день недели', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const { items } = await scheduleRules.createRules(session, {
      ...tuesday(student.id, teacher.id),
      weekdays: [4, 1],
      validFrom: '2026-12-28',
    });

    expect(items.map((rule) => rule.weekday)).toEqual([1, 4]);
    expect(await planned(student.id)).toEqual([
      '2026-12-28 16:00',
      '2026-12-31 16:00',
      '2027-01-04 16:00',
      '2027-01-07 16:00',
      '2027-01-11 16:00',
    ]);
  });

  it('пополняет календарь и не создаёт занятия повторно', async () => {
    const { student } = await setup();

    await Promise.all([scheduleTopUp.topUp(), scheduleTopUp.topUp()]);
    expect(await planned(student.id)).toEqual(TUESDAYS);

    vi.setSystemTime(new Date(moscow('2026-12-22', '00:30')));
    const created = await Promise.all([
      scheduleTopUp.topUp(),
      scheduleTopUp.topUp(),
    ]);

    expect(created.sort()).toEqual([0, 1]);
    expect(await planned(student.id)).toEqual([
      ...TUESDAYS,
      '2027-01-19 16:00',
    ]);
  });

  it('не возвращает отменённые и перенесённые вручную занятия', async () => {
    const { session, student } = await setup();
    const canceled = await lessonAt(student.id, '2026-12-22', '16:00');
    const moved = await lessonAt(student.id, '2026-12-29', '16:00');

    await lessons.cancelLesson(session, canceled.id, {});
    await lessons.rescheduleLesson(session, moved.id, {
      startsAt: moscow('2026-12-30', '12:00'),
    });
    await scheduleTopUp.topUp();

    expect(await planned(student.id)).toEqual([
      '2026-12-15 16:00',
      '2026-12-30 12:00',
      '2027-01-05 16:00',
      '2027-01-12 16:00',
    ]);
  });

  it('пропускает занятые даты, показывает их и заполняет позже', async () => {
    const { session, organization, student, teacher } =
      await createSchoolWithStudent(prisma);
    const other = await createStudent(prisma, organization.id, teacher.id);
    const busy = await lessons.scheduleLesson(session, {
      studentId: other.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-22', '15:30'),
      durationMin: 60,
    });

    const { items } = await scheduleRules.createRules(
      session,
      tuesday(student.id, teacher.id),
    );
    expect(items[0].conflictDates).toEqual(['2026-12-22']);
    expect(await planned(student.id)).toEqual(
      TUESDAYS.filter((date) => !date.startsWith('2026-12-22')),
    );

    await lessons.cancelLesson(session, busy.id, {});
    await scheduleTopUp.topUp();

    expect(await planned(student.id)).toEqual(TUESDAYS);
    const schedule = await scheduleRules.listRules(session, student.id);
    expect(schedule.items[0].conflictDates).toEqual([]);
  });

  it('не принимает второе постоянное занятие на то же время', async () => {
    const { session, organization, teacher } = await setup();
    const other = await createStudent(prisma, organization.id, teacher.id);

    await expect(
      scheduleRules.createRules(session, {
        ...tuesday(other.id, teacher.id),
        startTime: '16:30',
      }),
    ).rejects.toThrow('Teacher already has a regular lesson at this time');

    // Встык — можно
    await scheduleRules.createRules(session, {
      ...tuesday(other.id, teacher.id),
      startTime: '17:00',
    });
    expect(await planned(other.id)).toHaveLength(5);
  });

  it('отклоняет расписание, если заняты все даты', async () => {
    const { session, organization, student, teacher } =
      await createSchoolWithStudent(prisma);
    const other = await createStudent(prisma, organization.id, teacher.id);

    for (const date of TUESDAYS) {
      await lessons.scheduleLesson(session, {
        studentId: other.id,
        teacherId: teacher.id,
        startsAt: moscow(date.slice(0, 10), '16:00'),
        durationMin: 60,
      });
    }

    await expect(
      scheduleRules.createRules(session, tuesday(student.id, teacher.id)),
    ).rejects.toThrow('Teacher is busy at this time on all upcoming dates');
    expect(await prisma.scheduleRule.count()).toBe(0);
  });

  it('берёт в серию занятие, уже запланированное вручную', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const manual = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-22', '16:00'),
      durationMin: 60,
    });

    const { items } = await scheduleRules.createRules(
      session,
      tuesday(student.id, teacher.id),
    );

    expect(items[0].conflictDates).toEqual([]);
    expect(await planned(student.id)).toEqual(TUESDAYS);
    expect(await lessons.getLesson(session, manual.id)).toMatchObject({
      scheduleRuleId: items[0].id,
    });
  });

  it('меняет все занятия с даты, не трогая более ранние', async () => {
    const { session, organization, student, rule } = await setup();
    const teacher = await createTeacher(prisma, organization.id);

    const { items } = await scheduleRules.updateRule(session, rule.id, {
      from: '2026-12-28',
      teacherId: teacher.id,
      weekday: 3,
      startTime: '18:30',
    });

    expect(await planned(student.id)).toEqual([
      '2026-12-15 16:00',
      '2026-12-22 16:00',
      '2026-12-30 18:30',
      '2027-01-06 18:30',
    ]);
    expect(items).toMatchObject([
      { id: rule.id, validTo: '2026-12-27' },
      { weekday: 3, validFrom: '2026-12-28', teacher: { id: teacher.id } },
    ]);
  });

  it('при смене времени отменённая дата остаётся отменённой', async () => {
    const { session, student, rule } = await setup();
    const canceled = await lessonAt(student.id, '2026-12-29', '16:00');
    await lessons.cancelLesson(session, canceled.id, {});

    // Правило начиналось сегодня, поэтому полностью заменяется новым
    const { items } = await scheduleRules.updateRule(session, rule.id, {
      from: '2026-12-15',
      startTime: '17:00',
    });

    expect(items).toHaveLength(1);
    expect(await planned(student.id)).toEqual([
      '2026-12-15 17:00',
      '2026-12-22 17:00',
      '2027-01-05 17:00',
      '2027-01-12 17:00',
    ]);
  });

  it('не ставит второе занятие в день, когда одно уже прошло', async () => {
    const { session, student, rule } = await setup();
    const today = await lessonAt(student.id, '2026-12-15', '16:00');
    vi.setSystemTime(new Date(moscow('2026-12-15', '17:30')));
    await lessons.completeLesson(session, today.id, {
      attendance: 'ATTENDED',
    });

    await scheduleRules.updateRule(session, rule.id, {
      from: '2026-12-15',
      startTime: '19:00',
    });

    expect((await planned(student.id))[0]).toBe('2026-12-22 19:00');
  });

  it('завершает расписание с даты', async () => {
    const { session, student, rule } = await setup();

    const ended = await scheduleRules.endRule(session, rule.id, {
      from: '2026-12-29',
    });
    expect(ended.items[0].validTo).toBe('2026-12-28');
    await scheduleTopUp.topUp();
    expect(await planned(student.id)).toEqual(TUESDAYS.slice(0, 2));

    await expect(
      scheduleRules.endRule(session, rule.id, { from: '2027-01-10' }),
    ).rejects.toThrow('Schedule rule has already ended');

    expect(
      await scheduleRules.endRule(session, rule.id, { from: '2026-12-15' }),
    ).toEqual({ items: [] });
    expect(await planned(student.id)).toEqual([]);
  });

  it('пауза убирает занятия, возвращение ставит их снова', async () => {
    const { session, student, teacher } = await setup();
    const single = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-17', '12:00'),
      durationMin: 60,
    });

    await students.updateStudent(session, student.id, { status: 'PAUSED' });
    await scheduleTopUp.topUp();
    expect(await planned(student.id)).toEqual([]);
    expect(await lessons.getLesson(session, single.id)).toMatchObject({
      status: 'CANCELED',
      cancelReason: 'Ученик на паузе',
    });

    // Форма ученика присылает статус при каждом сохранении
    await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-18', '12:00'),
      durationMin: 60,
    });
    await students.updateStudent(session, student.id, { status: 'PAUSED' });
    expect(await planned(student.id)).toEqual(['2026-12-18 12:00']);

    await students.updateStudent(session, student.id, { status: 'ACTIVE' });
    expect(await planned(student.id)).toEqual([
      '2026-12-15 16:00',
      '2026-12-18 12:00',
      ...TUESDAYS.slice(1),
    ]);
  });

  it('после архива расписание не возобновляется само', async () => {
    const { session, student } = await setup();

    await students.archiveStudent(session, student.id);
    await scheduleTopUp.topUp();
    expect(await planned(student.id)).toEqual([]);

    vi.setSystemTime(new Date(moscow('2026-12-16', '10:00')));
    await students.restoreStudent(session, student.id);
    await scheduleTopUp.topUp();
    expect(await planned(student.id)).toEqual([]);
  });

  it('проверяет дату начала, длительность и чужую школу', async () => {
    const { session, student, teacher, rule } = await setup();
    const input = { ...tuesday(student.id, teacher.id), weekdays: [5] };

    await expect(
      scheduleRules.createRules(session, { ...input, validFrom: '2026-12-14' }),
    ).rejects.toThrow('Schedule cannot start in the past');
    await expect(
      scheduleRules.createRules(session, { ...input, durationMin: 90 }),
    ).rejects.toThrow('is not enabled');

    const stranger = await createSchool(prisma);
    await expect(
      scheduleRules.listRules(stranger.session, student.id),
    ).rejects.toThrow('Student not found');
    await expect(
      scheduleRules.createRules(stranger.session, input),
    ).rejects.toThrow('Student not found');
    await expect(
      scheduleRules.endRule(stranger.session, rule.id, { from: '2026-12-15' }),
    ).rejects.toThrow('Schedule rule not found');
  });

  it('преподаватель видит только своё расписание с учеником', async () => {
    const { session, organization, student, teacher } = await setup();
    const second = await createTeacher(prisma, organization.id);
    await scheduleRules.createRules(session, {
      ...tuesday(student.id, second.id),
      weekdays: [4],
    });
    const id = `t-${teacher.id}`;
    await prisma.user.create({
      data: { id, name: 'Преподаватель', email: `${teacher.id}@example.test` },
    });
    await prisma.member.create({
      data: {
        id,
        organizationId: organization.id,
        userId: id,
        role: 'teacher',
      },
    });
    await prisma.teacher.update({
      where: { id: teacher.id },
      data: { memberId: id },
    });
    const own: Session = {
      user: { id },
      session: { activeOrganizationId: organization.id },
    };

    const { items } = await scheduleRules.listRules(own, student.id);
    expect(items.map((item) => item.teacher.id)).toEqual([teacher.id]);
  });

  it('список занятий может не показывать предстоящие', async () => {
    const { session, student } = await setup();
    const query = { studentId: student.id, limit: 20, offset: 0 };

    expect((await lessons.listLessons(session, query)).total).toBe(5);
    expect(
      (await lessons.listLessons(session, { ...query, upcoming: false })).total,
    ).toBe(0);
  });
});
