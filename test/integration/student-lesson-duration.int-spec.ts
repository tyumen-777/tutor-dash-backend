import { randomUUID } from 'node:crypto';

import { BadRequestException, ForbiddenException } from '@nestjs/common';

import type { SupportedLessonDuration } from '../../src/api/shared/lesson-duration.js';
import {
  createSchoolWithStudent,
  moscow,
  useDatabase,
  type Session,
} from './harness.js';

describe('Длительность занятий в карточке ученика (реальная база)', () => {
  const { prisma, lessons, students, scheduleRules } = useDatabase();

  async function setup(lessonDuration: SupportedLessonDuration | null) {
    const school = await createSchoolWithStudent(prisma);
    const organizationId = school.organization.id;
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
      where: { id: school.teacher.id },
      data: { memberId: member.id },
    });
    await students.updateStudent(school.session, school.student.id, {
      lessonDuration,
    });

    const teacherSession: Session = {
      user: { id: user.id },
      session: { activeOrganizationId: organizationId },
    };
    const lesson = {
      studentId: school.student.id,
      teacherId: school.teacher.id,
      startsAt: moscow('2026-12-14', '15:00'),
    };

    return { ...school, teacherSession, lesson };
  }

  it('занятие преподавателя получает длительность и оплату из карточки', async () => {
    const { teacherSession, lesson } = await setup(45);

    expect(await lessons.createLesson(teacherSession, lesson)).toMatchObject({
      durationMin: 45,
      teacherPay: '450.00',
    });
  });

  it('без длительности в карточке действует длительность школы', async () => {
    const { organization, teacherSession, lesson } = await setup(null);
    await prisma.organization.update({
      where: { id: organization.id },
      data: { defaultLessonDuration: 45 },
    });

    expect(await lessons.createLesson(teacherSession, lesson)).toMatchObject({
      durationMin: 45,
    });
  });

  it('другую длительность может указать менеджер, но не преподаватель', async () => {
    const { session, teacherSession, lesson } = await setup(45);
    const changed = { ...lesson, durationMin: 60 as const };

    await expect(
      lessons.createLesson(teacherSession, changed),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(await lessons.createLesson(session, changed)).toMatchObject({
      durationMin: 60,
      teacherPay: '600.00',
    });
  });

  it('отключённая школой длительность остаётся у ученика, но новым не выбирается', async () => {
    const { organization, session, teacherSession, student, lesson } =
      await setup(45);
    await prisma.organization.update({
      where: { id: organization.id },
      data: { lessonDurations: [60] },
    });

    expect(await lessons.createLesson(teacherSession, lesson)).toMatchObject({
      durationMin: 45,
    });
    expect(
      await lessons.scheduleLesson(session, {
        ...lesson,
        startsAt: moscow('2026-12-17', '15:00'),
        durationMin: 45,
      }),
    ).toMatchObject({ durationMin: 45 });
    // Форма присылает все поля: прежнее значение сохраняется без ошибки
    expect(
      await students.updateStudent(session, student.id, {
        firstName: 'Мария',
        lessonDuration: 45,
      }),
    ).toMatchObject({ firstName: 'Мария', lessonDuration: 45 });
    await expect(
      students.createStudent(session, {
        firstName: 'Пётр',
        status: 'ACTIVE',
        teacherIds: [],
        lessonDuration: 45,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('смена в карточке не трогает расписание и запланированные занятия', async () => {
    const { session, student, teacher, teacherSession } = await setup(60);
    await scheduleRules.createRules(session, {
      studentId: student.id,
      teacherId: teacher.id,
      weekdays: [2],
      startTime: '16:00',
      durationMin: 60,
      validFrom: '2026-12-15',
    });
    const read = () =>
      prisma.lesson.findMany({
        where: { participants: { some: { studentId: student.id } } },
        orderBy: { startsAt: 'asc' },
        select: { id: true, startsAt: true, endsAt: true },
      });
    const before = await read();

    await students.updateStudent(session, student.id, { lessonDuration: 45 });

    expect(before.length).toBeGreaterThan(0);
    expect(await read()).toEqual(before);
    const { items } = await scheduleRules.listRules(session, student.id);
    expect(items[0].durationMin).toBe(60);

    // Отметка преподавателем сохраняет запланированную длительность
    vi.setSystemTime(new Date(before[0].endsAt.getTime() + 60_000));
    expect(
      await lessons.completeLesson(teacherSession, before[0].id, {
        attendance: 'ATTENDED',
      }),
    ).toMatchObject({ durationMin: 60, teacherPay: '600.00' });
  });
});
