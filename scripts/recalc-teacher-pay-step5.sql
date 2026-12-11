-- Пересчёт оплаты преподавателям за прошлые занятия: округление вверх до 5 ₽ вместо 10 ₽.
-- Запускать ПОСЛЕ деплоя кода с PAY_ROUNDING_STEP = 5 и после бэкапа базы.
--
-- Не трогает:
--   * занятия, уже вошедшие в выплату (payoutExpenseId) — сумма выплаты зафиксирована в расходах;
--   * удалённые занятия (deletedAt);
--   * занятия в закрытых месяцах (period_locks; месяц определяется по UTC).
-- Скрипт идемпотентен: повторный запуск ничего не меняет.
-- Изменения не пишутся в FinanceLog.
--
-- Запуск: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/recalc-teacher-pay-step5.sql
-- Сначала выполняется предпросмотр, затем UPDATE в транзакции.
-- Чтобы только посмотреть, замените COMMIT в конце на ROLLBACK.

BEGIN;

CREATE TEMP TABLE recalc_teacher_pay ON COMMIT DROP AS
SELECT l.id,
       l."startsAt",
       l."teacherRate",
       EXTRACT(EPOCH FROM l."endsAt" - l."startsAt") / 60 AS duration_min,
       l."teacherPay" AS old_pay,
       CASE
         WHEN l."missedPayNumerator" IS NULL
              AND EXTRACT(EPOCH FROM l."endsAt" - l."startsAt") / 60 = 60
           THEN l."teacherRate"
         ELSE CEIL(
                l."teacherRate"
                * (EXTRACT(EPOCH FROM l."endsAt" - l."startsAt") / 60)
                * COALESCE(l."missedPayNumerator", 1)
                / (60 * COALESCE(l."missedPayDenominator", 1) * 5)
              ) * 5
       END AS new_pay
FROM lessons l
WHERE l."teacherPay" IS NOT NULL
  AND l."teacherRate" IS NOT NULL
  AND l."payoutExpenseId" IS NULL
  AND l."deletedAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM period_locks p
    WHERE p."organizationId" = l."organizationId"
      AND p.month = date_trunc('month', l."startsAt")::date
  );

-- Предпросмотр: что изменится
SELECT id, "startsAt"::date AS day, "teacherRate", duration_min, old_pay, new_pay,
       new_pay - old_pay AS diff
FROM recalc_teacher_pay
WHERE new_pay <> old_pay
ORDER BY "startsAt";

SELECT count(*) AS lessons_changed, COALESCE(sum(new_pay - old_pay), 0) AS total_diff
FROM recalc_teacher_pay
WHERE new_pay <> old_pay;

UPDATE lessons l
SET "teacherPay" = r.new_pay,
    "updatedAt"  = now()
FROM recalc_teacher_pay r
WHERE l.id = r.id
  AND r.new_pay <> r.old_pay;

COMMIT;
