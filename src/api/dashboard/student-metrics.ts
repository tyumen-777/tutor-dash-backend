import type { Prisma } from '../../generated/prisma/client.js';
import { addDays, startOfSchoolDay } from './school-date.js';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

type MetricsParams = {
  organizationId: string;
  today: string;
  timezone: string;
};

const ATTENDANCE_DAYS = 30;
const RENEWAL_DAYS = 14;
const RENEWAL_PERIOD_DAYS = 30;

/**
 * Кто занимается на самом деле — по проведённым занятиям, а не по статусу
 * в карточке. Пропуски без предупреждения посещением не считаются.
 *
 * - attending: было занятие за последние 30 дней, не в архиве и не на паузе;
 * - joined: из них те, у кого за эти 30 дней было первое занятие;
 * - left: занимались в последние 60 дней, но ушли в архив или не были
 *   ни на одном занятии последние 30 дней. Пауза уходом не считается.
 *   Дата архивации не хранится, поэтому опираемся на дату занятия.
 */
export async function getAttendance(
  db: Db,
  { organizationId, today, timezone }: MetricsParams,
) {
  const from = addDays(today, 1 - ATTENDANCE_DAYS);
  const since = startOfSchoolDay(from, timezone);
  const previousSince = startOfSchoolDay(
    addDays(from, -ATTENDANCE_DAYS),
    timezone,
  );
  const [row] = await db.$queryRaw<
    { attendingCount: number; joinedCount: number; leftCount: number }[]
  >`
    WITH visits AS (
      SELECT
        s."status",
        MIN(l."startsAt") AS "first",
        MAX(l."startsAt") AS "last"
      FROM "students" s
      JOIN "lesson_participants" p ON p."studentId" = s."id"
      JOIN "lessons" l ON l."id" = p."lessonId"
      WHERE s."organizationId" = ${organizationId}
        AND l."status" = 'COMPLETED'
        AND p."attendance" <> 'MISSED'
      GROUP BY s."id"
    )
    SELECT
      COUNT(*) FILTER (
        WHERE "last" >= ${since} AND "status" NOT IN ('ARCHIVED', 'PAUSED')
      )::int AS "attendingCount",
      COUNT(*) FILTER (
        WHERE "first" >= ${since} AND "status" NOT IN ('ARCHIVED', 'PAUSED')
      )::int AS "joinedCount",
      COUNT(*) FILTER (
        WHERE "last" >= ${previousSince}
          AND "status" <> 'PAUSED'
          AND ("status" = 'ARCHIVED' OR "last" < ${since})
      )::int AS "leftCount"
    FROM visits`;

  return row;
}

/**
 * Продления: у скольких учеников закончился пакет и сколько из них купили
 * следующий не позже чем через 14 дней (или заранее).
 *
 * Берём только пакеты, у которых эти 14 дней уже прошли, иначе те, кто ещё
 * думает, выглядели бы отказом. Пакет заканчивается в день последнего
 * списанного занятия; если он целиком ушёл на долги — в день покупки.
 * Ученик считается один раз, по последнему закончившемуся пакету. Ученики
 * на паузе не учитываются.
 */
export async function getRenewals(
  db: Db,
  { organizationId, today, timezone }: MetricsParams,
) {
  const to = addDays(today, -RENEWAL_DAYS - 1);
  const from = addDays(to, 1 - RENEWAL_PERIOD_DAYS);
  const [row] = await db.$queryRaw<
    { endedCount: number; renewedCount: number }[]
  >`
    WITH ended AS (
      SELECT
        p."id",
        p."studentId",
        p."purchasedOn",
        p."createdAt",
        GREATEST(
          MAX((l."startsAt" AT TIME ZONE ${timezone})::date),
          p."purchasedOn"
        ) AS "endedOn"
      FROM "student_subscriptions" p
      JOIN "students" s ON s."id" = p."studentId"
      JOIN "subscription_usages" u
        ON u."subscriptionId" = p."id" AND u."type" = 'LESSON'
      JOIN "lessons" l ON l."id" = u."lessonId"
      WHERE p."organizationId" = ${organizationId}
        AND p."status" <> 'CANCELED'
        AND p."lessonsLeft" = 0
        AND s."status" <> 'PAUSED'
      GROUP BY p."id"
    ),
    latest AS (
      SELECT DISTINCT ON ("studentId") *
      FROM ended
      WHERE "endedOn" BETWEEN ${from}::date AND ${to}::date
      ORDER BY "studentId", "endedOn" DESC, "purchasedOn" DESC, "createdAt" DESC
    )
    SELECT
      COUNT(*)::int AS "endedCount",
      COUNT(*) FILTER (
        WHERE EXISTS (
          SELECT 1
          FROM "student_subscriptions" n
          WHERE n."studentId" = e."studentId"
            AND n."id" <> e."id"
            AND n."status" <> 'CANCELED'
            AND (n."purchasedOn", n."createdAt")
              > (e."purchasedOn", e."createdAt")
            AND n."purchasedOn" <= e."endedOn" + ${RENEWAL_DAYS}::int
        )
      )::int AS "renewedCount"
    FROM latest e`;

  return { from, to, ...row };
}
