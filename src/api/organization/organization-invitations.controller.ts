import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import {
  AllowAnonymous,
  OrgRoles,
  RequireActiveOrg,
  Session,
  type UserSession,
} from '@thallesp/nestjs-better-auth';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { CREDENTIALS_THROTTLE } from '../../config/index.js';
import {
  acceptInvitationSchema,
  type AcceptInvitationDto,
} from './dto/accept-invitation.dto.js';
import {
  createInvitationSchema,
  type CreateInvitationDto,
} from './dto/create-invitation.dto.js';
import {
  invitationResponseSchema,
  type InvitationResponseDto,
} from './dto/invitation-response.dto.js';
import {
  organizationMemberResponseSchema,
  type OrganizationMemberResponseDto,
} from './dto/organization-member-response.dto.js';
import {
  staffInvitationListResponseSchema,
  type StaffInvitationResponseDto,
} from './dto/staff.dto.js';
import { OrganizationInvitationsService } from './organization-invitations.service.js';

@Controller('organization/invitations')
export class OrganizationInvitationsController {
  constructor(
    private readonly invitationsService: OrganizationInvitationsService,
  ) {}

  @RequireActiveOrg()
  @OrgRoles(['owner', 'admin'])
  @Post()
  @ApiOperation({
    summary: 'Создание приглашения в организацию',
    description:
      'Создает приглашение для пользователя в активную организацию с указанной ролью.',
  })
  @ApiCreatedResponse({
    description: 'Приглашение создано.',
    standardSchema: invitationResponseSchema,
  })
  createInvitation(
    @Session() session: UserSession,
    @Body({ schema: createInvitationSchema }) body: CreateInvitationDto,
  ): Promise<InvitationResponseDto> {
    return this.invitationsService.createInvitation(session, body);
  }

  @RequireActiveOrg()
  @OrgRoles(['owner', 'admin'])
  @Get()
  @ApiOperation({
    summary: 'Ожидающие приглашения сотрудников',
    description:
      'Возвращает непринятые приглашения в активную организацию, включая просроченные. Приглашения в кабинет преподавателя сюда не входят.',
  })
  @ApiOkResponse({
    description: 'Ожидающие приглашения.',
    standardSchema: staffInvitationListResponseSchema,
  })
  listInvitations(
    @Session() session: UserSession,
  ): Promise<StaffInvitationResponseDto[]> {
    return this.invitationsService.listInvitations(session);
  }

  @RequireActiveOrg()
  @OrgRoles(['owner', 'admin'])
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Отзыв приглашения',
    description:
      'Отменяет ожидающее приглашение сотрудника: ссылка перестаёт работать.',
  })
  @ApiNoContentResponse({ description: 'Приглашение отозвано.' })
  @ApiConflictResponse({ description: 'Приглашение уже принято или отменено.' })
  revokeInvitation(
    @Session() session: UserSession,
    @Param('id') id: string,
  ): Promise<void> {
    return this.invitationsService.revokeInvitation(session, id);
  }

  @RequireActiveOrg()
  @OrgRoles(['owner', 'admin'])
  @Post(':id/resend')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Повторная отправка письма с приглашением',
    description:
      'Ставит письмо с приглашением сотрудника в очередь ещё раз. Не чаще раза в минуту и 5 раз в сутки.',
  })
  @ApiNoContentResponse({ description: 'Письмо поставлено в очередь.' })
  @ApiConflictResponse({ description: 'Приглашение уже принято или отменено.' })
  @ApiTooManyRequestsResponse({
    description: 'Письмо уже отправлялось недавно.',
  })
  resendInvitation(
    @Session() session: UserSession,
    @Param('id') id: string,
  ): Promise<void> {
    return this.invitationsService.resendInvitation(session, id);
  }

  @AllowAnonymous()
  @Get(':id')
  @ApiOperation({
    summary: 'Получение приглашения',
    description:
      'Возвращает публичные данные приглашения по его идентификатору.',
  })
  @ApiOkResponse({
    description: 'Данные приглашения.',
    standardSchema: invitationResponseSchema,
  })
  getInvitation(@Param('id') id: string): Promise<InvitationResponseDto> {
    return this.invitationsService.getInvitation(id);
  }

  @AllowAnonymous()
  @Throttle(CREDENTIALS_THROTTLE)
  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Принятие приглашения',
    description:
      'Принимает приглашение в организацию и при необходимости создает или обновляет учетную запись пользователя.',
  })
  @ApiOkResponse({
    description:
      'Приглашение принято. Cookie сессии установлена в заголовке Set-Cookie.',
    standardSchema: organizationMemberResponseSchema,
  })
  acceptInvitation(
    @Param('id') id: string,
    @Body({ schema: acceptInvitationSchema }) body: AcceptInvitationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OrganizationMemberResponseDto> {
    return this.invitationsService.acceptInvitation(
      id,
      body,
      request,
      response,
    );
  }
}
