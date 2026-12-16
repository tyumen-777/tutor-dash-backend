import { Prisma } from '../../generated/prisma/client.js';
import { RefundStatus } from '../../generated/prisma/enums.js';
import {
  type PaymentSnapshot,
  studentName,
} from '../finance-log/payment-log.js';
import type { PaymentResponseDto } from './dto/payment-response.dto.js';

export const paymentInclude = {
  student: { select: { id: true, firstName: true, lastName: true } },
  subscription: {
    select: {
      id: true,
      lessonsTotal: true,
      lessonsLeft: true,
      lessonDuration: true,
      status: true,
      _count: { select: { lessonDebts: true } },
    },
  },
  // Отменённые возвраты остаются только в истории операций
  refunds: {
    where: { status: RefundStatus.COMPLETED },
    orderBy: [{ refundedAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    include: { createdBy: { select: { id: true, name: true } } },
  },
  createdBy: { select: { id: true, name: true } },
} satisfies Prisma.PaymentInclude;

export type PaymentWithRelations = Prisma.PaymentGetPayload<{
  include: typeof paymentInclude;
}>;

/** Сколько по оплате уже вернули: деньги и занятия. */
export function sumRefunds(
  refunds: { amount: Prisma.Decimal; lessonsCount: number }[],
) {
  return {
    amount: refunds.reduce(
      (sum, refund) => sum.plus(refund.amount),
      new Prisma.Decimal(0),
    ),
    lessonsCount: refunds.reduce((sum, refund) => sum + refund.lessonsCount, 0),
  };
}

export function toPaymentSnapshot(
  payment: PaymentWithRelations,
): PaymentSnapshot {
  return {
    amount: payment.amount.toFixed(2),
    currency: payment.currency,
    method: payment.method,
    paidOn: toDay(payment.paidAt),
    comment: payment.comment,
    lessonsCount: payment.subscription?.lessonsTotal ?? null,
    studentName: studentName(payment.student),
  };
}

export function toPaymentResponse(
  payment: PaymentWithRelations,
): PaymentResponseDto {
  const refunded = sumRefunds(payment.refunds);

  return {
    id: payment.id,
    student: payment.student,
    amount: payment.amount.toFixed(2),
    currency: payment.currency,
    lessonsCount: payment.subscription?.lessonsTotal ?? null,
    lessonsLeft: payment.subscription?.lessonsLeft ?? null,
    lessonDuration: payment.subscription?.lessonDuration ?? null,
    debtLessonsSettled: payment.subscription?._count.lessonDebts ?? 0,
    method: payment.method,
    // REFUNDED в базе не используется: возвраты — отдельные записи
    status: payment.status === 'CANCELED' ? 'CANCELED' : 'COMPLETED',
    paidOn: toDay(payment.paidAt),
    comment: payment.comment,
    refundedAmount: refunded.amount.toFixed(2),
    refundedLessonsCount: refunded.lessonsCount,
    refunds: payment.refunds.map((refund) => ({
      id: refund.id,
      lessonsCount: refund.lessonsCount,
      amount: refund.amount.toFixed(2),
      method: refund.method,
      refundedOn: toDay(refund.refundedAt),
      comment: refund.comment,
      createdBy: refund.createdBy,
      createdAt: refund.createdAt.toISOString(),
    })),
    createdBy: payment.createdBy,
    createdAt: payment.createdAt.toISOString(),
  };
}

/** Даты оплат и возвратов хранятся как полдень UTC. */
export function toDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Полдень UTC, чтобы дата не съезжала при смене часового пояса. */
export function toNoonUtc(date: string): Date {
  return new Date(`${date}T12:00:00.000Z`);
}
