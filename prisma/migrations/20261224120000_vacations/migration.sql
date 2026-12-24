-- CreateTable
CREATE TABLE "vacations" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "studentId" UUID,
    "name" TEXT,
    "dateFrom" DATE NOT NULL,
    "dateTo" DATE NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "vacations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vacations_organizationId_dateTo_idx" ON "vacations"("organizationId", "dateTo");

-- CreateIndex
CREATE INDEX "vacations_studentId_idx" ON "vacations"("studentId");

-- AddForeignKey
ALTER TABLE "vacations" ADD CONSTRAINT "vacations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vacations" ADD CONSTRAINT "vacations_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vacations" ADD CONSTRAINT "vacations_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Последний день не раньше первого
ALTER TABLE "vacations" ADD CONSTRAINT "vacations_dates_check" CHECK ("dateTo" >= "dateFrom");
