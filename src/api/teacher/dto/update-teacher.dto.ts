import { z } from 'zod';

import {
  clearableText,
  teacherEmailSchema,
  teacherFullNameSchema,
  teacherPhoneSchema,
  teacherStartedOnSchema,
  teacherTelegramSchema,
} from './create-teacher.dto.js';

export const updateTeacherSchema = z
  .object({
    fullName: teacherFullNameSchema.optional(),
    // Пустая строка или null очищает поле
    email: clearableText(teacherEmailSchema),
    phone: clearableText(teacherPhoneSchema),
    telegram: clearableText(teacherTelegramSchema),
    startedOn: teacherStartedOnSchema.optional(),
  })
  .strict()
  .meta({
    id: 'UpdateTeacherRequest',
    description:
      'Teacher fields to change; an empty string or null clears a contact field. The hourly rate is changed via /teachers/{id}/rates.',
  });

export type UpdateTeacherDto = z.infer<typeof updateTeacherSchema>;
