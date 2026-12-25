import {
  Body,
  Controller,
  Delete,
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
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import { z } from 'zod';

import { OrgAccess } from '../auth/org-access.guard.js';
import {
  createVacationSchema,
  type CreateVacationDto,
  listVacationsQuerySchema,
  type ListVacationsQueryDto,
  previewVacationSchema,
  type PreviewVacationDto,
  updateVacationSchema,
  type UpdateVacationDto,
  vacationListResponseSchema,
  type VacationListResponseDto,
  vacationNoticePreviewResponseSchema,
  type VacationNoticePreviewResponseDto,
  vacationNoticeSentResponseSchema,
  type VacationNoticeSentResponseDto,
  vacationPreviewResponseSchema,
  type VacationPreviewResponseDto,
  vacationResponseSchema,
  type VacationResponseDto,
} from './dto/vacation.dto.js';
import { VacationNoticesService } from './vacation-notices.service.js';
import { VacationsService } from './vacations.service.js';

@Controller('vacations')
export class VacationsController {
  constructor(
    private readonly vacations: VacationsService,
    private readonly notices: VacationNoticesService,
  ) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get()
  @ApiOperation({
    summary: 'Каникулы',
    description:
      'Каникулы школы, а с studentId — ещё и каникулы этого ученика. Преподаватель видит каникулы только своих учеников.',
  })
  @ApiOkResponse({
    description: 'Каникулы.',
    standardSchema: vacationListResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Ученик не найден.' })
  listVacations(
    @Session() session: UserSession,
    @Query({ schema: listVacationsQuerySchema }) query: ListVacationsQueryDto,
  ): Promise<VacationListResponseDto> {
    return this.vacations.listVacations(session, query);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Предпросмотр каникул',
    description:
      'Сколько занятий исчезнет из календаря, если сохранить каникулы. Ничего не меняет.',
  })
  @ApiOkResponse({
    description: 'Затронутые занятия.',
    standardSchema: vacationPreviewResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Ученик не найден или в архиве.' })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  previewVacation(
    @Session() session: UserSession,
    @Body({ schema: previewVacationSchema }) body: PreviewVacationDto,
  ): Promise<VacationPreviewResponseDto> {
    return this.vacations.previewVacation(session, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post()
  @ApiOperation({
    summary: 'Добавление каникул',
    description:
      'Убирает из календаря занятия расписания в эти дни; после каникул занятия идут как обычно. Каникулы всей школы добавляют владелец и администратор, каникулы ученика — ещё и менеджер.',
  })
  @ApiCreatedResponse({
    description: 'Каникулы добавлены.',
    standardSchema: vacationResponseSchema,
  })
  @ApiBadRequestResponse({
    description: 'Дата в прошлом, ученик не найден или в архиве.',
  })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  @ApiConflictResponse({ description: 'Пересекаются с другими каникулами.' })
  createVacation(
    @Session() session: UserSession,
    @Body({ schema: createVacationSchema }) body: CreateVacationDto,
  ): Promise<VacationResponseDto> {
    return this.vacations.createVacation(session, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Patch(':id')
  @ApiOperation({
    summary: 'Изменение каникул',
    description:
      'Меняет дни и название. В освободившиеся дни занятия возвращаются по расписанию.',
  })
  @ApiOkResponse({
    description: 'Каникулы изменены.',
    standardSchema: vacationResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Новая дата начала в прошлом.' })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  @ApiNotFoundResponse({ description: 'Каникулы не найдены.' })
  @ApiConflictResponse({
    description: 'Каникулы уже закончились или пересекаются с другими.',
  })
  updateVacation(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: updateVacationSchema }) body: UpdateVacationDto,
  ): Promise<VacationResponseDto> {
    return this.vacations.updateVacation(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Удаление каникул',
    description:
      'Удаляет каникулы; будущие занятия возвращаются по расписанию.',
  })
  @ApiNoContentResponse({ description: 'Каникулы удалены.' })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  @ApiNotFoundResponse({ description: 'Каникулы не найдены.' })
  deleteVacation(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<void> {
    return this.vacations.deleteVacation(session, id);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Get(':id/notice')
  @ApiOperation({
    summary: 'Предпросмотр сообщения о каникулах',
    description:
      'Кому и что придёт в Telegram: дни каникул ученика и первое занятие после них. Ничего не отправляет.',
  })
  @ApiOkResponse({
    description: 'Получатели и пример сообщения.',
    standardSchema: vacationNoticePreviewResponseSchema,
  })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  @ApiNotFoundResponse({ description: 'Каникулы не найдены.' })
  previewNotice(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<VacationNoticePreviewResponseDto> {
    return this.notices.previewNotice(session, id);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post(':id/notice')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Сообщение о каникулах',
    description:
      'Отправляет сообщение в чаты учеников, где включены напоминания о занятиях. Чат, который уже получил такое же сообщение, пропускается.',
  })
  @ApiOkResponse({
    description: 'Сообщения поставлены в очередь.',
    standardSchema: vacationNoticeSentResponseSchema,
  })
  @ApiForbiddenResponse({
    description: 'Каникулы школы доступны владельцу и администратору.',
  })
  @ApiNotFoundResponse({ description: 'Каникулы не найдены.' })
  @ApiConflictResponse({ description: 'Каникулы уже закончились.' })
  @ApiServiceUnavailableResponse({
    description: 'Telegram-бот не подключён.',
  })
  sendNotice(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<VacationNoticeSentResponseDto> {
    return this.notices.sendNotice(session, id);
  }
}
