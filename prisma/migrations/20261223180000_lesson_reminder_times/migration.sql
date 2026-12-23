-- Вместо двух фиксированных сроков школа выбирает время напоминаний сама
-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "lessonReminderMinutes" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

UPDATE "organization"
SET "lessonReminderMinutes" =
      CASE WHEN "remindDayBefore" THEN ARRAY[1440] ELSE ARRAY[]::INTEGER[] END
   || CASE WHEN "remindTwoHoursBefore" THEN ARRAY[120] ELSE ARRAY[]::INTEGER[] END;

-- AlterTable
ALTER TABLE "organization" DROP COLUMN "remindDayBefore",
DROP COLUMN "remindTwoHoursBefore";
