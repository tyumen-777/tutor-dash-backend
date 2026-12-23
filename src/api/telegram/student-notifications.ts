import type { Prisma } from '../../generated/prisma/client.js';
import {
  NotificationType,
  StudentStatus,
} from '../../generated/prisma/enums.js';
import { getStudentBalances } from '../shared/lesson-debt.js';
import { buildLessonCompletedText } from './lesson-completed.js';
import {
  buildLowBalanceText,
  crossedLowBalance,
  isLowBalance,
} from './low-balance.js';

type HeldLesson = {
  startsAt: Date;
  teacher: { fullName: string };
  // Ученик пропустил занятие; списание то же, текст другой
  missed?: boolean;
};

/**
 * Ставит в очередь уведомления ученику после проведённого (или пропущенного
 * без предупреждения) занятия, которое
 * списало одно занятие с абонемента. Вызывается в той же транзакции.
 *
 * - Включено «о проведённом занятии» — одно сообщение с остатком; при
 *   остатке не выше порога в нём же предупреждение с ❗️.
 * - Выключено — отдельное предупреждение, только когда остаток опустился
 *   до порога.
 */
export async function enqueueLessonHeldNotifications(
  tx: Prisma.TransactionClient,
  organizationId: string,
  studentId: string,
  lesson: HeldLesson,
): Promise<void> {
  // Запросы по очереди: у транзакции одно соединение, параллельные
  // запросы на нём pg@9 запрещает. Сначала ученик: без Telegram
  // уведомлять некого, и остальное можно не читать.
  const student = await tx.student.findUniqueOrThrow({
    where: { id: studentId },
    select: {
      firstName: true,
      status: true,
      timezone: true,
      telegramLinks: {
        where: { notifyAttendance: true },
        select: { chatId: true },
      },
    },
  });

  if (
    student.status !== StudentStatus.ACTIVE ||
    student.telegramLinks.length === 0
  ) {
    return;
  }

  const organization = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: {
      name: true,
      timezone: true,
      lowBalanceNotifyAt: true,
      notifyLessonCompleted: true,
    },
  });
  // Остаток — как в GET /students/:id/balance: пакеты минус долг
  const balance = await getStudentBalances(tx, [studentId]);

  const lessonsLeft = balance.get(studentId) ?? 0;
  const threshold = organization.lowBalanceNotifyAt;
  let type: NotificationType;
  let text: string;

  if (organization.notifyLessonCompleted) {
    type = NotificationType.LESSON_COMPLETED;
    text = buildLessonCompletedText({
      schoolName: organization.name,
      firstName: student.firstName,
      startsAt: lesson.startsAt,
      timezone: student.timezone ?? organization.timezone,
      teacherName: lesson.teacher.fullName,
      lessonsLeft,
      lowBalance: isLowBalance(threshold, lessonsLeft),
      missed: lesson.missed,
    });
  } else if (crossedLowBalance(threshold, lessonsLeft + 1, lessonsLeft)) {
    type = NotificationType.LOW_BALANCE;
    text = buildLowBalanceText({
      firstName: student.firstName,
      schoolName: organization.name,
      lessonsLeft,
    });
  } else {
    return;
  }

  await tx.notification.createMany({
    data: student.telegramLinks.map((link) => ({
      organizationId,
      studentId,
      chatId: link.chatId,
      type,
      text,
    })),
  });
}
