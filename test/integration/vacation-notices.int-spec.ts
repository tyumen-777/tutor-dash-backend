import { LessonReminders } from '../../src/api/telegram/lesson-reminders.js';
import type { TelegramApi } from '../../src/api/telegram/telegram-api.js';
import { VacationNoticesService } from '../../src/api/vacation/vacation-notices.service.js';
import {
  createSchool,
  createSchoolWithStudent,
  createStudent,
  moscow,
  useDatabase,
} from './harness.js';

// «Сейчас» — вторник 15 декабря 2026, 15:00 по Москве
describe('Сообщения о каникулах (реальная база)', () => {
  const { prisma, lessons, scheduleRules, students, vacations } = useDatabase();
  const telegram = { isEnabled: true } as unknown as TelegramApi;
  const notices = new VacationNoticesService(prisma, telegram);
  const NEW_YEAR = { dateFrom: '2026-12-31', dateTo: '2027-01-10' };

  const connect = (
    organizationId: string,
    studentId: string,
    chatId: bigint,
    notifyReminders = true,
  ) =>
    prisma.telegramLink.create({
      data: { organizationId, studentId, chatId, notifyReminders },
    });

  /** Очередь: чат, тип и строки о днях и первом занятии. */
  async function queued() {
    const items = await prisma.notification.findMany({
      orderBy: [{ createdAt: 'asc' }, { chatId: 'asc' }],
    });

    return items.map(({ chatId, type, text }) => ({
      chatId: Number(chatId),
      type,
      lines: text.split('\n').slice(3),
    }));
  }

  /** Анна занимается по вторникам в 16:00, чат 1; родитель — чат 2. */
  async function setup() {
    const school = await createSchoolWithStudent(prisma);
    const { session, organization, student, teacher } = school;
    await scheduleRules.createRules(session, {
      studentId: student.id,
      teacherId: teacher.id,
      weekdays: [2],
      startTime: '16:00',
      durationMin: 60,
      validFrom: '2026-12-15',
    });
    await connect(organization.id, student.id, 1n);
    await connect(organization.id, student.id, 2n, false);

    return school;
  }

  it('у каждого свои дни и своё первое занятие', async () => {
    const { session, organization, student, teacher } = await setup();
    const other = await createStudent(prisma, organization.id, teacher.id);
    const silent = await createStudent(prisma, organization.id, teacher.id);
    const paused = await createStudent(prisma, organization.id, teacher.id);
    await connect(organization.id, other.id, 3n);
    await connect(organization.id, paused.id, 4n);
    await students.updateStudent(session, paused.id, { status: 'PAUSED' });
    const { id } = await vacations.createVacation(session, NEW_YEAR);
    await vacations.createVacation(session, {
      studentId: student.id,
      dateFrom: '2027-01-11',
      dateTo: '2027-01-17',
    });

    const preview = await notices.previewNotice(session, id);
    expect(preview).toMatchObject({
      botEnabled: true,
      recipientsCount: 2,
      alreadySentCount: 0,
      withoutTelegram: [{ id: silent.id }],
    });
    expect(preview.exampleText).toContain('🌴 Каникулы');
    expect(await queued()).toEqual([]);

    expect(await notices.sendNotice(session, id)).toEqual({
      recipientsCount: 2,
    });
    expect(await queued()).toEqual([
      {
        chatId: 1,
        type: 'VACATION',
        lines: [
          'Когда: с 31 декабря по 17 января',
          // Этого занятия ещё нет в календаре: дата посчитана по расписанию
          'Первое занятие после каникул: 19 января, 16:00',
          `Преподаватель: ${teacher.fullName}`,
        ],
      },
      {
        chatId: 3,
        type: 'VACATION',
        lines: [
          'Когда: с 31 декабря по 10 января',
          'Первое занятие после каникул пока не назначено, время уточните в школе.',
        ],
      },
    ]);
  });

  it('то же сообщение второй раз не уходит, новые даты — уходят', async () => {
    const { session } = await setup();
    const { id } = await vacations.createVacation(session, NEW_YEAR);

    const results = await Promise.all([
      notices.sendNotice(session, id),
      notices.sendNotice(session, id),
    ]);
    expect(results.map((item) => item.recipientsCount).sort()).toEqual([0, 1]);
    expect(await notices.previewNotice(session, id)).toMatchObject({
      recipientsCount: 0,
      alreadySentCount: 1,
      exampleText: null,
    });

    await vacations.updateVacation(session, id, {
      dateFrom: '2026-12-31',
      dateTo: '2027-01-12',
    });
    expect(await notices.sendNotice(session, id)).toEqual({
      recipientsCount: 1,
    });

    // Вернули прежние даты: последнее сообщение теперь неверно
    vi.setSystemTime(new Date(moscow('2026-12-15', '15:05')));
    await vacations.updateVacation(session, id, NEW_YEAR);
    expect(await notices.sendNotice(session, id)).toEqual({
      recipientsCount: 1,
    });
  });

  it('отменённое ближайшее занятие не называется первым', async () => {
    const { session, student } = await setup();
    const { id } = await vacations.createVacation(session, NEW_YEAR);
    const lesson = await prisma.lesson.findFirstOrThrow({
      where: {
        startsAt: moscow('2027-01-12', '16:00'),
        participants: { some: { studentId: student.id } },
      },
    });
    await lessons.cancelLesson(session, lesson.id, {});

    await notices.sendNotice(session, id);
    expect((await queued())[0].lines[1]).toBe(
      'Первое занятие после каникул: 19 января, 16:00',
    );
  });

  describe('уже напомнили о занятии', () => {
    const tick = () => new LessonReminders(prisma, telegram).tick();

    /** Напоминание о занятии 22 декабря уже в чате. */
    async function reminded(single = false) {
      const school = await setup();
      const { session, organization, student, teacher } = school;
      const startsAt = moscow('2026-12-22', single ? '12:00' : '16:00');
      const lesson = single
        ? await lessons.scheduleLesson(session, {
            studentId: student.id,
            teacherId: teacher.id,
            startsAt,
            durationMin: 60,
          })
        : await prisma.lesson.findFirstOrThrow({
            where: {
              startsAt,
              participants: { some: { studentId: student.id } },
            },
          });
      await prisma.notification.create({
        data: {
          organizationId: organization.id,
          studentId: student.id,
          chatId: 1n,
          type: 'LESSON_REMINDER',
          text: '-',
          status: 'SENT',
          lessonId: lesson.id,
          lessonStartsAt: startsAt,
          reminderMinutes: 1440,
        },
      });

      return { ...school, lesson };
    }

    const sent = async () =>
      (await queued())
        .map(({ type }) => type)
        .filter((type) => type !== 'LESSON_REMINDER')
        .sort();
    const days = { dateFrom: '2026-12-22', dateTo: '2026-12-27' };

    it('вместо «отменено» приходит сообщение о каникулах, одно', async () => {
      const { session } = await reminded();
      const { id } = await vacations.createVacation(session, days);

      await tick();
      expect(await sent()).toEqual(['VACATION']);
      expect(await notices.sendNotice(session, id)).toEqual({
        recipientsCount: 0,
      });
      await tick();
      expect(await sent()).toEqual(['VACATION']);
    });

    it('после кнопки «отменено» не приходит', async () => {
      const { session } = await reminded();
      const { id } = await vacations.createVacation(session, days);

      await notices.sendNotice(session, id);
      await tick();
      expect(await sent()).toEqual(['VACATION']);
    });

    it('о вручную отменённом разовом занятии сообщаем отдельно', async () => {
      const { session, lesson } = await reminded(true);
      const { id } = await vacations.createVacation(session, days);
      await notices.sendNotice(session, id);
      await lessons.cancelLesson(session, lesson.id, {});

      await tick();
      expect(await sent()).toEqual(['LESSON_CHANGED', 'VACATION']);
    });
  });

  it('проверяет бота, чужую школу, менеджера и конец каникул', async () => {
    const { session, organization } = await setup();
    const { id } = await vacations.createVacation(session, NEW_YEAR);
    const disabled = new VacationNoticesService(prisma, {
      isEnabled: false,
    } as unknown as TelegramApi);
    const stranger = await createSchool(prisma);
    await prisma.user.create({
      data: { id: 'manager', name: 'Менеджер', email: 'm@example.test' },
    });
    await prisma.member.create({
      data: {
        id: 'manager',
        organizationId: organization.id,
        userId: 'manager',
        role: 'manager',
      },
    });

    await expect(disabled.sendNotice(session, id)).rejects.toThrow(
      'Telegram bot is not configured',
    );
    await expect(notices.sendNotice(stranger.session, id)).rejects.toThrow(
      'Vacation not found',
    );
    await expect(
      notices.sendNotice(
        {
          user: { id: 'manager' },
          session: { activeOrganizationId: organization.id },
        },
        id,
      ),
    ).rejects.toThrow('Insufficient permissions');

    vi.setSystemTime(new Date(moscow('2027-01-11', '10:00')));
    await expect(notices.sendNotice(session, id)).rejects.toThrow(
      'Vacation has already ended',
    );
    expect(await queued()).toEqual([]);
  });
});
