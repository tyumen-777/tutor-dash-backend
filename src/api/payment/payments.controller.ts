import {
  Body,
  Controller,
  Get,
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
  createPaymentSchema,
  type CreatePaymentDto,
} from './dto/create-payment.dto.js';
import {
  createRefundSchema,
  type CreateRefundDto,
} from './dto/create-refund.dto.js';
import {
  listPaymentsQuerySchema,
  type ListPaymentsQueryDto,
} from './dto/list-payments-query.dto.js';
import {
  paymentListResponseSchema,
  type PaymentListResponseDto,
  paymentResponseSchema,
  type PaymentResponseDto,
} from './dto/payment-response.dto.js';
import {
  updatePaymentSchema,
  type UpdatePaymentDto,
} from './dto/update-payment.dto.js';
import { PaymentsService } from './payments.service.js';
import { RefundsService } from './refunds.service.js';
import { OrgAccess } from '../auth/org-access.guard.js';

@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly refundsService: RefundsService,
  ) {}

  @OrgAccess(['owner', 'admin', 'manager', 'accountant'])
  @Get()
  @ApiOperation({
    summary: 'Список поступлений',
    description:
      'Возвращает оплаты учеников активной организации с фильтрами по периоду, ученику, способу и статусу, пагинацией и итогами по проведённым оплатам. Сортировка от новых к старым.',
  })
  @ApiOkResponse({
    description: 'Страница оплат с итогами.',
    standardSchema: paymentListResponseSchema,
  })
  listPayments(
    @Session() session: UserSession,
    @Query({ schema: listPaymentsQuerySchema }) query: ListPaymentsQueryDto,
  ): Promise<PaymentListResponseDto> {
    return this.paymentsService.listPayments(session, query);
  }

  @OrgAccess(['owner', 'admin', 'manager', 'accountant'])
  @Get(':id')
  @ApiOperation({
    summary: 'Получение оплаты',
    description: 'Возвращает оплату активной организации по идентификатору.',
  })
  @ApiOkResponse({
    description: 'Данные оплаты.',
    standardSchema: paymentResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Оплата не найдена.' })
  getPayment(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<PaymentResponseDto> {
    return this.paymentsService.getPayment(session, id);
  }

  @OrgAccess(['owner', 'admin'])
  @Post()
  @ApiOperation({
    summary: 'Внесение оплаты',
    description:
      'Регистрирует оплату ученика и начисляет ему пакет с указанным количеством занятий. Количество занятий задаётся вручную, потому что стоимость пакета у учеников может отличаться.',
  })
  @ApiCreatedResponse({
    description: 'Оплата внесена, пакет занятий начислен.',
    standardSchema: paymentResponseSchema,
  })
  @ApiBadRequestResponse({
    description: 'Ученик не найден или дата оплаты в будущем.',
  })
  createPayment(
    @Session() session: UserSession,
    @Body({ schema: createPaymentSchema }) body: CreatePaymentDto,
  ): Promise<PaymentResponseDto> {
    return this.paymentsService.createPayment(session, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Patch(':id')
  @ApiOperation({
    summary: 'Изменение оплаты',
    description:
      'Меняет сумму, количество занятий, дату, способ или комментарий проведённой оплаты. Количество занятий нельзя сделать меньше уже использованного. Пока по оплате есть возвраты, сумму, количество занятий и дату менять нельзя. В закрытом месяце (и при переносе даты в него или из него) можно поправить только комментарий.',
  })
  @ApiOkResponse({
    description: 'Оплата изменена.',
    standardSchema: paymentResponseSchema,
  })
  @ApiBadRequestResponse({ description: 'Дата оплаты в будущем.' })
  @ApiNotFoundResponse({ description: 'Оплата не найдена.' })
  @ApiConflictResponse({
    description:
      'Оплата отменена, по ней есть возвраты, количество занятий меньше уже использованного или месяц оплаты закрыт.',
  })
  updatePayment(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: updatePaymentSchema }) body: UpdatePaymentDto,
  ): Promise<PaymentResponseDto> {
    return this.paymentsService.updatePayment(session, id, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Post(':id/cancel')
  @ApiOperation({
    summary: 'Отмена оплаты',
    description:
      'Переводит оплату в статус «Отменена» и аннулирует начисленный пакет. Оплата остаётся в истории. Если занятия из пакета уже списаны или по оплате есть возвраты, отменить её нельзя.',
  })
  @ApiOkResponse({
    description: 'Оплата отменена.',
    standardSchema: paymentResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Оплата не найдена.' })
  @ApiConflictResponse({
    description:
      'Оплата уже отменена, по ней есть возвраты, занятия из пакета уже списаны или месяц оплаты закрыт.',
  })
  cancelPayment(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
  ): Promise<PaymentResponseDto> {
    return this.paymentsService.cancelPayment(session, id);
  }

  @OrgAccess(['owner', 'admin'])
  @Post(':id/refunds')
  @ApiOperation({
    summary: 'Возврат денег',
    description:
      'Возвращает деньги за неиспользованные занятия пакета: занятия списываются с баланса, а сумма вычитается из поступлений месяца возврата. Сумма может отличаться от стоимости занятий — разница попадает в прибыль. Оплата при этом может быть из закрытого месяца, а ученик — в архиве.',
  })
  @ApiCreatedResponse({
    description: 'Возврат оформлен, возвращается обновлённая оплата.',
    standardSchema: paymentResponseSchema,
  })
  @ApiBadRequestResponse({
    description: 'Дата возврата в будущем или раньше оплаты.',
  })
  @ApiNotFoundResponse({ description: 'Оплата не найдена.' })
  @ApiConflictResponse({
    description:
      'Оплата отменена, в пакете меньше неиспользованных занятий, сумма больше оставшейся по оплате или месяц возврата закрыт.',
  })
  createRefund(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Body({ schema: createRefundSchema }) body: CreateRefundDto,
  ): Promise<PaymentResponseDto> {
    return this.refundsService.createRefund(session, id, body);
  }

  @OrgAccess(['owner', 'admin'])
  @Post(':id/refunds/:refundId/cancel')
  @ApiOperation({
    summary: 'Отмена возврата',
    description:
      'Отменяет ошибочно оформленный возврат: занятия возвращаются в пакет и сначала гасят занятия, проведённые в долг.',
  })
  @ApiOkResponse({
    description: 'Возврат отменён, возвращается обновлённая оплата.',
    standardSchema: paymentResponseSchema,
  })
  @ApiNotFoundResponse({ description: 'Оплата или возврат не найдены.' })
  @ApiConflictResponse({
    description: 'Возврат уже отменён или месяц возврата закрыт.',
  })
  cancelRefund(
    @Session() session: UserSession,
    @Param('id', { schema: z.uuid() }) id: string,
    @Param('refundId', { schema: z.uuid() }) refundId: string,
  ): Promise<PaymentResponseDto> {
    return this.refundsService.cancelRefund(session, id, refundId);
  }
}
