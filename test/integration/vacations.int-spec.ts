import {
  createSchool,
  createSchoolWithStudent,
  createStudent,
  createTeacher,
  moscow,
  type Session,
  useDatabase,
} from './harness.js';

// «Сейчас» — вторник 15 декабря 2026, 15:00 по Москве
describe('Каникулы (реальная база)', () => {
  const { prisma, lessons, scheduleRules, scheduleTopUp, students, vacations } =
    useDatabase();

  const TUESDAYS = [
    '2026-12-15 16:00',
    '2026-12-22 16:00',
    '2026-12-29 16:00',
    '2027-01-05 16:00',
    '2027-01-12 16:00',
  ];
  const without = (...dates: string[]) =>
    TUESDAYS.filter((item) => !dates.includes(item.slice(0, 10)));
  const NEW_YEAR = {
    name: 'Новый год',
    dateFrom: '2026-12-31',
    dateTo: '2027-01-10',
  };

  async function planned(studentId: string): Promise<string[]> {
    const items = await prisma.lesson.findMany({
      where: { status: 'SCHEDULED', participants: { some: { studentId } } },
      orderBy: { startsAt: 'asc' },
    });

    return items.map(({ startsAt }) =>
      new Date(startsAt.getTime() + 3 * 3_600_000)
        .toISOString()
        .slice(0, 16)
        .replace('T', ' '),
    );
  }

  /** Вторники в 16:00 у ученика и в 17:00 у второго с тем же учителем. */
  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    const { session, organization, student, teacher } = school;
    const other = await createStudent(prisma, organization.id, teacher.id);
    const rule = {
      teacherId: teacher.id,
      weekdays: [2],
      durationMin: 60 as const,
      validFrom: '2026-12-15',
    };
    await scheduleRules.createRules(session, {
      ...rule,
      studentId: student.id,
      startTime: '16:00',
    });
    await scheduleRules.createRules(session, {
      ...rule,
      studentId: other.id,
      startTime: '17:00',
    });

    return { ...school, other };
  }

  async function memberSession(
    organizationId: string,
    role: string,
  ): Promise<Session> {
    const id = `${role}-${organizationId}`;
    await prisma.user.create({
      data: { id, name: role, email: `${id}@example.test` },
    });
    await prisma.member.create({
      data: { id, organizationId, userId: id, role },
    });

    return { user: { id }, session: { activeOrganizationId: organizationId } };
  }

  it('у школы и у ученика свои даты выхода', async () => {
    const { session, student, other } = await setup();

    await vacations.createVacation(session, NEW_YEAR);
    await vacations.createVacation(session, {
      studentId: student.id,
      dateFrom: '2027-01-11',
      dateTo: '2027-01-17',
    });
    await scheduleTopUp.topUp();

    expect(await planned(student.id)).toEqual(
      without('2027-01-05', '2027-01-12'),
    );
    expect(await planned(other.id)).toHaveLength(4);

    // Горизонт дошёл до 19 января: занятия продолжаются
    vi.setSystemTime(new Date(moscow('2026-12-22', '10:00')));
    await scheduleTopUp.topUp();
    expect((await planned(student.id)).at(-1)).toBe('2027-01-19 16:00');

    const { items } = await vacations.listVacations(session, {
      studentId: student.id,
    });
    expect(items.map((item) => [item.dateFrom, item.studentId])).toEqual([
      ['2026-12-31', null],
      ['2027-01-11', student.id],
    ]);
    expect((await vacations.listVacations(session, {})).items).toHaveLength(1);
  });

  it('удаление и сокращение возвращают занятия', async () => {
    const { session, student } = await setup();
    const { id } = await vacations.createVacation(session, {
      studentId: student.id,
      dateFrom: '2026-12-22',
      dateTo: '2027-01-05',
    });
    expect(await planned(student.id)).toEqual(
      without('2026-12-22', '2026-12-29', '2027-01-05'),
    );

    await vacations.updateVacation(session, id, {
      dateFrom: '2026-12-22',
      dateTo: '2026-12-28',
    });
    expect(await planned(student.id)).toEqual(without('2026-12-22'));

    // Сдвиг вперёд: одни дни освобождаются, другие занимаются
    await vacations.updateVacation(session, id, {
      dateFrom: '2026-12-29',
      dateTo: '2026-12-29',
    });
    expect(await planned(student.id)).toEqual(without('2026-12-29'));

    await vacations.deleteVacation(session, id);
    expect(await planned(student.id)).toEqual(TUESDAYS);
  });

  it('ранний выход: начавшиеся каникулы можно закончить', async () => {
    const { session, student } = await setup();
    const { id } = await vacations.createVacation(session, {
      studentId: student.id,
      dateFrom: '2026-12-16',
      dateTo: '2027-01-10',
    });

    vi.setSystemTime(new Date(moscow('2026-12-22', '10:00')));
    await vacations.updateVacation(session, id, {
      dateFrom: '2026-12-16',
      dateTo: '2026-12-21',
    });
    expect((await planned(student.id)).slice(0, 2)).toEqual([
      '2026-12-15 16:00',
      '2026-12-22 16:00',
    ]);

    await expect(
      vacations.updateVacation(session, id, {
        dateFrom: '2026-12-16',
        dateTo: '2026-12-30',
      }),
    ).rejects.toThrow('Vacation has already ended');
  });

  it('границы: первый и последний день входят целиком', async () => {
    const { session, organization, student } = await setup();
    const teacher = await createTeacher(prisma, organization.id);

    for (const [weekday, startTime] of [
      [3, '23:00'], // среда, 30 декабря — накануне
      [4, '00:00'], // четверг, 31 декабря — первый день
      [7, '23:00'], // воскресенье, 10 января — последний день
      [1, '00:00'], // понедельник, 11 января — уже занимаются
    ] as const) {
      await scheduleRules.createRules(session, {
        studentId: student.id,
        teacherId: teacher.id,
        weekdays: [weekday],
        startTime,
        durationMin: 60,
        validFrom: '2026-12-28',
      });
    }

    await vacations.createVacation(session, NEW_YEAR);
    const dates = await planned(student.id);

    expect(dates).toContain('2026-12-30 23:00');
    expect(dates).toContain('2027-01-11 00:00');
    expect(
      dates.filter((date) => date >= '2026-12-31' && date < '2027-01-11'),
    ).toEqual([]);
  });

  it('сегодняшнее уже начавшееся занятие остаётся', async () => {
    const { session, student } = await setup();
    vi.setSystemTime(new Date(moscow('2026-12-15', '16:10')));

    await vacations.createVacation(session, {
      dateFrom: '2026-12-15',
      dateTo: '2026-12-15',
    });

    expect(await planned(student.id)).toEqual(TUESDAYS);
  });

  it('разовые и перенесённые занятия отменяются только по просьбе', async () => {
    const { session, student, other, teacher } = await setup();
    const single = await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2027-01-06', '12:00'),
      durationMin: 60,
    });

    expect(await vacations.previewVacation(session, NEW_YEAR)).toMatchObject({
      lessonsCount: 2,
      studentsCount: 2,
      singleLessons: [{ id: single.id, teacherName: teacher.fullName }],
    });
    expect(
      await vacations.previewVacation(session, {
        studentId: other.id,
        dateFrom: NEW_YEAR.dateFrom,
        dateTo: NEW_YEAR.dateTo,
      }),
    ).toEqual({ lessonsCount: 1, studentsCount: 1, singleLessons: [] });

    const { id } = await vacations.createVacation(session, NEW_YEAR);
    expect(await planned(student.id)).toContain('2027-01-06 12:00');

    await vacations.updateVacation(session, id, {
      ...NEW_YEAR,
      cancelSingleLessons: true,
    });
    expect(await lessons.getLesson(session, single.id)).toMatchObject({
      status: 'CANCELED',
      cancelReason: 'Новый год',
    });
  });

  it('в каникулы можно заниматься разово, без дубля после удаления', async () => {
    const { session, student, teacher } = await setup();
    const { id } = await vacations.createVacation(session, NEW_YEAR);
    await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2027-01-05', '16:00'),
      durationMin: 60,
    });
    await scheduleTopUp.topUp();
    expect(await planned(student.id)).toEqual(TUESDAYS);

    await vacations.deleteVacation(session, id);
    expect(await planned(student.id)).toEqual(TUESDAYS);
  });

  it('новое расписание учитывает каникулы и не считает их занятостью', async () => {
    const { session, organization, student, teacher } =
      await createSchoolWithStudent(prisma);
    await vacations.createVacation(session, {
      dateFrom: '2026-12-15',
      dateTo: '2027-01-31',
    });
    const other = await createStudent(prisma, organization.id, teacher.id);
    await lessons.scheduleLesson(session, {
      studentId: other.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-22', '16:00'),
      durationMin: 60,
    });

    const { items } = await scheduleRules.createRules(session, {
      studentId: student.id,
      teacherId: teacher.id,
      weekdays: [2],
      startTime: '16:00',
      durationMin: 60,
      validFrom: '2026-12-15',
    });

    expect(items[0].conflictDates).toEqual([]);
    expect(await planned(student.id)).toEqual([]);
  });

  it('возвращение с паузы не ставит занятия в каникулы', async () => {
    const { session, student } = await setup();
    await vacations.createVacation(session, NEW_YEAR);
    await students.updateStudent(session, student.id, { status: 'PAUSED' });
    await students.updateStudent(session, student.id, { status: 'ACTIVE' });

    expect(await planned(student.id)).toEqual(without('2027-01-05'));
  });

  it('одновременное пополнение и правка расписания не возвращают занятия', async () => {
    const { session, student, other } = await setup();
    const { items } = await scheduleRules.listRules(session, student.id);
    vi.setSystemTime(new Date(moscow('2026-12-22', '10:00')));

    await Promise.all([
      scheduleTopUp.topUp(),
      vacations.createVacation(session, {
        dateFrom: '2026-12-23',
        dateTo: '2027-02-28',
      }),
      scheduleRules.updateRule(session, items[0].id, {
        from: '2026-12-22',
        startTime: '18:00',
      }),
      scheduleTopUp.topUp(),
    ]);

    expect(await planned(student.id)).toEqual([
      '2026-12-15 16:00',
      '2026-12-22 18:00',
    ]);
    expect(await planned(other.id)).toEqual([
      '2026-12-15 17:00',
      '2026-12-22 17:00',
    ]);
  });

  it('проверяет даты, пересечения и архив', async () => {
    const { session, student, other } = await setup();
    const { id } = await vacations.createVacation(session, NEW_YEAR);
    const own = { studentId: student.id, ...NEW_YEAR };

    await expect(
      vacations.createVacation(session, {
        dateFrom: '2026-12-14',
        dateTo: '2026-12-20',
      }),
    ).rejects.toThrow('Vacation cannot start in the past');
    await expect(
      vacations.createVacation(session, {
        dateFrom: '2027-01-10',
        dateTo: '2027-01-12',
      }),
    ).rejects.toThrow('Vacation overlaps another one');

    // С каникулами школы — можно, со своими — нет
    await vacations.createVacation(session, own);
    await expect(vacations.createVacation(session, own)).rejects.toThrow(
      'Vacation overlaps another one',
    );
    await vacations.updateVacation(session, id, NEW_YEAR);

    await students.archiveStudent(session, other.id);
    await expect(
      vacations.createVacation(session, { ...own, studentId: other.id }),
    ).rejects.toThrow('Student is archived');
  });

  it('менеджер ведёт каникулы учеников, но не школы', async () => {
    const { session, organization, student } = await setup();
    const manager = await memberSession(organization.id, 'manager');
    const { id } = await vacations.createVacation(session, NEW_YEAR);

    await expect(
      vacations.createVacation(manager, {
        dateFrom: '2027-02-01',
        dateTo: '2027-02-02',
      }),
    ).rejects.toThrow('Insufficient permissions');
    await expect(vacations.previewVacation(manager, NEW_YEAR)).rejects.toThrow(
      'Insufficient permissions',
    );
    await expect(
      vacations.updateVacation(manager, id, NEW_YEAR),
    ).rejects.toThrow('Insufficient permissions');
    await expect(vacations.deleteVacation(manager, id)).rejects.toThrow(
      'Insufficient permissions',
    );

    const own = await vacations.createVacation(manager, {
      studentId: student.id,
      dateFrom: '2027-01-11',
      dateTo: '2027-01-17',
    });
    await vacations.deleteVacation(manager, own.id);
  });

  it('чужая школа и чужой преподаватель ничего не видят', async () => {
    const { session, organization, student } = await setup();
    const { id } = await vacations.createVacation(session, {
      studentId: student.id,
      ...NEW_YEAR,
    });
    const stranger = await createSchool(prisma);

    await expect(
      vacations.listVacations(stranger.session, { studentId: student.id }),
    ).rejects.toThrow('Student not found');
    await expect(
      vacations.createVacation(stranger.session, {
        studentId: student.id,
        ...NEW_YEAR,
      }),
    ).rejects.toThrow('Student not found');
    await expect(
      vacations.deleteVacation(stranger.session, id),
    ).rejects.toThrow('Vacation not found');

    // Каникулы чужой школы не трогают наши занятия
    await vacations.createVacation(stranger.session, {
      dateFrom: '2026-12-15',
      dateTo: '2027-01-31',
    });
    expect(await planned(student.id)).toEqual(without('2027-01-05'));

    const teacher = await createTeacher(prisma, organization.id);
    const teacherSession = await memberSession(organization.id, 'teacher');
    await prisma.teacher.update({
      where: { id: teacher.id },
      data: { memberId: teacherSession.user.id },
    });
    await expect(
      vacations.listVacations(teacherSession, { studentId: student.id }),
    ).rejects.toThrow('Student not found');
    expect(await vacations.listVacations(teacherSession, {})).toEqual({
      items: [],
    });
  });
});
