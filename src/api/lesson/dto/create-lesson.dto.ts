import { z } from 'zod';

import { lessonDurationMinSchema } from '../../shared/lesson-duration.js';

const optionalText = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) =>
      typeof value === 'string' && value.trim() === '' ? undefined : value,
    schema.optional(),
  );

export const lessonDurationSchema = lessonDurationMinSchema;

export const lessonTeacherIdSchema = z.uuid().meta({
  description: 'ID of the teacher who gave the lesson.',
  example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6c',
});

export const lessonStartsAtSchema = z.iso.datetime({ offset: true }).meta({
  description: 'Lesson start in ISO 8601 format. Cannot be in the future.',
  example: '2026-10-24T15:00:00.000Z',
});

export const lessonTopicSchema = z.string().trim().max(500).meta({
  description: 'Lesson topic.',
  example: 'Present Perfect',
});

export const lessonHomeworkSchema = z.string().trim().max(2000).meta({
  description: 'Homework.',
  example: 'Workbook p. 12, ex. 3',
});

export const lessonAttendanceSchema = z.enum(['ATTENDED', 'MISSED']).meta({
  id: 'LessonAttendance',
  description:
    'ATTENDED — the student attended; MISSED — the student missed the lesson without warning: one lesson is still deducted and the teacher gets the school share of the rate.',
  example: 'ATTENDED',
});

export const createLessonSchema = z
  .object({
    studentId: z.uuid().meta({
      description: 'ID of the student who attended the lesson.',
      example: '01929b3e-7c4a-7d2e-9f6b-1c2d3e4f5a6b',
    }),
    teacherId: lessonTeacherIdSchema,
    startsAt: lessonStartsAtSchema,
    // Без значения — длительность из карточки ученика
    durationMin: lessonDurationSchema.optional().meta({
      description:
        'Lesson duration in minutes. Defaults to the duration of the student (or the school default). Teachers cannot register a different one.',
      example: 60,
    }),
    topic: optionalText(lessonTopicSchema),
    homework: optionalText(lessonHomeworkSchema),
    // Без отметки занятие считается проведённым
    attendance: lessonAttendanceSchema.optional(),
  })
  .strict()
  .meta({
    id: 'CreateLessonRequest',
    description:
      'Payload for registering a held lesson. Deducts one lesson from the student and credits the teacher.',
  });

export type CreateLessonDto = z.infer<typeof createLessonSchema>;
