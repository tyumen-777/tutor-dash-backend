import { formatDay, formatMoney, METHOD_LABELS } from './payment-log.js';

// Тексты журнала собираются в момент операции и дальше не меняются

export type RefundSnapshot = {
  studentName: string;
  amount: string;
  currency: string;
  lessonsCount: number;
  method: string;
  refundedOn: string;
  // Дата оплаты, по которой вернули деньги
  paidOn: string;
};

export function describeRefundCreated(refund: RefundSnapshot): string {
  const parts = [
    formatMoney(refund.amount, refund.currency),
    `${refund.lessonsCount} зан.`,
    METHOD_LABELS[refund.method] ?? refund.method,
    `дата ${formatDay(refund.refundedOn)}`,
    `оплата от ${formatDay(refund.paidOn)}`,
  ];

  return `Возврат ${refund.studentName}: ${parts.join(' · ')}`;
}

export function describeRefundCanceled(refund: RefundSnapshot): string {
  return `Отменён возврат ${refund.studentName} от ${formatDay(refund.refundedOn)}: ${formatMoney(refund.amount, refund.currency)} · ${refund.lessonsCount} зан. снова на балансе`;
}
