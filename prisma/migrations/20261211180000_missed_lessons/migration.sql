-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "missedLessonPayNumerator" INTEGER NOT NULL DEFAULT 2,
ADD COLUMN     "missedLessonPayDenominator" INTEGER NOT NULL DEFAULT 3;

-- AlterTable
ALTER TABLE "lessons" ADD COLUMN     "missedPayNumerator" INTEGER,
ADD COLUMN     "missedPayDenominator" INTEGER;

-- Доля ставки — правильная дробь от 0 до 1
ALTER TABLE "organization" ADD CONSTRAINT "organization_missedLessonPay_check" CHECK (
  "missedLessonPayDenominator" BETWEEN 1 AND 100
  AND "missedLessonPayNumerator" BETWEEN 0 AND "missedLessonPayDenominator"
);

ALTER TABLE "lessons" ADD CONSTRAINT "lessons_missedPay_check" CHECK (
  ("missedPayNumerator" IS NULL AND "missedPayDenominator" IS NULL)
  OR (
    "missedPayDenominator" BETWEEN 1 AND 100
    AND "missedPayNumerator" BETWEEN 0 AND "missedPayDenominator"
  )
);
