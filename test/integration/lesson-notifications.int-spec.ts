import {
  createSchoolWithStudent,
  moscow,
  useDatabase,
  type Harness,
} from './harness.js';

// Уведомления ставятся в очередь в транзакции проведения занятия;
// остаток в тексте — после списания этого занятия
describe('Уведомления ученику о проведённом занятии (реальная база)', () => {
  const { prisma, payments, lessons } = useDatabase();

  async function setup(chatIds: bigint[] = [1001n]) {
    const school = await createSchoolWithStudent(prisma);

    // createSchool выключает уведомления; включаем как у новой школы
    await prisma.organization.update({
      where: { id: school.organization.id },
      data: { notifyLessonCompleted: true, lowBalanceNotifyAt: 1 },
    });

    for (const chatId of chatIds) {
      await prisma.telegramLink.create({
        data: {
          organizationId: school.organization.id,
          studentId: school.student.id,
          chatId,
        },
      });
    }

    return school;
  }

  function holdLesson(
    school: Awaited<ReturnType<typeof setup>>,
    time: string,
    extra: Partial<Parameters<Harness['lessons']['createLesson']>[1]> = {},
  ) {
    return lessons.createLesson(school.session, {
      studentId: school.student.id,
      teacherId: school.teacher.id,
      startsAt: moscow('2026-12-10', time),
      durationMin: 60,
      ...extra,
    });
  }

  function notifications(studentId: string) {
    return prisma.notification.findMany({
      where: { studentId },
      orderBy: [{ createdAt: 'asc' }, { chatId: 'asc' }],
      select: { type: true, chatId: true, text: true },
    });
  }

  it('после занятия в каждый чат уходит сообщение с остатком', async () => {
    const school = await setup([1001n, 1002n]);

    await payments.createPayment(school.session, {
      studentId: school.student.id,
      amount: 4000,
      lessonsCount: 4,
      paidOn: '2026-12-01',
      method: 'TRANSFER',
    });
    await holdLesson(school, '15:00');

    const sent = await notifications(school.student.id);

    expect(sent.map((n) => [n.type, n.chatId])).toEqual([
      ['LESSON_COMPLETED', 1001n],
      ['LESSON_COMPLETED', 1002n],
    ]);
    expect(sent[0].text).toContain('✅ Занятие проведено');
    expect(sent[0].text).toContain('Остаток: 3 занятия.');
  });

  it('остаток на пороге — в сообщении предупреждение, долг — со знаком', async () => {
    const school = await setup();

    await payments.createPayment(school.session, {
      studentId: school.student.id,
      amount: 2000,
      lessonsCount: 2,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    await holdLesson(school, '10:00');
    await holdLesson(school, '12:00');
    await holdLesson(school, '14:00');

    const texts = (await notifications(school.student.id)).map((n) => n.text);

    // Порог — 1 занятие
    expect(texts[0]).toContain('❗️❗️❗️ Осталось 1 занятие.');
    expect(texts[1]).toContain('❗️❗️❗️ Оплаченные занятия закончились.');
    expect(texts[2]).toContain('в долг: 1 занятие');
  });

  it('без «о проведённом занятии» — одно предупреждение при пересечении порога', async () => {
    const school = await setup();

    await prisma.organization.update({
      where: { id: school.organization.id },
      data: { notifyLessonCompleted: false },
    });
    await payments.createPayment(school.session, {
      studentId: school.student.id,
      amount: 3000,
      lessonsCount: 3,
      paidOn: '2026-12-01',
      method: 'CASH',
    });
    await holdLesson(school, '10:00');
    await holdLesson(school, '12:00');
    await holdLesson(school, '14:00');

    const sent = await notifications(school.student.id);

    expect(sent.map((n) => n.type)).toEqual(['LOW_BALANCE']);
    expect(sent[0].text).toContain('осталось 1 занятие');
  });

  it('ученику без Telegram ничего не ставится', async () => {
    const school = await setup([]);

    await holdLesson(school, '15:00');

    expect(await notifications(school.student.id)).toEqual([]);
  });
});
