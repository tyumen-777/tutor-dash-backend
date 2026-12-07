import { ConflictException } from '@nestjs/common';

import {
  createSchoolWithStudent,
  createStudent,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  useDatabase,
} from './harness.js';

describe('Списание занятий (реальная база)', () => {
  const { prisma, payments, lessons } = useDatabase();

  it('оплата начисляет пакет, проведённое занятие списывает одно', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 8000,
      lessonsCount: 8,
      paidOn: '2026-12-01',
      method: 'TRANSFER',
    });
    const lesson = await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    expect(lesson.status).toBe('COMPLETED');
    expect(lesson.teacherPay).toBe('600.00');
    expect(await lessonsLeft(prisma, student.id)).toBe(7);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('без оплаченных занятий занятие не вносится и ничего не меняет', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await expect(
      lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-10', '15:00'),
        durationMin: 60,
      }),
    ).rejects.toThrow('Student has no paid lessons left');

    expect(await prisma.lesson.count()).toBe(0);
  });

  it('отмена занятия возвращает его в пакет', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    const lesson = await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    expect(await lessonsLeft(prisma, student.id)).toBe(1);

    await lessons.cancelLesson(session, lesson.id, { reason: 'Заболел' });

    expect(await lessonsLeft(prisma, student.id)).toBe(2);
    await expectLedgerConsistent(prisma, student.id);

    // Отменённое занятие не освобождает время повторно и не отменяется дважды
    await expect(
      lessons.cancelLesson(session, lesson.id, {}),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(await lessonsLeft(prisma, student.id)).toBe(2);
  });

  it('удаление проведённого занятия тоже возвращает его в пакет', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    const lesson = await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    expect(await lessonsLeft(prisma, student.id)).toBe(0);

    await lessons.deleteLesson(session, lesson.id, {
      reason: 'Внесено по ошибке',
    });

    expect(await lessonsLeft(prisma, student.id)).toBe(1);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('занятие списывается с самого раннего пакета', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    const later = await payments.createPayment(session, {
      studentId: student.id,
      amount: 4500,
      lessonsCount: 3,
      paidOn: '2026-12-05',
      method: 'CARD',
    });
    const earlier = await payments.createPayment(session, {
      studentId: student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-01',
      method: 'CARD',
    });

    for (const time of ['10:00', '11:00', '12:00']) {
      await lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-10', time),
        durationMin: 60,
      });
    }

    const left = async (paymentId: string) => {
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: paymentId },
        select: {
          subscription: { select: { lessonsLeft: true, status: true } },
        },
      });

      return payment.subscription;
    };

    // Ранний пакет исчерпан, третье занятие ушло из позднего
    expect(await left(earlier.id)).toEqual({
      lessonsLeft: 0,
      status: 'EXHAUSTED',
    });
    expect(await left(later.id)).toEqual({ lessonsLeft: 2, status: 'ACTIVE' });
    await expectLedgerConsistent(prisma, student.id);
  });

  it('последнее занятие не списывается дважды при одновременных запросах', async () => {
    const { session, student, teacher, organization } =
      await createSchoolWithStudent(prisma);
    // Второе занятие ведёт другой преподаватель, чтобы не мешал запрет пересечений
    const otherTeacher = await prisma.teacher.create({
      data: {
        organizationId: organization.id,
        fullName: 'Второй преподаватель',
        hourlyRate: 600,
        startedOn: new Date('2026-01-01T00:00:00.000Z'),
      },
    });

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, index) =>
        lessons.createLesson(session, {
          studentId: student.id,
          teacherId: index % 2 === 0 ? teacher.id : otherTeacher.id,
          startsAt: moscow('2026-12-10', `${10 + index}:00`),
          durationMin: 60,
        }),
      ),
    );

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    for (const result of rejected) {
      expect(result.reason).toBeInstanceOf(ConflictException);
    }
    expect(await prisma.lesson.count()).toBe(1);
    expect(await lessonsLeft(prisma, student.id)).toBe(0);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('у преподавателя не может быть двух занятий в одно время', async () => {
    const { session, student, teacher, organization } =
      await createSchoolWithStudent(prisma);
    const secondStudent = await createStudent(
      prisma,
      organization.id,
      teacher.id,
    );

    for (const studentId of [student.id, secondStudent.id]) {
      await payments.createPayment(session, {
        studentId,
        amount: 2000,
        lessonsCount: 2,
        paidOn: '2026-12-01',
        method: 'CASH',
      });
    }

    await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    await expect(
      lessons.createLesson(session, {
        studentId: secondStudent.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-10', '15:30'),
        durationMin: 45,
      }),
    ).rejects.toThrow('Teacher already has a lesson at this time');

    // Списание второго ученика откатилось вместе с занятием
    expect(await lessonsLeft(prisma, secondStudent.id)).toBe(2);
    await expectLedgerConsistent(prisma, secondStudent.id);

    // Занятие встык после первого — можно
    await lessons.createLesson(session, {
      studentId: secondStudent.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '16:00'),
      durationMin: 45,
    });
  });

  it('занятие в будущем не вносится', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    // NOW = 15 декабря 15:00 по Москве
    await expect(
      lessons.createLesson(session, {
        studentId: student.id,
        teacherId: teacher.id,
        startsAt: moscow('2026-12-15', '15:30'),
        durationMin: 60,
      }),
    ).rejects.toThrow('startsAt cannot be in the future');
  });
});
