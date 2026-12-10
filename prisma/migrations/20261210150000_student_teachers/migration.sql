-- CreateTable
CREATE TABLE "student_teachers" (
    "organizationId" TEXT NOT NULL,
    "studentId" UUID NOT NULL,
    "teacherId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_teachers_pkey" PRIMARY KEY ("studentId","teacherId")
);

-- CreateIndex
CREATE INDEX "student_teachers_teacherId_idx" ON "student_teachers"("teacherId");

-- CreateIndex
CREATE INDEX "student_teachers_organizationId_idx" ON "student_teachers"("organizationId");

-- AddForeignKey
ALTER TABLE "student_teachers" ADD CONSTRAINT "student_teachers_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_teachers" ADD CONSTRAINT "student_teachers_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_teachers" ADD CONSTRAINT "student_teachers_teacherId_fkey" FOREIGN KEY ("teacherId") REFERENCES "teachers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: основной преподаватель становится первой привязкой ученика
INSERT INTO "student_teachers" ("organizationId", "studentId", "teacherId", "createdAt")
SELECT "organizationId", "id", "teacherId", "createdAt"
FROM "students"
WHERE "teacherId" IS NOT NULL;

-- DropForeignKey
ALTER TABLE "students" DROP CONSTRAINT "students_teacherId_fkey";

-- DropIndex
DROP INDEX "students_teacherId_idx";

-- AlterTable
ALTER TABLE "students" DROP COLUMN "teacherId";
