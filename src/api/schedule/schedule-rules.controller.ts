import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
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

import { OrgAccess } from '../auth/org-access.guard.js';
import {
  createScheduleRulesSchema,
  type CreateScheduleRulesDto,
  endScheduleRuleSchema,
  type EndScheduleRuleDto,
  listScheduleRulesQuerySchema,
  type ListScheduleRulesQueryDto,
  scheduleRuleListResponseSchema,
  type ScheduleRuleListResponseDto,
  updateScheduleRuleSchema,
  type UpdateScheduleRuleDto,
} from './dto/schedule-rule.dto.js';
import { ScheduleRulesService } from './schedule-rules.service.js';

@Controller('schedule-rules')
export class ScheduleRulesController {
  constructor(private readonly scheduleRules: ScheduleRulesService) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get()
  @ApiOperation({
    summary: 'Расписание ученика',
    description:
      'Еженедельные занятия ученика: действующие и будущие. Показывает даты ближайших 4 недель, на которые занятие не встало, потому что преподаватель занят. Преподаватель видит только свои занятия с учеником.',
  })
  @ApiOkResponse({
    description: 'Расписание ученика.',
    standardSchema: scheduleRuleListResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Ученик не найден.' })
  listRules(
    @Session() session: UserSession,
    @Query({ schema: listScheduleRulesQuerySchema })
    query: ListScheduleRulesQueryDto,
  ): Promise<ScheduleRuleListResponseDto> {
    return this.scheduleRules.listRules(session, query.studentId);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post()
  @ApiOperation({
    summary: 'Добавление занятий в расписание',
    description:
      'Создаёт еженедельные занятия по выбранным дням и сразу планирует их на 4 недели вперёд; дальше календарь пополняется каждый день. Даты, когда преподаватель занят, пропускаются. Возвращает всё расписание ученика.',
  })
  @ApiCreatedResponse({
    description: 'Расписание ученика.',
    standardSchema: scheduleRuleListResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Ученик или преподаватель не найден либо в архиве, дата в прошлом, длительность отключена в школе.',
  })
  @ApiConflictResponse({
    description:
      'У преподавателя уже есть постоянное занятие в это время или заняты все ближайшие даты.',
  })
  createRules(
    @Session() session: UserSession,
    @Body({ schema: createScheduleRulesSchema }) body: CreateScheduleRulesDto,
  ): Promise<ScheduleRuleListResponseDto> {
    return this.scheduleRules.createRules(session, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post(':id/change')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Изменение всех занятий начиная с даты',
    description:
      'Меняет преподавателя, день, время или длительность всех занятий расписания с указанной даты. Более ранние, отменённые и перенесённые вручную занятия остаются как есть. Возвращает всё расписание ученика.',
  })
  @ApiOkResponse({
    description: 'Расписание ученика.',
    standardSchema: scheduleRuleListResponseSchema,
  })
  @ApiBadRequestResponse({
    description:
      'Преподаватель не найден или в архиве, дата в прошлом, длительность отключена в школе.',
  })
  @ApiNotFoundResponse({ description: 'Занятие расписания не найдено.' })
  @ApiConflictResponse({
    description: 'Новое время занято или расписание уже закончилось.',
  })
  updateRule(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: updateScheduleRuleSchema }) body: UpdateScheduleRuleDto,
  ): Promise<ScheduleRuleListResponseDto> {
    return this.scheduleRules.updateRule(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post(':id/end')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Завершение занятий расписания',
    description:
      'Убирает из календаря занятия расписания начиная с даты и больше их не создаёт. Прошедшие и перенесённые вручную занятия остаются. Возвращает всё расписание ученика.',
  })
  @ApiOkResponse({
    description: 'Расписание ученика.',
    standardSchema: scheduleRuleListResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Дата в прошлом.' })
  @ApiNotFoundResponse({ description: 'Занятие расписания не найдено.' })
  @ApiConflictResponse({ description: 'Расписание уже закончилось.' })
  endRule(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: endScheduleRuleSchema }) body: EndScheduleRuleDto,
  ): Promise<ScheduleRuleListResponseDto> {
    return this.scheduleRules.endRule(session, id, body);
  }
}
