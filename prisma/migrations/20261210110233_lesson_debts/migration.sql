-- CreateTable
CREATE TABLE "lesson_debts" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "studentId" UUID NOT NULL,
    "lessonId" UUID NOT NULL,
    "settledAt" TIMESTAMPTZ,
    "subscriptionId" UUID,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lesson_debts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "lesson_debts_studentId_settledAt_createdAt_idx" ON "lesson_debts"("studentId", "settledAt", "createdAt");

-- CreateIndex
CREATE INDEX "lesson_debts_organizationId_settledAt_idx" ON "lesson_debts"("organizationId", "settledAt");

-- CreateIndex
CREATE INDEX "lesson_debts_subscriptionId_idx" ON "lesson_debts"("subscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "lesson_debts_lessonId_studentId_key" ON "lesson_debts"("lessonId", "studentId");

-- AddForeignKey
ALTER TABLE "lesson_debts" ADD CONSTRAINT "lesson_debts_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lesson_debts" ADD CONSTRAINT "lesson_debts_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lesson_debts" ADD CONSTRAINT "lesson_debts_lessonId_fkey" FOREIGN KEY ("lessonId") REFERENCES "lessons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lesson_debts" ADD CONSTRAINT "lesson_debts_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "student_subscriptions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
