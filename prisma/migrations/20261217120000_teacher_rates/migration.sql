-- AlterEnum
ALTER TYPE "FinanceLogEntity" ADD VALUE 'RATE';

-- CreateTable
CREATE TABLE "teacher_rates" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "teacherId" UUID NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "hourlyRate" DECIMAL(12,2) NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "teacher_rates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "teacher_rates_organizationId_idx" ON "teacher_rates"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "teacher_rates_teacherId_effectiveFrom_key" ON "teacher_rates"("teacherId", "effectiveFrom");

-- AddForeignKey
ALTER TABLE "teacher_rates" ADD CONSTRAINT "teacher_rates_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_rates" ADD CONSTRAINT "teacher_rates_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "teachers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teacher_rates" ADD CONSTRAINT "teacher_rates_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Ставка не бывает отрицательной
ALTER TABLE "teacher_rates" ADD CONSTRAINT "teacher_rates_hourlyRate_check" CHECK ("hourlyRate" >= 0);

-- Текущая ставка каждого преподавателя становится первой записью. Прежние
-- ставки не хранились; проведённые занятия держат свою в lessons.teacherRate
INSERT INTO "teacher_rates" ("id", "organizationId", "teacherId", "effectiveFrom", "hourlyRate")
SELECT gen_random_uuid(), "organizationId", "id", "startedOn", "hourlyRate"
FROM "teachers";
