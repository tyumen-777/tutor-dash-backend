import { formatDay, formatMoney } from './payment-log.js';

// Тексты журнала собираются в момент операции и дальше не меняются

export type RateSnapshot = {
  teacherName: string;
  currency: string;
  hourlyRate: string;
  // Ставка, которая действовала бы на эту дату без изменения
  previousRate: string | null;
  effectiveFrom: string;
  // Проведённые невыплаченные занятия, на которые влияет ставка
  lessons?: {
    count: number;
    payBefore: string;
    payAfter: string;
    recalculated: boolean;
  };
};

export function describeRateSet(rate: RateSnapshot): string {
  const money = (amount: string) => formatMoney(amount, rate.currency);
  const { lessons } = rate;
  const parts = [
    `${money(rate.hourlyRate)} в час с ${formatDay(rate.effectiveFrom)}`,
    rate.previousRate === null ? null : `было ${money(rate.previousRate)}`,
    lessons
      ? lessons.recalculated
        ? `пересчитано ${lessons.count} зан.: ${money(lessons.payBefore)} → ${money(lessons.payAfter)}`
        : `${lessons.count} зан. оставлены без пересчёта`
      : null,
  ].filter(Boolean);

  return `Ставка преподавателя ${rate.teacherName}: ${parts.join(' · ')}`;
}

export function describeRateDeleted(rate: {
  teacherName: string;
  currency: string;
  hourlyRate: string;
  effectiveFrom: string;
}): string {
  return `Отменена ставка преподавателя ${rate.teacherName}: ${formatMoney(rate.hourlyRate, rate.currency)} в час с ${formatDay(rate.effectiveFrom)}`;
}
