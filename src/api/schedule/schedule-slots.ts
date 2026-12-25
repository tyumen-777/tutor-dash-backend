import { addDays, schoolToday } from '../dashboard/school-date.js';

/** На сколько дней вперёд занятия по расписанию уже стоят в календаре. */
export const SCHEDULE_HORIZON_DAYS = 28;

export type SlotRule = {
  weekday: number; // 1 = понедельник … 7 = воскресенье (ISO)
  startTime: string; // HH:mm по часам timezone
  timezone: string;
  validFrom: string; // YYYY-MM-DD
  validTo: string | null;
};

export type Slot = { date: string; startsAt: Date };

export function isoWeekday(date: string): number {
  return new Date(`${date}T00:00:00.000Z`).getUTCDay() || 7;
}

// На сколько миллисекунд часы пояса впереди UTC в этот момент
function zoneOffset(moment: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(moment);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);

  return (
    Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour'),
      get('minute'),
    ) - moment.getTime()
  );
}

/**
 * Момент, когда на часах пояса эта дата и время. Занятие в 16:00 остаётся
 * в 16:00 и после перевода часов.
 */
export function zonedTime(date: string, time: string, timezone: string): Date {
  const local = Date.parse(`${date}T${time}:00.000Z`);
  const guess = new Date(local - zoneOffset(new Date(local), timezone));

  // Смещение уточняется: рядом с переводом часов первое могло быть чужим
  return new Date(local - zoneOffset(guess, timezone));
}

/** Будущие занятия по правилу в пределах горизонта, по возрастанию даты. */
export function scheduleSlots(
  rule: SlotRule,
  now = new Date(),
  horizonDays = SCHEDULE_HORIZON_DAYS,
): Slot[] {
  const today = schoolToday(rule.timezone, now);
  const horizon = addDays(today, horizonDays);
  const last = rule.validTo && rule.validTo < horizon ? rule.validTo : horizon;
  let date = rule.validFrom > today ? rule.validFrom : today;
  date = addDays(date, (rule.weekday - isoWeekday(date) + 7) % 7);
  const slots: Slot[] = [];

  for (; date <= last; date = addDays(date, 7)) {
    const startsAt = zonedTime(date, rule.startTime, rule.timezone);

    if (startsAt > now) {
      slots.push({ date, startsAt });
    }
  }

  return slots;
}
