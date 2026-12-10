import { randomUUID } from 'node:crypto';

import { ForbiddenException, NotFoundException } from '@nestjs/common';

import {
  createSchool,
  createTeacher,
  expectLedgerConsistent,
  moscow,
  useDatabase,
  type Harness,
  type Session,
} from './harness.js';

describe('Несколько преподавателей у ученика (реальная база)', () => {
  const { prisma, payments, lessons, students } = useDatabase();

  /** Сессия участника, у которого из ролей только teacher. */
  async function teacherSession(
    organizationId: string,
    teacherId: string,
  ): Promise<Session> {
    const id = randomUUID().slice(0, 8);
    const user = await prisma.user.create({
      data: {
        id: `user-${id}`,
        name: 'Преподаватель',
        email: `teacher-${id}@example.test`,
      },
    });
    const member = await prisma.member.create({
      data: {
        id: `member-${id}`,
        organizationId,
        userId: user.id,
        role: 'teacher',
      },
    });

    await prisma.teacher.update({
      where: { id: teacherId },
      data: { memberId: member.id },
    });

    return {
      user: { id: user.id },
      session: { activeOrganizationId: organizationId },
    };
  }

  async function sharedStudent() {
    const school = await createSchool(prisma);
    const organizationId = school.organization.id;
    const [first, second, outsider] = await Promise.all([
      createTeacher(prisma, organizationId, 600),
      createTeacher(prisma, organizationId, 900),
      createTeacher(prisma, organizationId, 600),
    ]);
    const student = await students.createStudent(school.session, {
      firstName: 'Анна',
      status: 'ACTIVE',
      teacherIds: [first.id, second.id],
    });

    return { ...school, first, second, outsider, student };
  }

  const holdLesson = (
    session: Session,
    ids: { studentId: string; teacherId: string },
    date: string,
  ): ReturnType<Harness['lessons']['createLesson']> =>
    lessons.createLesson(session, {
      ...ids,
      startsAt: moscow(date, '15:00'),
      durationMin: 60,
    });

  it('занятия у обоих преподавателей списываются с общего пакета', async () => {
    const { session, first, second, student } = await sharedStudent();

    expect(student.teachers.map((teacher) => teacher.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    const withFirst = await holdLesson(
      session,
      { studentId: student.id, teacherId: first.id },
      '2026-12-02',
    );
    const withSecond = await holdLesson(
      session,
      { studentId: student.id, teacherId: second.id },
      '2026-12-03',
    );

    // Каждому — по своей ставке, а урок с ученика — один и тот же
    expect(withFirst.teacherPay).toBe('600.00');
    expect(withSecond.teacherPay).toBe('900.00');
    expect(
      (await students.getStudentBalance(session, student.id)).lessonsLeft,
    ).toBe(2);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('второй преподаватель видит общего ученика и проводит занятие, чужой — нет', async () => {
    const { session, organization, second, outsider, student } =
      await sharedStudent();
    const secondSession = await teacherSession(organization.id, second.id);
    const outsiderSession = await teacherSession(organization.id, outsider.id);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    const list = await students.listStudents(secondSession, {
      limit: 50,
      offset: 0,
      sort: 'name',
      order: 'asc',
    });
    expect(list.items.map((item) => item.id)).toEqual([student.id]);
    // Других преподавателей ученика он не видит — ни в списке, ни в карточке
    const ownOnly = [
      { id: second.id, fullName: second.fullName, isActive: true },
    ];
    expect(list.items[0].teachers).toEqual(ownOnly);
    expect(
      (await students.getStudent(secondSession, student.id)).teachers,
    ).toEqual(ownOnly);
    // Сортировка по остатку идёт другим путём выборки
    expect(
      (
        await students.listStudents(secondSession, {
          limit: 50,
          offset: 0,
          sort: 'lessonsLeft',
          order: 'asc',
        })
      ).items[0].teachers,
    ).toEqual(ownOnly);
    // Владелец по-прежнему видит обоих
    expect(
      (await students.getStudent(session, student.id)).teachers,
    ).toHaveLength(2);

    await holdLesson(
      secondSession,
      { studentId: student.id, teacherId: second.id },
      '2026-12-14',
    );
    expect(
      (await students.getStudentBalance(secondSession, student.id)).lessonsLeft,
    ).toBe(1);

    await expect(
      students.getStudent(outsiderSession, student.id),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      holdLesson(
        outsiderSession,
        { studentId: student.id, teacherId: outsider.id },
        '2026-12-14',
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('обновление набора преподавателей заменяет его целиком', async () => {
    const { session, first, second, outsider, student } = await sharedStudent();

    const updated = await students.updateStudent(session, student.id, {
      teacherIds: [second.id, outsider.id],
    });
    expect(updated.teachers.map((teacher) => teacher.id).sort()).toEqual(
      [second.id, outsider.id].sort(),
    );

    // Архивного уже назначенного оставляем, нового архивного не добавить
    await prisma.teacher.update({
      where: { id: second.id },
      data: { isActive: false, endedOn: new Date('2026-12-10T00:00:00.000Z') },
    });
    await expect(
      students.updateStudent(session, student.id, {
        teacherIds: [second.id, outsider.id],
      }),
    ).resolves.toBeDefined();
    await expect(
      students.updateStudent(session, student.id, {
        teacherIds: [first.id],
      }),
    ).resolves.toMatchObject({ teachers: [{ id: first.id }] });
    await expect(
      students.updateStudent(session, student.id, {
        teacherIds: [first.id, second.id],
      }),
    ).rejects.toThrow('Teacher is archived');

    await expect(
      students.updateStudent(session, student.id, { teacherIds: [] }),
    ).resolves.toMatchObject({ teachers: [] });
  });
});
