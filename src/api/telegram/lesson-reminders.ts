import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import {
  LessonStatus,
  NotificationStatus,
  NotificationType,
  StudentStatus,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { schoolToday } from '../dashboard/school-date.js';
import {
  dueLessonReminder,
  SUPPORTED_LESSON_REMINDERS,
} from '../shared/lesson-reminder.js';
import { lockOrganization } from '../shared/period-lock.js';
import {
  buildLessonChangedText,
  buildLessonReminderText,
} from './lesson-reminder-text.js';
import { TelegramApi } from './telegram-api.js';
import { buildVacationNotices } from './vacation-notice.js';

const TICK_MS = 60_000;
const MINUTE_MS = 60_000;

const MAX_REMINDER = Math.max(...SUPPORTED_LESSON_REMINDERS);

// Занятие состоится (или уже отмечено): напоминание о нём было верным
const ACTUAL_STATUSES: LessonStatus[] = [
  LessonStatus.SCHEDULED,
  LessonStatus.COMPLETED,
];

/**
 * Есть ли у ученика занятие на это время. По времени, а не по id: при
 * изменении расписания занятия удаляются и создаются заново.
 */
export async function hasLessonAt(
  db: Prisma.TransactionClient,
  studentId: string,
  startsAt: Date,
): Promise<boolean> {
  const lesson = await db.lesson.findFirst({
    where: {
      startsAt,
      status: { in: ACTUAL_STATUSES },
      participants: { some: { studentId } },
    },
    select: { id: true },
  });

  return lesson !== null;
}

/**
 * Ставит в очередь Notification напоминания о запланированных занятиях, а
 * если занятие после напоминания отменили или перенесли — сообщение об этом.
 *
 * Каждый запуск сверяется с календарём, поэтому отмене, переносу, паузе и
 * изменению расписания не нужно знать о напоминаниях. Несколько инстансов API
 * не напишут дважды: напоминания защищает уникальный индекс, сообщения об
 * изменении — отметка revokedAt.
 */
@Injectable()
export class LessonReminders
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(LessonReminders.name);
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramApi,
  ) {}

  onApplicationBootstrap(): void {
    // Без бота очередь не отправляется: старые напоминания копить незачем
    if (!this.telegram.isEnabled) {
      return;
    }

    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.current;
  }

  tick(): Promise<void> {
    this.current ??= this.run().finally(() => {
      this.current = undefined;
    });

    return this.current;
  }

  private async run(): Promise<void> {
    try {
      // Сначала перенос, потом напоминания: сообщение о новом времени
      // заменяет напоминание о нём
      await this.reportChanges();

      await this.remind();
    } catch (error) {
      this.logger.error('Failed to queue lesson reminders', error);
    }
  }

  private async remind(): Promise<void> {
    const now = new Date();
    const startsAt = {
      gt: now,
      lte: new Date(now.getTime() + MAX_REMINDER * MINUTE_MS),
    };
    const student = {
      status: { in: [StudentStatus.ACTIVE, StudentStatus.LEAD] },
      telegramLinks: { some: { notifyReminders: true } },
    };
    const lessons = await this.prisma.lesson.findMany({
      where: {
        status: LessonStatus.SCHEDULED,
        startsAt,
        organization: { lessonReminderMinutes: { isEmpty: false } },
        participants: { some: { student } },
      },
      orderBy: { startsAt: 'asc' },
      select: {
        id: true,
        organizationId: true,
        startsAt: true,
        teacher: { select: { fullName: true } },
        organization: {
          select: { name: true, timezone: true, lessonReminderMinutes: true },
        },
        participants: {
          where: { student },
          select: {
            student: {
              select: {
                id: true,
                firstName: true,
                timezone: true,
                telegramLinks: {
                  where: { notifyReminders: true },
                  select: { chatId: true },
                },
              },
            },
          },
        },
      },
    });

    if (lessons.length === 0) {
      return;
    }

    const queued = await this.prisma.notification.findMany({
      where: {
        lessonStartsAt: startsAt,
        reminderMinutes: { not: null },
        revokedAt: null,
      },
      select: {
        studentId: true,
        chatId: true,
        lessonStartsAt: true,
        reminderMinutes: true,
      },
    });
    const key = (studentId: string | null, chatId: bigint, at: Date | null) =>
      `${studentId}:${chatId}:${at?.getTime()}`;
    // Самое позднее, что чат уже знает о занятии: если школа сменила срок,
    // более раннее напоминание вдогонку не нужно
    const known = new Map<string, number>();

    for (const row of queued) {
      const id = key(row.studentId, row.chatId, row.lessonStartsAt);

      known.set(
        id,
        Math.min(known.get(id) ?? Infinity, row.reminderMinutes ?? Infinity),
      );
    }

    const rows = lessons.flatMap((lesson) => {
      const reminderMinutes = dueLessonReminder(
        lesson.organization.lessonReminderMinutes,
        (lesson.startsAt.getTime() - now.getTime()) / MINUTE_MS,
      );

      if (reminderMinutes === null) {
        return [];
      }

      return lesson.participants.flatMap(
        ({ student: { telegramLinks, ...person } }) =>
          telegramLinks
            .filter(({ chatId }) => {
              const last = known.get(key(person.id, chatId, lesson.startsAt));

              return last === undefined || last > reminderMinutes;
            })
            .map(({ chatId }) => ({
              organizationId: lesson.organizationId,
              studentId: person.id,
              chatId,
              type: NotificationType.LESSON_REMINDER,
              text: buildLessonReminderText({
                schoolName: lesson.organization.name,
                firstName: person.firstName,
                startsAt: lesson.startsAt,
                timezone: person.timezone ?? lesson.organization.timezone,
                teacherName: lesson.teacher.fullName,
              }),
              sendAt: now,
              lessonId: lesson.id,
              lessonStartsAt: lesson.startsAt,
              reminderMinutes,
            })),
      );
    });

    if (rows.length > 0) {
      await this.prisma.notification.createMany({
        data: rows,
        skipDuplicates: true,
      });
    }
  }

  /**
   * Находит отправленные сообщения о занятиях, которых больше нет в
   * календаре. Ещё не отправленные напоминания проверяет NotificationSender.
   */
  private async reportChanges(): Promise<void> {
    const outdated = await this.prisma.$queryRaw<
      { studentId: string; chatId: bigint; lessonStartsAt: Date }[]
    >`
      SELECT DISTINCT n."studentId", n."chatId", n."lessonStartsAt"
      FROM "notifications" n
      WHERE n."lessonStartsAt" > ${new Date()}
        AND n."revokedAt" IS NULL
        AND n."status" = 'SENT'
        AND n."studentId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "lesson_participants" p
          JOIN "lessons" l ON l."id" = p."lessonId"
          WHERE p."studentId" = n."studentId"
            AND l."startsAt" = n."lessonStartsAt"
            AND l."status" IN ('SCHEDULED', 'COMPLETED')
        )
      ORDER BY n."lessonStartsAt"`;

    for (const message of outdated) {
      try {
        await this.prisma.$transaction((tx) => this.reportChange(tx, message));
      } catch (error) {
        // Сбой у одного ученика не должен задержать сообщения остальным
        this.logger.error(
          `Failed to report a changed lesson of student ${message.studentId}`,
          error,
        );
      }
    }
  }

  private async reportChange(
    tx: Prisma.TransactionClient,
    message: { studentId: string; chatId: bigint; lessonStartsAt: Date },
  ): Promise<void> {
    const { studentId, chatId, lessonStartsAt } = message;
    const now = new Date();
    // Условие revokedAt = null: параллельный запуск получит пустой список
    const revoked = await tx.notification.updateManyAndReturn({
      where: {
        studentId,
        chatId,
        lessonStartsAt,
        revokedAt: null,
        status: NotificationStatus.SENT,
      },
      data: { revokedAt: now },
      select: { lessonId: true },
    });

    if (revoked.length === 0) {
      return;
    }

    const link = await tx.telegramLink.findUnique({
      where: { studentId_chatId: { studentId, chatId } },
      select: {
        notifyReminders: true,
        organizationId: true,
        organization: { select: { name: true, timezone: true } },
        student: { select: { firstName: true, timezone: true } },
      },
    });

    if (!link?.notifyReminders) {
      return;
    }

    const lessonIds = revoked.flatMap(({ lessonId }) => lessonId ?? []);
    const moved = await this.findMovedLesson(tx, lessonIds, now);

    if (
      !moved &&
      (await this.reportVacation(tx, link.organizationId, message, lessonIds))
    ) {
      return;
    }

    // Сообщение о новом времени заменяет напоминания, срок которых уже наступил
    const reminderMinutes = moved
      ? Math.ceil((moved.startsAt.getTime() - now.getTime()) / MINUTE_MS)
      : null;
    const data = {
      organizationId: link.organizationId,
      studentId,
      chatId,
      type: NotificationType.LESSON_CHANGED,
      text: buildLessonChangedText({
        schoolName: link.organization.name,
        firstName: link.student.firstName,
        startsAt: lessonStartsAt,
        timezone: link.student.timezone ?? link.organization.timezone,
        movedTo: moved && {
          startsAt: moved.startsAt,
          teacherName: moved.teacher.fullName,
        },
      }),
      sendAt: now,
      // Новое время — тоже обещание: если перенесут ещё раз, напишем снова
      lessonId: moved?.id ?? null,
      lessonStartsAt: moved?.startsAt ?? null,
    };
    const { count } = await tx.notification.createMany({
      data: [{ ...data, reminderMinutes }],
      skipDuplicates: true,
    });

    // О новом времени уже напоминали — о переносе всё равно сообщаем
    if (count === 0) {
      await tx.notification.create({ data });
    }
  }

  /**
   * Занятие убрали каникулы: вместо «отменено» — сообщение о каникулах с
   * датой первого занятия. Если школа уже отправила его кнопкой, второго
   * не будет. false — день не каникулярный.
   */
  private async reportVacation(
    tx: Prisma.TransactionClient,
    organizationId: string,
    message: { studentId: string; chatId: bigint; lessonStartsAt: Date },
    lessonIds: string[],
  ): Promise<boolean> {
    // Каникулы удаляют занятия расписания. Если занятие осталось в базе,
    // его отменили отдельно, и об этом нужно сказать прямо
    if ((await tx.lesson.count({ where: { id: { in: lessonIds } } })) > 0) {
      return false;
    }

    // Кнопка отправки держит ту же блокировку
    const timezone = await lockOrganization(tx, organizationId, 'share');
    const [notice] = await buildVacationNotices(tx, {
      organizationId,
      studentId: message.studentId,
      day: schoolToday(timezone, message.lessonStartsAt),
    });

    if (!notice) {
      return false;
    }

    if (notice.newChatIds.includes(message.chatId)) {
      await tx.notification.create({
        data: {
          organizationId,
          studentId: message.studentId,
          chatId: message.chatId,
          type: NotificationType.VACATION,
          text: notice.text,
        },
      });
    }

    return true;
  }

  /** Куда перенесли занятие; за это время его могли перенести и дальше. */
  private async findMovedLesson(
    tx: Prisma.TransactionClient,
    lessonIds: string[],
    now: Date,
  ) {
    const visited = new Set<string>();
    let from = lessonIds;

    while (from.length > 0) {
      from.forEach((id) => visited.add(id));

      const next = await tx.lesson.findMany({
        where: { rescheduledFromId: { in: from } },
        select: {
          id: true,
          startsAt: true,
          status: true,
          teacher: { select: { fullName: true } },
        },
      });
      const planned = next.find(
        ({ status, startsAt }) =>
          status === LessonStatus.SCHEDULED && startsAt > now,
      );

      if (planned) {
        return planned;
      }

      from = next.map(({ id }) => id).filter((id) => !visited.has(id));
    }

    return null;
  }
}
