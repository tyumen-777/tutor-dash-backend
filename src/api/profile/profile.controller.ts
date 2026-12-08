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
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';

import { CREDENTIALS_THROTTLE } from '../../config/index.js';
import {
  type ChangePasswordDto,
  changePasswordSchema,
  profileResponseSchema,
  type ProfileResponseDto,
  profileSessionListResponseSchema,
  type ProfileSessionDto,
  revokeSessionsResponseSchema,
  type RevokeSessionsResponseDto,
  type UpdateProfileDto,
  updateProfileSchema,
} from './dto/profile.dto.js';
import { ProfileService } from './profile.service.js';

// Профиль принадлежит пользователю, а не школе: активная организация не нужна
@Controller('profile')
export class ProfileController {
  constructor(private readonly profileService: ProfileService) {}

  @Get()
  @ApiOperation({
    summary: 'Мой профиль',
    description: 'Имя, email и дата регистрации текущего пользователя.',
  })
  @ApiOkResponse({
    description: 'Профиль.',
    standardSchema: profileResponseSchema,
  })
  getProfile(@Session() session: UserSession): Promise<ProfileResponseDto> {
    return this.profileService.getProfile(session);
  }

  @Patch()
  @ApiOperation({
    summary: 'Изменение профиля',
    description: 'Меняет имя. Email не меняется: он используется для входа.',
  })
  @ApiOkResponse({
    description: 'Профиль изменён.',
    standardSchema: profileResponseSchema,
  })
  updateProfile(
    @Session() session: UserSession,
    @Body({ schema: updateProfileSchema }) body: UpdateProfileDto,
  ): Promise<ProfileResponseDto> {
    return this.profileService.updateProfile(session, body);
  }

  @Throttle(CREDENTIALS_THROTTLE)
  @Post('password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Смена пароля',
    description:
      'Проверяет текущий пароль и ставит новый. По умолчанию завершает сеансы на других устройствах; текущий сеанс остаётся.',
  })
  @ApiOkResponse({
    description: 'Пароль изменён.',
    standardSchema: revokeSessionsResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Неверный текущий пароль.' })
  changePassword(
    @Session() session: UserSession,
    @Body({ schema: changePasswordSchema }) body: ChangePasswordDto,
  ): Promise<RevokeSessionsResponseDto> {
    return this.profileService.changePassword(session, body);
  }

  @Get('sessions')
  @ApiOperation({
    summary: 'Активные сеансы',
    description:
      'Устройства, на которых выполнен вход: браузер, IP и время входа. Текущий сеанс первым.',
  })
  @ApiOkResponse({
    description: 'Список сеансов.',
    standardSchema: profileSessionListResponseSchema,
  })
  listSessions(@Session() session: UserSession): Promise<ProfileSessionDto[]> {
    return this.profileService.listSessions(session);
  }

  @Post('sessions/revoke-others')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Завершение остальных сеансов',
    description: 'Выходит на всех устройствах, кроме текущего.',
  })
  @ApiOkResponse({
    description: 'Сеансы завершены.',
    standardSchema: revokeSessionsResponseSchema,
  })
  revokeOtherSessions(
    @Session() session: UserSession,
  ): Promise<RevokeSessionsResponseDto> {
    return this.profileService.revokeOtherSessions(session);
  }

  @Delete('sessions/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Завершение сеанса',
    description:
      'Выходит на выбранном устройстве. Текущий сеанс так не завершить: для этого есть выход.',
  })
  @ApiNoContentResponse({ description: 'Сеанс завершён.' })
  @ApiNotFoundResponse({ description: 'Сеанс не найден.' })
  revokeSession(
    @Session() session: UserSession,
    @Param('id') id: string,
  ): Promise<void> {
    return this.profileService.revokeSession(session, id);
  }
}
