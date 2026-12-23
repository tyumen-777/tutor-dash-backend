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
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import { z } from 'zod';

import {
  createStudentTelegramInviteSchema,
  type CreateStudentTelegramInviteDto,
  studentTelegramInviteResponseSchema,
  type StudentTelegramInviteResponseDto,
  studentTelegramLinkSchema,
  type StudentTelegramLinkDto,
  studentTelegramResponseSchema,
  type StudentTelegramResponseDto,
  updateStudentTelegramLinkSchema,
  type UpdateStudentTelegramLinkDto,
} from './dto/student-telegram.dto.js';
import { StudentTelegramService } from './student-telegram.service.js';
import { OrgAccess } from '../auth/org-access.guard.js';

@Controller('students/:id/telegram')
export class StudentTelegramController {
  constructor(private readonly studentTelegram: StudentTelegramService) {}

  @OrgAccess(['owner', 'admin', 'manager'])
  @Get()
  @ApiOperation({
    summary: 'Telegram-уведомления ученика',
    description:
      'Возвращает чаты Telegram, подключённые к уведомлениям ученика, и включён ли бот на сервере.',
  })
  @ApiOkResponse({
    description: 'Подключённые чаты.',
    standardSchema: studentTelegramResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Ученик не найден.' })
  getLinks(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<StudentTelegramResponseDto> {
    return this.studentTelegram.getLinks(session, id);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Post('invite')
  @ApiOperation({
    summary: 'Ссылка подключения Telegram',
    description:
      'Создаёт одноразовую ссылку t.me/<бот>?start=<токен> на 7 дней. Ученик или родитель открывает её и нажимает «Старт» — чат подключается к уведомлениям. В теле запроса — что получает чат: посещение и остаток, напоминания или всё вместе. Предыдущая неиспользованная ссылка с тем же набором перестаёт работать.',
  })
  @ApiCreatedResponse({
    description: 'Ссылка создана.',
    standardSchema: studentTelegramInviteResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Ученик в архиве.' })
  @ApiNotFoundResponse({ description: 'Ученик не найден.' })
  @ApiServiceUnavailableResponse({ description: 'Бот не настроен на сервере.' })
  createInvite(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: createStudentTelegramInviteSchema })
    body: CreateStudentTelegramInviteDto,
  ): Promise<StudentTelegramInviteResponseDto> {
    return this.studentTelegram.createInvite(session, id, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Patch(':linkId')
  @ApiOperation({
    summary: 'Что получает чат Telegram',
    description:
      'Включает и выключает для чата сообщения о посещении и напоминания о занятиях. Хотя бы одно должно остаться; чтобы отключить всё, чат отключают.',
  })
  @ApiOkResponse({
    description: 'Настройки чата сохранены.',
    standardSchema: studentTelegramLinkSchema,
  })
  @ApiBadRequestResponse({ description: 'Не выбрано ни одного уведомления.' })
  @ApiNotFoundResponse({ description: 'Чат не найден.' })
  updateLink(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Param('linkId', { schema: z.uuid() }) linkId: string,
    @Body({ schema: updateStudentTelegramLinkSchema })
    body: UpdateStudentTelegramLinkDto,
  ): Promise<StudentTelegramLinkDto> {
    return this.studentTelegram.updateLink(session, id, linkId, body);
  }

  @OrgAccess(['owner', 'admin', 'manager'])
  @Delete(':linkId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Отключение чата Telegram',
    description: 'Отключает чат от уведомлений ученика.',
  })
  @ApiNoContentResponse({ description: 'Чат отключён.' })
  @ApiNotFoundResponse({ description: 'Чат не найден.' })
  deleteLink(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Param('linkId', { schema: z.uuid() }) linkId: string,
  ): Promise<void> {
    return this.studentTelegram.deleteLink(session, id, linkId);
  }
}
