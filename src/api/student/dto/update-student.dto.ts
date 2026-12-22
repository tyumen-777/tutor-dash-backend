import { z } from 'zod';

import {
  clearableText,
  studentBirthDateSchema,
  studentEmailSchema,
  studentFirstNameSchema,
  studentLastNameSchema,
  studentLessonDurationSchema,
  studentLevelIdSchema,
  studentNoteSchema,
  studentPhoneSchema,
  studentTeacherIdsSchema,
  studentTelegramSchema,
  studentTimezoneSchema,
  studentUpdatableStatusSchema,
} from './create-student.dto.js';

export const updateStudentSchema = z
  .object({
    firstName: studentFirstNameSchema.optional(),
    // Пустая строка или null очищает поле
    lastName: clearableText(studentLastNameSchema),
    email: clearableText(studentEmailSchema),
    phone: clearableText(studentPhoneSchema),
    telegram: clearableText(studentTelegramSchema),
    // Если передан, заменяет набор преподавателей целиком; [] — снять всех
    teacherIds: studentTeacherIdsSchema.optional(),
    levelId: clearableText(studentLevelIdSchema),
    birthDate: clearableText(studentBirthDateSchema),
    timezone: clearableText(studentTimezoneSchema),
    // null — длительность школы по умолчанию
    lessonDuration: clearableText(studentLessonDurationSchema),
    status: studentUpdatableStatusSchema.optional().meta({
      description:
        'LEAD, ACTIVE or PAUSED. An archived student is returned via POST /students/:id/restore.',
      example: 'ACTIVE',
    }),
    note: clearableText(studentNoteSchema),
  })
  .strict()
  .meta({
    id: 'UpdateStudentRequest',
    description:
      'Student fields to change; an empty string or null clears an optional field.',
  });

export type UpdateStudentDto = z.infer<typeof updateStudentSchema>;
