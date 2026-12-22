import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import { z } from 'zod';

import {
  cancelLessonSchema,
  type CancelLessonDto,
} from './dto/cancel-lesson.dto.js';
import {
  createLessonSchema,
  type CreateLessonDto,
} from './dto/create-lesson.dto.js';
import {
  deleteLessonSchema,
  type DeleteLessonDto,
} from './dto/delete-lesson.dto.js';
import {
  lessonCalendarQuerySchema,
  type LessonCalendarQueryDto,
  lessonCalendarResponseSchema,
  type LessonCalendarResponseDto,
} from './dto/lesson-calendar.dto.js';
import {
  lessonListResponseSchema,
  type LessonListResponseDto,
  lessonResponseSchema,
  type LessonResponseDto,
} from './dto/lesson-response.dto.js';
import {
  listLessonsQuerySchema,
  type ListLessonsQueryDto,
} from './dto/list-lessons-query.dto.js';
import {
  completeLessonSchema,
  type CompleteLessonDto,
  rescheduleLessonSchema,
  type RescheduleLessonDto,
  scheduleLessonSchema,
  type ScheduleLessonDto,
} from './dto/schedule-lesson.dto.js';
import {
  updateLessonSchema,
  type UpdateLessonDto,
} from './dto/update-lesson.dto.js';
import { LessonsService } from './lessons.service.js';
import { OrgAccess } from '../auth/org-access.guard.js';

@Controller('lessons')
export class LessonsController {
  constructor(private readonly lessonsService: LessonsService) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get()
  @ApiOperation({
    summary: 'Список занятий',
    description:
      'Возвращает занятия активной организации с фильтрами по периоду, преподавателю, ученику и статусу, пагинацией и итогами: проведённые занятия, начисления преподавателям и отмены. Сортировка от новых к старым.',
  })
  @ApiOkResponse({
    description: 'Страница занятий с итогами.',
    standardSchema: lessonListResponseSchema,
  })
  listLessons(
    @Session() session: UserSession,
    @Query({ schema: listLessonsQuerySchema }) query: ListLessonsQueryDto,
  ): Promise<LessonListResponseDto> {
    return this.lessonsService.listLessons(session, query);
  }

  // Объявлен до :id, иначе calendar попал бы в параметр
  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get('calendar')
  @ApiOperation({
    summary: 'Календарь занятий',
    description:
      'Возвращает запланированные и проведённые занятия за период до 42 дней и число прошедших занятий без отметки. Преподаватель видит только свои занятия.',
  })
  @ApiOkResponse({
    description: 'Занятия периода от ранних к поздним.',
    standardSchema: lessonCalendarResponseSchema,
  })
  getCalendar(
    @Session() session: UserSession,
    @Query({ schema: lessonCalendarQuerySchema }) query: LessonCalendarQueryDto,
  ): Promise<LessonCalendarResponseDto> {
    return this.lessonsService.getCalendar(session, query);
  }

  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get(':id')
  @ApiOperation({
    summary: 'Получение занятия',
    description: 'Возвращает занятие активной организации по идентификатору.',
  })
  @ApiOkResponse({
    description: 'Данные занятия.',
    standardSchema: lessonResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  getLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.getLesson(session, id);
  }

  @OrgAccess(['owner', 'admin', 'manager', 'teacher'])
  @Post()
  @ApiOperation({
    summary: 'Внесение проведённого занятия',
    description:
      'Регистрирует проведённое занятие. Длительность берётся из карточки ученика (без неё — по умолчанию школы), преподаватель изменить её не может. Списывает одно занятие с самого раннего активного пакета ученика и начисляет преподавателю оплату по его ставке за час. За 45 минут начисляется ставка / 60 × 45 с округлением вверх до 5.',
  })
  @ApiCreatedResponse({
    description: 'Занятие внесено, занятие у ученика списано.',
    standardSchema: lessonResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Ученик или преподаватель не найден либо в архиве, занятие в будущем или (для преподавателя) старше 7 дней.',
  })
  @ApiConflictResponse({
    description:
      'У ученика нет оплаченных занятий или у преподавателя уже есть занятие в это время.',
  })
  createLesson(
    @Session() session: UserSession,
    @Body({ schema: createLessonSchema }) body: CreateLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.createLesson(session, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post('schedule')
  @ApiOperation({
    summary: 'Планирование занятия',
    description:
      'Создаёт будущее занятие со статусом «Запланировано». У ученика ничего не списывается, преподавателю ничего не начисляется, пока занятие не отмечено.',
  })
  @ApiCreatedResponse({
    description: 'Занятие запланировано.',
    standardSchema: lessonResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Ученик или преподаватель не найден либо в архиве, время уже прошло или длительность не включена в школе.',
  })
  @ApiConflictResponse({
    description: 'У преподавателя уже есть занятие в это время.',
  })
  scheduleLesson(
    @Session() session: UserSession,
    @Body({ schema: scheduleLessonSchema }) body: ScheduleLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.scheduleLesson(session, body);
  }

  @OrgAccess(['owner', 'admin', 'manager', 'teacher'])
  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Отметка запланированного занятия',
    description:
      'Отмечает начавшееся или прошедшее занятие проведённым либо пропущенным: списывает занятие у ученика (или записывает в долг) и начисляет оплату преподавателю. Преподаватель отмечает только свои занятия.',
  })
  @ApiOkResponse({
    description: 'Занятие отмечено.',
    standardSchema: lessonResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Занятие ещё не началось.' })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  @ApiConflictResponse({
    description: 'Занятие уже отмечено, перенесено или отменено.',
  })
  completeLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: completeLessonSchema }) body: CompleteLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.completeLesson(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post(':id/reschedule')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Перенос запланированного занятия',
    description:
      'Исходное занятие получает статус «Перенесено», на новое время создаётся новое запланированное занятие. Можно сменить преподавателя и длительность.',
  })
  @ApiOkResponse({
    description: 'Новое запланированное занятие.',
    standardSchema: lessonResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Преподаватель не найден либо в архиве, или новое время уже прошло.',
  })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  @ApiConflictResponse({
    description:
      'Занятие уже отмечено или отменено, либо у преподавателя занято новое время.',
  })
  rescheduleLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: rescheduleLessonSchema }) body: RescheduleLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.rescheduleLesson(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager', 'teacher'])
  @Patch(':id')
  @ApiOperation({
    summary: 'Изменение занятия',
    description:
      'Меняет тему, домашнее задание, время, длительность или преподавателя проведённого занятия. Начисление пересчитывается: при смене преподавателя — по его текущей ставке, иначе по ставке, зафиксированной при внесении. Списание у ученика не меняется; сменить ученика нельзя — отмените занятие и внесите заново.',
  })
  @ApiOkResponse({
    description: 'Занятие изменено.',
    standardSchema: lessonResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Преподаватель не найден либо в архиве, или занятие в будущем.',
  })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  @ApiConflictResponse({
    description:
      'Занятие отменено или у преподавателя уже есть занятие в это время.',
  })
  updateLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: updateLessonSchema }) body: UpdateLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.updateLesson(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post(':id/cancel')
  @ApiOperation({
    summary: 'Отмена занятия',
    description:
      'Переводит занятие в статус «Отменено». У проведённого занятие возвращается ученику в пакет, а начисление преподавателю больше не учитывается; у запланированного возвращать нечего. Занятие остаётся в истории.',
  })
  @ApiOkResponse({
    description: 'Занятие отменено.',
    standardSchema: lessonResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  @ApiConflictResponse({ description: 'Занятие уже отменено.' })
  cancelLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: cancelLessonSchema }) body: CancelLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.cancelLesson(session, id, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Post(':id/delete')
  @ApiOperation({
    summary: 'Удаление занятия',
    description:
      'Удаляет занятие, внесённое по ошибке: статус «Удалено», причина и автор сохраняются. У проведённого занятия списание возвращается ученику в пакет, а начисление преподавателю больше не учитывается. Удалённые занятия не попадают в список и итоги без фильтра status=DELETED.',
  })
  @ApiOkResponse({
    description: 'Занятие удалено.',
    standardSchema: lessonResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Занятие не найдено.' })
  @ApiConflictResponse({ description: 'Занятие уже удалено.' })
  deleteLesson(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: deleteLessonSchema }) body: DeleteLessonDto,
  ): Promise<LessonResponseDto> {
    return this.lessonsService.deleteLesson(session, id, body);
  }
}
