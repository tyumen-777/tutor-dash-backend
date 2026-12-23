import { LessonReminders } from '../../src/api/telegram/lesson-reminders.js';
import { NotificationSender } from '../../src/api/telegram/notification-sender.js';
import { StudentTelegramService } from '../../src/api/telegram/student-telegram.service.js';
import type { TelegramApi } from '../../src/api/telegram/telegram-api.js';
import { TelegramUpdatesService } from '../../src/api/telegram/telegram-updates.service.js';
import { MetricsService } from '../../src/infra/metrics/metrics.service.js';
import {
  createSchool,
  createSchoolWithStudent,
  createStudent,
  createTeacher,
  moscow,
  useDatabase,
} from './harness.js';

const CHILD = 1001n;
const PARENT = 1002n;
const ADULT = 1003n;

// «Сейчас» — вторник 15 декабря 2026, 15:00 по Москве
describe('Напоминания о занятиях (реальная база)', () => {
  const { prisma, lessons, students, scheduleRules } = useDatabase();
  const sendMessage =
    vi.fn<(chatId: bigint | number, text: string) => Promise<void>>();
  const telegram = {
    isEnabled: true,
    sendMessage,
    getUsername: () => Promise.resolve('test_bot'),
  } as unknown as TelegramApi;

  beforeEach(() => {
    sendMessage.mockReset();
    sendMessage.mockResolvedValue(undefined);
  });

  const queue = () => new LessonReminders(prisma, telegram).tick();
  const deliver = () =>
    new NotificationSender(prisma, telegram, new MetricsService()).tick();

  /** Один проход фоновых задач; возвращает, что пришло в чаты. */
  async function run(): Promise<string[]> {
    sendMessage.mockClear();
    await queue();
    await deliver();

    return sendMessage.mock.calls.map(([chatId, text]) => {
      const lines = text.split('\n');
      const times = lines
        .filter((line) => /^(Когда|Было|Стало)/.test(line))
        .join('; ');

      return `${chatId} ${lines[0].split(' — ')[0]} ${times}`;
    });
  }

  async function setup(
    lessonReminderMinutes = [1440, 120],
    links = [{ chatId: CHILD, notifyAttendance: false, notifyReminders: true }],
  ) {
    const school = await createSchoolWithStudent(prisma);

    await prisma.organization.update({
      where: { id: school.organization.id },
      data: { lessonReminderMinutes },
    });
    await prisma.telegramLink.createMany({
      data: links.map((link) => ({
        organizationId: school.organization.id,
        studentId: school.student.id,
        ...link,
      })),
    });

    return {
      ...school,
      plan: (date: string, time: string) =>
        lessons.scheduleLesson(school.session, {
          studentId: school.student.id,
          teacherId: school.teacher.id,
          startsAt: moscow(date, time),
          durationMin: 60,
        }),
    };
  }

  const at = (date: string, time: string) =>
    vi.setSystemTime(new Date(moscow(date, time)));

  it('за сутки и за 2 часа, по одному разу', async () => {
    const { plan } = await setup();
    await plan('2026-12-16', '15:01');

    expect(await run()).toEqual([]);

    at('2026-12-15', '15:01');
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 15:01',
    ]);
    expect(await run()).toEqual([]);

    at('2026-12-16', '13:00');
    expect(await run()).toEqual([]);

    at('2026-12-16', '13:01');
    expect(await run()).toHaveLength(1);
    expect(await run()).toEqual([]);
  });

  it('каждый чат получает только своё', async () => {
    const { session, student, teacher, organization, plan } = await setup(
      undefined,
      [
        { chatId: CHILD, notifyAttendance: false, notifyReminders: true },
        { chatId: PARENT, notifyAttendance: true, notifyReminders: false },
        { chatId: ADULT, notifyAttendance: true, notifyReminders: true },
      ],
    );
    await prisma.organization.update({
      where: { id: organization.id },
      data: { notifyLessonCompleted: true },
    });
    await plan('2026-12-16', '12:00');

    expect((await run()).map((line) => line.slice(0, 4)).sort()).toEqual([
      '1001',
      '1003',
    ]);

    await lessons.createLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-14', '12:00'),
      durationMin: 60,
    });
    const held = await run();

    expect(held.map((line) => line.slice(0, 4)).sort()).toEqual([
      '1002',
      '1003',
    ]);
    expect(held[0]).toContain('Занятие проведено');
  });

  it('параллельные инстансы не создают дублей', async () => {
    const { session, plan } = await setup();
    const lesson = await plan('2026-12-16', '12:00');

    await Promise.all([queue(), queue(), queue()]);
    expect(await prisma.notification.count()).toBe(1);
    await deliver();

    await lessons.cancelLesson(session, lesson.id, {});
    await Promise.all([queue(), queue(), queue()]);
    expect(
      await prisma.notification.count({ where: { type: 'LESSON_CHANGED' } }),
    ).toBe(1);
  });

  it('работает только включённый срок', async () => {
    const off = await setup([]);
    await off.plan('2026-12-16', '12:00');
    await off.plan('2026-12-15', '16:30');
    expect(await run()).toEqual([]);

    await prisma.organization.update({
      where: { id: off.organization.id },
      data: { lessonReminderMinutes: [120] },
    });
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 15 декабря, 16:30',
    ]);
  });

  it('школа сменила срок: о том же занятии повторно не пишет', async () => {
    const { organization, plan } = await setup([720]);
    const remindAt = (lessonReminderMinutes: number[]) =>
      prisma.organization.update({
        where: { id: organization.id },
        data: { lessonReminderMinutes },
      });
    await plan('2026-12-16', '02:00');
    await plan('2026-12-17', '14:00');

    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 02:00',
    ]);

    await remindAt([2880, 180]);
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 17 декабря, 14:00',
    ]);

    at('2026-12-15', '23:00');
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 02:00',
    ]);
  });

  it('слишком поздно не напоминает', async () => {
    const { plan } = await setup();
    await plan('2026-12-15', '15:10');
    await plan('2026-12-15', '17:30');

    expect(await run()).toEqual([]);
  });

  it('пишет время в поясе ученика; ученику на паузе не пишет', async () => {
    const { student, plan } = await setup();
    await prisma.student.update({
      where: { id: student.id },
      data: { timezone: 'Asia/Yekaterinburg', status: 'PAUSED' },
    });
    await plan('2026-12-16', '12:00');
    expect(await run()).toEqual([]);

    await prisma.student.update({
      where: { id: student.id },
      data: { status: 'LEAD' },
    });
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 14:00',
    ]);
  });

  it('отмена: сообщает один раз и только после напоминания', async () => {
    const { session, plan } = await setup();
    const reminded = await plan('2026-12-16', '12:00');
    const later = await plan('2026-12-18', '12:00');
    await run();

    await lessons.cancelLesson(session, reminded.id, {});
    await lessons.cancelLesson(session, later.id, {});
    expect(await run()).toEqual([
      '1001 ❌ Занятие отменено Когда: 16 декабря, 12:00',
    ]);
    expect(await run()).toEqual([]);

    // Снова поставили на то же время — напоминаем заново
    await plan('2026-12-16', '12:00');
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 12:00',
    ]);
  });

  it('перенос: новое время вместо второго напоминания, затем повторный перенос', async () => {
    const { session, plan } = await setup();
    const lesson = await plan('2026-12-16', '12:00');
    await run();

    const moved = await lessons.rescheduleLesson(session, lesson.id, {
      startsAt: moscow('2026-12-16', '14:00'),
    });
    expect(await run()).toEqual([
      '1001 🔁 Занятие перенесено Было: 16 декабря, 12:00; Стало: 16 декабря, 14:00',
    ]);
    expect(await run()).toEqual([]);

    // Дважды подряд между проверками: пишем только итоговое время
    const next = await lessons.rescheduleLesson(session, moved.id, {
      startsAt: moscow('2026-12-17', '10:00'),
    });
    await lessons.rescheduleLesson(session, next.id, {
      startsAt: moscow('2026-12-20', '10:00'),
    });
    expect(await run()).toEqual([
      '1001 🔁 Занятие перенесено Было: 16 декабря, 14:00; Стало: 20 декабря, 10:00',
    ]);

    // До нового времени далеко, поэтому за сутки напомним отдельно
    at('2026-12-19', '10:00');
    expect(await run()).toEqual([
      '1001 🔔 Напоминание о занятии Когда: 20 декабря, 10:00',
    ]);
  });

  it('расписание: то же время — тишина, другое время и пауза — сообщение', async () => {
    const { session, student, teacher } = await setup();
    const { items } = await scheduleRules.createRules(session, {
      studentId: student.id,
      teacherId: teacher.id,
      weekdays: [3],
      startTime: '12:00',
      durationMin: 60,
      validFrom: '2026-12-16',
    });
    expect(await run()).toHaveLength(1);

    // Занятия пересоздаются с новыми id, но время прежнее
    const changed = await scheduleRules.updateRule(session, items[0].id, {
      from: '2026-12-16',
      durationMin: 45,
    });
    expect(await run()).toEqual([]);

    await scheduleRules.updateRule(session, changed.items[0].id, {
      from: '2026-12-16',
      startTime: '14:00',
    });
    expect((await run()).sort()).toEqual([
      '1001 ❌ Занятие отменено Когда: 16 декабря, 12:00',
      '1001 🔔 Напоминание о занятии Когда: 16 декабря, 14:00',
    ]);

    await students.updateStudent(session, student.id, { status: 'PAUSED' });
    expect(await run()).toEqual([
      '1001 ❌ Занятие отменено Когда: 16 декабря, 14:00',
    ]);
  });

  it('задержавшееся напоминание не уходит, если занятие началось или отменено', async () => {
    const { session, plan } = await setup();
    const canceled = await plan('2026-12-16', '12:00');
    await plan('2026-12-15', '16:30');
    await queue();

    await lessons.cancelLesson(session, canceled.id, {});
    at('2026-12-15', '16:30');

    expect(await run()).toEqual([]);
    expect(
      await prisma.notification.count({ where: { status: 'CANCELED' } }),
    ).toBe(2);
  });

  it('отключённому чату об отмене не пишет', async () => {
    const { session, plan } = await setup();
    const lesson = await plan('2026-12-16', '12:00');
    await run();

    await prisma.telegramLink.deleteMany();
    await lessons.cancelLesson(session, lesson.id, {});

    expect(await run()).toEqual([]);
  });

  describe('подключение чатов', () => {
    const service = new StudentTelegramService(prisma, telegram);
    const updates = new TelegramUpdatesService(prisma, telegram);
    const PARENT_ONLY = { notifyAttendance: true, notifyReminders: false };
    const CHILD_ONLY = { notifyAttendance: false, notifyReminders: true };
    const token = (url: string) => new URL(url).searchParams.get('start')!;
    const start = (chatId: bigint, url: string) =>
      updates.handleUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: Number(chatId), type: 'private' },
          text: `/start ${token(url)}`,
        },
      });

    it('ссылка ученика не отменяет ссылку родителя', async () => {
      const { session, student } = await createSchoolWithStudent(prisma);
      const old = await service.createInvite(session, student.id, PARENT_ONLY);
      const parent = await service.createInvite(
        session,
        student.id,
        PARENT_ONLY,
      );
      const child = await service.createInvite(session, student.id, CHILD_ONLY);

      await start(ADULT, old.url);
      await start(PARENT, parent.url);
      await start(CHILD, child.url);

      expect((await service.getLinks(session, student.id)).links).toMatchObject(
        [PARENT_ONLY, CHILD_ONLY],
      );
      expect(sendMessage.mock.calls[0][1]).toContain('Ссылка подключения');
      expect(sendMessage.mock.calls[2][1]).toContain(
        'напоминать о предстоящих занятиях',
      );
    });

    it('повторное подключение ничего не отключает', async () => {
      const { session, student } = await createSchoolWithStudent(prisma);
      const parent = await service.createInvite(
        session,
        student.id,
        PARENT_ONLY,
      );
      const child = await service.createInvite(session, student.id, CHILD_ONLY);

      await start(PARENT, parent.url);
      await start(PARENT, child.url);

      expect((await service.getLinks(session, student.id)).links).toMatchObject(
        [{ notifyAttendance: true, notifyReminders: true }],
      );
    });

    it('меняет настройки только чата своей школы', async () => {
      const { session, student } = await setup();
      const other = await createSchool(prisma);
      const [link] = (await service.getLinks(session, student.id)).links;

      await expect(
        service.updateLink(other.session, student.id, link.id, PARENT_ONLY),
      ).rejects.toThrow('Telegram link not found');
      expect(
        await service.updateLink(session, student.id, link.id, PARENT_ONLY),
      ).toMatchObject({ id: link.id, ...PARENT_ONLY });
    });
  });

  it('другой ученик с тем же временем не мешает заметить отмену', async () => {
    const { session, organization, plan } = await setup();
    const lesson = await plan('2026-12-16', '12:00');
    const teacher = await createTeacher(prisma, organization.id);
    const student = await createStudent(prisma, organization.id, teacher.id);
    await lessons.scheduleLesson(session, {
      studentId: student.id,
      teacherId: teacher.id,
      startsAt: moscow('2026-12-16', '12:00'),
      durationMin: 60,
    });
    await run();

    await lessons.cancelLesson(session, lesson.id, {});
    expect(await run()).toEqual([
      '1001 ❌ Занятие отменено Когда: 16 декабря, 12:00',
    ]);
  });
});
