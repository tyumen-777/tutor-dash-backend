import { z } from 'zod';

import {
  lessonAttendanceSchema,
  lessonDurationSchema,
  lessonHomeworkSchema,
  lessonTeacherIdSchema,
  lessonTopicSchema,
} from './create-lesson.dto.js';

const plannedStartsAtSchema = z.iso.datetime({ offset: true }).meta({
  description:
    'Planned lesson start in ISO 8601 format. Must be in the future.',
  example: '2026-12-24T15:00:00.000Z',
});

export const scheduleLessonSchema = z
  .object({
    studentId: z.uuid().meta({
      description: 'ID of the student.',
      example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
    }),
    teacherId: lessonTeacherIdSchema,
    startsAt: plannedStartsAtSchema,
    durationMin: lessonDurationSchema,
    topic: lessonTopicSchema.optional(),
  })
  .strict()
  .meta({
    id: 'ScheduleLessonRequest',
    description:
      'Payload for planning a lesson. Nothing is deducted or credited until the lesson is marked as held.',
  });

export type ScheduleLessonDto = z.infer<typeof scheduleLessonSchema>;

export const completeLessonSchema = z
  .object({
    attendance: lessonAttendanceSchema,
    topic: lessonTopicSchema.optional(),
    homework: lessonHomeworkSchema.optional(),
  })
  .strict()
  .meta({
    id: 'CompleteLessonRequest',
    description:
      'Marks a planned lesson as held or missed. Deducts one lesson from the student and credits the teacher.',
  });

export type CompleteLessonDto = z.infer<typeof completeLessonSchema>;

export const rescheduleLessonSchema = z
  .object({
    startsAt: plannedStartsAtSchema,
    // Без них остаются прежние преподаватель и длительность
    teacherId: lessonTeacherIdSchema.optional(),
    durationMin: lessonDurationSchema.optional(),
  })
  .strict()
  .meta({
    id: 'RescheduleLessonRequest',
    description: 'New time of a planned lesson.',
  });

export type RescheduleLessonDto = z.infer<typeof rescheduleLessonSchema>;
