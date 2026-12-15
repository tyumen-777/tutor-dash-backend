import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';

import {
  organizationSettingsResponseSchema,
  type OrganizationSettingsResponseDto,
} from './dto/organization-settings-response.dto.js';
import {
  staffMemberListResponseSchema,
  type StaffMemberResponseDto,
} from './dto/staff.dto.js';
import {
  updateOrganizationSchema,
  type UpdateOrganizationDto,
} from './dto/update-organization.dto.js';
import { OrganizationService } from './organization.service.js';
import { OrgAccess } from '../auth/org-access.guard.js';

@Controller('organization')
export class OrganizationController {
  constructor(private readonly organizationService: OrganizationService) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant', 'teacher'])
  @Get()
  @ApiOperation({
    summary: 'Реквизиты школы',
    description:
      'Возвращает название, адрес (slug), часовой пояс и валюту активной организации.',
  })
  @ApiOkResponse({
    description: 'Реквизиты школы.',
    standardSchema: organizationSettingsResponseSchema,
  })
  getOrganization(
    @Session() session: UserSession,
  ): Promise<OrganizationSettingsResponseDto> {
    return this.organizationService.getOrganization(session);
  }

  @OrgAccess(['owner', 'admin'])
  @Patch()
  @ApiOperation({
    summary: 'Изменение реквизитов школы',
    description:
      'Меняет название, часовой пояс и Telegram-уведомления ученикам: о проведённом занятии и порог низкого остатка. Валюта и slug не меняются: валюта записана в каждой оплате и расходе.',
  })
  @ApiOkResponse({
    description: 'Реквизиты изменены.',
    standardSchema: organizationSettingsResponseSchema,
  })
  @ApiBadRequestResponse({
    description: 'Пустое название, неизвестный часовой пояс или лишние поля.',
  })
  updateOrganization(
    @Session() session: UserSession,
    @Body({ schema: updateOrganizationSchema }) body: UpdateOrganizationDto,
  ): Promise<OrganizationSettingsResponseDto> {
    return this.organizationService.updateOrganization(session, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Get('members')
  @ApiOperation({
    summary: 'Сотрудники школы',
    description:
      'Возвращает участников активной организации с ролями и привязанной карточкой преподавателя.',
  })
  @ApiOkResponse({
    description: 'Сотрудники школы.',
    standardSchema: staffMemberListResponseSchema,
  })
  listMembers(
    @Session() session: UserSession,
  ): Promise<StaffMemberResponseDto[]> {
    return this.organizationService.listMembers(session);
  }

  @OrgAccess(['owner', 'admin'])
  @Delete('members/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Удаление сотрудника',
    description:
      'Закрывает сотруднику доступ в активную школу и отменяет его ожидающие приглашения. Учётная запись, внесённые им данные и карточка преподавателя сохраняются. Владельца может удалить только другой владелец.',
  })
  @ApiNoContentResponse({ description: 'Сотрудник удалён из школы.' })
  @ApiForbiddenResponse({
    description: 'Недостаточно прав, в том числе чтобы удалить владельца.',
  })
  @ApiNotFoundResponse({ description: 'Сотрудник не найден.' })
  @ApiConflictResponse({ description: 'Нельзя удалить самого себя.' })
  removeMember(
    @Session() session: UserSession,
    @Param('id') id: string,
  ): Promise<void> {
    return this.organizationService.removeMember(session, id);
  }
}
