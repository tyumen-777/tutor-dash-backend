import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiNoContentResponse,
  ApiOperation,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';

import { CREDENTIALS_THROTTLE } from '../../config/index.js';
import {
  type ConfirmPasswordResetDto,
  confirmPasswordResetSchema,
  type RequestPasswordResetDto,
  requestPasswordResetSchema,
} from './dto/password-reset.dto.js';
import { PasswordResetService } from './password-reset.service.js';

@Controller('auth/password-reset')
export class PasswordResetController {
  constructor(private readonly passwordReset: PasswordResetService) {}

  @AllowAnonymous()
  @Throttle(CREDENTIALS_THROTTLE)
  @Post('request')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Запрос ссылки для сброса пароля',
    description:
      'Отправляет на почту ссылку для сброса пароля, действующую 60 минут. Ответ одинаковый, есть ли учётная запись с этой почтой. На один адрес — не чаще раза в минуту и 5 раз в сутки.',
  })
  @ApiNoContentResponse({ description: 'Запрос принят.' })
  request(
    @Body({ schema: requestPasswordResetSchema }) body: RequestPasswordResetDto,
  ): Promise<void> {
    return this.passwordReset.request(body);
  }

  @AllowAnonymous()
  @Throttle(CREDENTIALS_THROTTLE)
  @Post('confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Новый пароль по ссылке из письма',
    description:
      'Задаёт новый пароль и завершает все сессии пользователя. Ссылка одноразовая.',
  })
  @ApiNoContentResponse({ description: 'Пароль изменён.' })
  @ApiBadRequestResponse({
    description: 'Ссылка недействительна, истекла или уже использована.',
  })
  confirm(
    @Body({ schema: confirmPasswordResetSchema }) body: ConfirmPasswordResetDto,
  ): Promise<void> {
    return this.passwordReset.confirm(body);
  }
}
