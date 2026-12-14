import { Prisma } from '../../generated/prisma/client.js';
import {
  SubscriptionStatus,
  SubscriptionUsageType,
} from '../../generated/prisma/enums.js';

type Db = Prisma.TransactionClient;

/**
 * Блокирует строку ученика до конца транзакции. Проведение занятия
 * и оплата берут эту блокировку, поэтому оплата всегда видит долг,
 * созданный параллельным занятием, и наоборот.
 */
export async function lockStudent(tx: Db, studentId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "students" WHERE "id" = ${studentId}::uuid FOR UPDATE`;
}

/** Количество непогашенных долговых занятий по каждому ученику. */
export async function getOpenDebts(
  db: Db,
  studentIds: string[],
): Promise<Map<string, number>> {
  if (studentIds.length === 0) {
    return new Map();
  }

  const debts = await db.lessonDebt.groupBy({
    by: ['studentId'],
    where: { studentId: { in: studentIds }, settledAt: null },
    orderBy: { studentId: 'asc' },
    _count: { _all: true },
  });

  return new Map(
    debts.map((debt) => {
      const count = debt._count;

      return [
        debt.studentId,
        typeof count === 'object' ? (count._all ?? 0) : 0,
      ];
    }),
  );
}

/**
 * Баланс ученика: остаток по неотменённым пакетам минус непогашенные
 * долговые занятия. Отрицательный баланс — занятия в долг.
 */
export async function getStudentBalances(
  db: Db,
  studentIds: string[],
): Promise<Map<string, number>> {
  if (studentIds.length === 0) {
    return new Map();
  }

  // Последовательно: db может быть транзакцией, а у неё одно соединение
  const packages = await db.studentSubscription.groupBy({
    by: ['studentId'],
    where: {
      studentId: { in: studentIds },
      status: { not: SubscriptionStatus.CANCELED },
    },
    orderBy: { studentId: 'asc' },
    _sum: { lessonsLeft: true },
  });
  const debts = await getOpenDebts(db, studentIds);
  const balances = new Map<string, number>();

  for (const item of packages) {
    balances.set(item.studentId, item._sum?.lessonsLeft ?? 0);
  }

  for (const [studentId, debt] of debts) {
    balances.set(studentId, (balances.get(studentId) ?? 0) - debt);
  }

  return balances;
}

/**
 * Гасит долги ученика из пакета: от старых занятий к новым, пока в пакете
 * есть занятия. Списание пишется сегодняшним числом. Вызывающий код
 * должен держать lockStudent. Возвращает количество погашенных занятий.
 */
export async function settleLessonDebts(
  tx: Db,
  params: {
    organizationId: string;
    studentId: string;
    subscriptionId: string;
    userId: string;
  },
): Promise<number> {
  const { organizationId, studentId, subscriptionId, userId } = params;
  const subscription = await tx.studentSubscription.findUniqueOrThrow({
    where: { id: subscriptionId },
    select: { lessonsLeft: true, status: true },
  });

  if (
    subscription.status === SubscriptionStatus.CANCELED ||
    subscription.lessonsLeft <= 0
  ) {
    return 0;
  }

  const debts = await tx.lessonDebt.findMany({
    where: { studentId, settledAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: subscription.lessonsLeft,
    select: { id: true, lessonId: true },
  });

  if (debts.length === 0) {
    return 0;
  }

  const settledAt = new Date();

  await tx.subscriptionUsage.createMany({
    data: debts.map((debt) => ({
      organizationId,
      subscriptionId,
      studentId,
      lessonId: debt.lessonId,
      type: SubscriptionUsageType.LESSON,
      lessonsDelta: -1,
      comment: 'Погашение долга',
      createdByUserId: userId,
      createdAt: settledAt,
    })),
  });

  await tx.lessonDebt.updateMany({
    where: { id: { in: debts.map((debt) => debt.id) } },
    data: { settledAt, subscriptionId },
  });

  // Декремент, а не запись остатка: не затираем параллельную правку пакета
  await tx.studentSubscription.update({
    where: { id: subscriptionId },
    data: { lessonsLeft: { decrement: debts.length } },
  });

  await tx.studentSubscription.updateMany({
    where: { id: subscriptionId, lessonsLeft: 0 },
    data: { status: SubscriptionStatus.EXHAUSTED },
  });

  return debts.length;
}
