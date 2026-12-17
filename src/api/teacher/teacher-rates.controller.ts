import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import { z } from 'zod';

import {
  setTeacherRateSchema,
  type SetTeacherRateDto,
  teacherRateListResponseSchema,
  type TeacherRateListResponseDto,
  teacherRatePreviewQuerySchema,
  type TeacherRatePreviewQueryDto,
  teacherRatePreviewResponseSchema,
  type TeacherRatePreviewResponseDto,
} from './dto/teacher-rate.dto.js';
import { TeacherRatesService } from './teacher-rates.service.js';
import { OrgAccess } from '../auth/org-access.guard.js';

@Controller('teachers/:id/rates')
export class TeacherRatesController {
  constructor(private readonly ratesService: TeacherRatesService) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant'])
  @Get()
  @ApiOperation({
    summary: 'Ставки учителя',
    description:
      'Все ставки учителя с датами начала, включая будущие. Сортировка от поздних к ранним.',
  })
  @ApiOkResponse({
    description: 'Ставки учителя.',
    standardSchema: teacherRateListResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Учитель не найден.' })
  listRates(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<TeacherRateListResponseDto> {
    return this.ratesService.listRates(session, id);
  }

  @OrgAccess(['owner', 'admin'])
  @Get('preview')
  @ApiOperation({
    summary: 'Предпросмотр смены ставки',
    description:
      'Показывает, сколько уже проведённых невыплаченных занятий затронет ставка и как изменится начисление. Ничего не сохраняет.',
  })
  @ApiOkResponse({
    description: 'Затронутые занятия.',
    standardSchema: teacherRatePreviewResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Учитель не найден.' })
  @ApiConflictResponse({ description: 'Ставка затрагивает закрытый месяц.' })
  previewRate(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Query({ schema: teacherRatePreviewQuerySchema })
    query: TeacherRatePreviewQueryDto,
  ): Promise<TeacherRatePreviewResponseDto> {
    return this.ratesService.previewRate(session, id, query);
  }

  @OrgAccess(['owner', 'admin'])
  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Смена ставки учителя',
    description:
      'Вносит ставку с датой начала; ставка на ту же дату заменяется. Занятия оплачиваются по ставке на дату занятия. Уже проведённые невыплаченные занятия пересчитываются, только если recalculateLessons = true; выплаченные не меняются.',
  })
  @ApiOkResponse({
    description: 'Ставки учителя после изменения.',
    standardSchema: teacherRateListResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Учитель не найден.' })
  @ApiConflictResponse({
    description:
      'Ставка затрагивает закрытый месяц, либо есть проведённые занятия, а recalculateLessons не указан.',
  })
  setRate(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: setTeacherRateSchema }) body: SetTeacherRateDto,
  ): Promise<TeacherRateListResponseDto> {
    return this.ratesService.setRate(session, id, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Delete(':rateId')
  @ApiOperation({
    summary: 'Удаление будущей ставки',
    description: 'Удаляет ставку, которая ещё не начала действовать.',
  })
  @ApiOkResponse({
    description: 'Ставки учителя после удаления.',
    standardSchema: teacherRateListResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Учитель или ставка не найдены.' })
  @ApiConflictResponse({
    description: 'Ставка уже действует или единственная.',
  })
  deleteRate(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Param('rateId', { schema: z.uuid() }) rateId: string,
  ): Promise<TeacherRateListResponseDto> {
    return this.ratesService.deleteRate(session, id, rateId);
  }
}
