-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'LESSON_REMINDER';
ALTER TYPE "NotificationType" ADD VALUE 'LESSON_CHANGED';

-- AlterTable
-- Напоминания выключены, пока школа сама их не включит
ALTER TABLE "organization" ADD COLUMN     "remindDayBefore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "remindTwoHoursBefore" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
-- Уже подключённые чаты получают то же, что и раньше
ALTER TABLE "telegram_links" ADD COLUMN     "notifyAttendance" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyReminders" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "telegram_link_tokens" ADD COLUMN     "notifyAttendance" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyReminders" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "lessonId" UUID,
ADD COLUMN     "lessonStartsAt" TIMESTAMPTZ,
ADD COLUMN     "reminderMinutes" INTEGER,
ADD COLUMN     "revokedAt" TIMESTAMPTZ;

-- Одно напоминание на чат, время занятия и срок (за сутки / за 2 часа), даже
-- если работают несколько инстансов API. Частичный индекс Prisma не описывает
CREATE UNIQUE INDEX "notifications_lesson_reminder_key"
    ON "notifications"("studentId", "chatId", "lessonStartsAt", "reminderMinutes")
    WHERE "revokedAt" IS NULL AND "reminderMinutes" IS NOT NULL;

-- Сверка раз в минуту: о каких будущих занятиях уже написали
CREATE INDEX "notifications_lessonStartsAt_idx" ON "notifications"("lessonStartsAt");
