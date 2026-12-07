import { ConflictException } from '@nestjs/common';

import {
  createSchoolWithStudent,
  expectLedgerConsistent,
  lessonsLeft,
  moscow,
  useDatabase,
} from './harness.js';

describe('Оплаты (реальная база)', () => {
  const { prisma, payments, lessons, students } = useDatabase();

  it('отмена оплаты запрещена, пока из пакета списано хоть одно занятие', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'CARD',
    });
    const lesson = await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-10', '15:00'),
      durationMin: 60,
    });

    await expect(payments.cancelPayment(session, payment.id)).rejects.toThrow(
      'Lessons from this package have already been used',
    );

    // После отмены занятия пакет снова целый, и оплату можно отменить
    await lessons.cancelLesson(session, lesson.id, {});
    const canceled = await payments.cancelPayment(session, payment.id);

    expect(canceled.status).toBe('CANCELED');
    expect(await lessonsLeft(prisma, student.id)).toBe(0);
    await expectLedgerConsistent(prisma, student.id);

    // Отменённая оплата не входит в итоги списка
    const list = await payments.listPayments(session, { limit: 20, offset: 0 });

    expect(list.summary).toEqual({
      totalAmount: '0.00',
      paymentsCount: 0,
      lessonsCount: 0,
    });
  });

  it('в пакете нельзя оставить занятий меньше, чем уже списано', async () => {
    const { session, student, teacher } = await createSchoolWithStudent(prisma);
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 4000,
      lessonsCount: 4,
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

    await expect(
      payments.updatePayment(session, payment.id, { lessonsCount: 2 }),
    ).rejects.toThrow('Package already has 3 used lessons');
    expect(await lessonsLeft(prisma, student.id)).toBe(1);

    // До трёх — можно: остаток становится нулём, пакет исчерпан
    await payments.updatePayment(session, payment.id, { lessonsCount: 3 });
    expect(await lessonsLeft(prisma, student.id)).toBe(0);

    // И обратно увеличить — остаток вырастет на разницу
    await payments.updatePayment(session, payment.id, { lessonsCount: 8 });
    expect(await lessonsLeft(prisma, student.id)).toBe(5);
    await expectLedgerConsistent(prisma, student.id);
  });

  it('отмена оплаты и списание занятия одновременно не ломают баланс', async () => {
    // Гонка проверяется много раз: какая из операций успеет первой, заранее неизвестно
    for (let round = 0; round < 10; round += 1) {
      const { session, student, teacher } =
        await createSchoolWithStudent(prisma);
      const payment = await payments.createPayment(session, {
        studentId: student.id,
        amount: 1000,
        lessonsCount: 1,
        paidOn: '2026-12-01',
        method: 'CASH',
      });

      const [cancel, lesson] = await Promise.allSettled([
        payments.cancelPayment(session, payment.id),
        lessons.createLesson(session, {
          studentId: student.id,
          teacherId: teacher.id,
          startsAt: moscow('2026-12-10', '15:00'),
          durationMin: 60,
        }),
      ]);

      // Ровно одна операция проходит, вторая получает 409
      expect(
        [cancel, lesson].filter((result) => result.status === 'fulfilled'),
      ).toHaveLength(1);

      const stored = await prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
      });
      const lessonsCount = await prisma.lesson.count({
        where: { participants: { some: { studentId: student.id } } },
      });

      if (cancel.status === 'fulfilled') {
        expect(lesson.status === 'rejected' && lesson.reason).toBeInstanceOf(
          ConflictException,
        );
        expect(stored.status).toBe('CANCELED');
        expect(lessonsCount).toBe(0);
      } else {
        expect(cancel.reason).toBeInstanceOf(ConflictException);
        expect(stored.status).toBe('COMPLETED');
        expect(lessonsCount).toBe(1);
      }

      expect(await lessonsLeft(prisma, student.id)).toBe(0);
      await expectLedgerConsistent(prisma, student.id);
    }
  });

  it('оплату нельзя дважды отменить', async () => {
    const { session, student } = await createSchoolWithStudent(prisma);
    const payment = await payments.createPayment(session, {
      studentId: student.id,
      amount: 1000,
      lessonsCount: 1,
      paidOn: '2026-12-01',
      method: 'CASH',
    });

    const results = await Promise.allSettled([
      payments.cancelPayment(session, payment.id),
      payments.cancelPayment(session, payment.id),
    ]);

    expect(
      results.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    // Журнал пакета: +1 при оплате и −1 при отмене, без двойного списания
    await expectLedgerConsistent(prisma, student.id);
    expect(
      await prisma.financeLog.count({
        where: { entityId: payment.id, action: 'CANCELED' },
      }),
    ).toBe(1);
  });

  it('оплату ученика в архиве не принять, а остаток после возврата из архива сохраняется', async () => {
    const { session, student } = await createSchoolWithStudent(prisma);

    await payments.createPayment(session, {
      studentId: student.id,
      amount: 3000,
      lessonsCount: 3,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    await students.archiveStudent(session, student.id);

    await expect(
      payments.createPayment(session, {
        studentId: student.id,
        amount: 1000,
        lessonsCount: 1,
        paidOn: '2026-12-02',
        method: 'CASH',
      }),
    ).rejects.toThrow('Student is archived');

    const restored = await students.restoreStudent(session, student.id);

    expect(restored.lessonsLeft).toBe(3);
  });

  it('оплата не может быть датирована будущим днём школы', async () => {
    const { session, student } = await createSchoolWithStudent(prisma);

    await expect(
      payments.createPayment(session, {
        studentId: student.id,
        amount: 1000,
        lessonsCount: 1,
        paidOn: '2026-12-16',
        method: 'CASH',
      }),
    ).rejects.toThrow('paidOn cannot be in the future');
  });
});
