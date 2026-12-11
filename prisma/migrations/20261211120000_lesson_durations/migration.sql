-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "defaultLessonDuration" INTEGER NOT NULL DEFAULT 60,
ADD COLUMN     "lessonDurations" INTEGER[] DEFAULT ARRAY[45, 60]::INTEGER[];

-- Список не пустой, длительность по умолчанию входит в список
ALTER TABLE "organization" ADD CONSTRAINT "organization_lessonDurations_check" CHECK (
  "lessonDurations" IS NOT NULL
  AND cardinality("lessonDurations") > 0
  AND "defaultLessonDuration" = ANY("lessonDurations")
);
