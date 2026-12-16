import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { Prisma } from '../../generated/prisma/client.js';
import {
  FinanceLogAction,
  FinanceLogEntity,
  PaymentStatus,
  RefundStatus,
  SubscriptionStatus,
  SubscriptionUsageType,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { schoolToday } from '../dashboard/school-date.js';
import { studentName } from '../finance-log/payment-log.js';
import {
  describeRefundCanceled,
  describeRefundCreated,
} from '../finance-log/refund-log.js';
import { lockStudent, settleLessonDebts } from '../shared/lesson-debt.js';
import { assertPeriodsOpen } from '../shared/period-lock.js';
import type { CreateRefundDto } from './dto/create-refund.dto.js';
import type { PaymentResponseDto } from './dto/payment-response.dto.js';
import {
  paymentInclude,
  sumRefunds,
  toDay,
  toNoonUtc,
  toPaymentResponse,
} from './payment-mapper.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

/**
 * Возврат денег за неиспользованные занятия пакета. Оплата и пакет сохраняют
 * свои сумму и размер: по ним считается выручка уже проведённых занятий,
 * в том числе в закрытых месяцах. Возврат относится к месяцу своей даты.
 */
@Injectable()
export class RefundsService {
  constructor(private readonly prisma: PrismaService) {}

  async createRefund(
    session: OrganizationSession,
    paymentId: string,
    dto: CreateRefundDto,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const { student } = await this.findPayment(organizationId, paymentId);
    const { timezone } = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { timezone: true },
    });

    if (dto.refundedOn > schoolToday(timezone)) {
      throw new BadRequestException('refundedOn cannot be in the future');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [dto.refundedOn]);
      // Все операции с балансом ученика ждут эту блокировку, поэтому
      // прочитанные ниже оплата, остаток и возвраты уже не изменятся
      await lockStudent(tx, student.id);

      const payment = await tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        include: paymentInclude,
      });
      const { subscription } = payment;

      if (payment.status !== PaymentStatus.COMPLETED) {
        throw new ConflictException('Only completed payments can be refunded');
      }

      if (!subscription) {
        throw new ConflictException(
          'Payment is not linked to a lesson package',
        );
      }

      if (dto.refundedOn < toDay(payment.paidAt)) {
        throw new BadRequestException(
          'refundedOn cannot be earlier than the payment',
        );
      }

      const amount = new Prisma.Decimal(dto.amount.toFixed(2));
      const refundable = payment.amount.minus(
        sumRefunds(payment.refunds).amount,
      );

      if (amount.greaterThan(refundable)) {
        throw new ConflictException(
          `Refund amount cannot exceed ${refundable.toFixed(2)}`,
        );
      }

      const { count } = await tx.studentSubscription.updateMany({
        where: {
          id: subscription.id,
          status: { not: SubscriptionStatus.CANCELED },
          lessonsLeft: { gte: dto.lessonsCount },
        },
        data: { lessonsLeft: { decrement: dto.lessonsCount } },
      });

      if (count === 0) {
        throw new ConflictException(
          `Package has only ${subscription.lessonsLeft} unused lessons`,
        );
      }

      await tx.studentSubscription.updateMany({
        where: { id: subscription.id, lessonsLeft: 0 },
        data: { status: SubscriptionStatus.EXHAUSTED },
      });

      await tx.subscriptionUsage.create({
        data: {
          organizationId,
          subscriptionId: subscription.id,
          studentId: student.id,
          type: SubscriptionUsageType.ADJUSTMENT,
          lessonsDelta: -dto.lessonsCount,
          comment: 'Возврат денег',
          createdByUserId: session.user.id,
        },
      });

      const refund = await tx.paymentRefund.create({
        data: {
          organizationId,
          paymentId,
          studentId: student.id,
          subscriptionId: subscription.id,
          lessonsCount: dto.lessonsCount,
          amount,
          currency: payment.currency,
          method: dto.method,
          refundedAt: toNoonUtc(dto.refundedOn),
          comment: dto.comment ?? null,
          createdByUserId: session.user.id,
        },
      });

      await tx.financeLog.create({
        data: {
          organizationId,
          entityType: FinanceLogEntity.REFUND,
          entityId: refund.id,
          studentId: student.id,
          action: FinanceLogAction.CREATED,
          description: describeRefundCreated({
            studentName: studentName(student),
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
            lessonsCount: refund.lessonsCount,
            method: refund.method,
            refundedOn: dto.refundedOn,
            paidOn: toDay(payment.paidAt),
          }),
          actorUserId: session.user.id,
        },
      });

      return tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        include: paymentInclude,
      });
    });

    return toPaymentResponse(updated);
  }

  /** Отменяет ошибочный возврат: занятия возвращаются в тот же пакет. */
  async cancelRefund(
    session: OrganizationSession,
    paymentId: string,
    refundId: string,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const { student, paidAt } = await this.findPayment(
      organizationId,
      paymentId,
    );
    const refund = await this.prisma.paymentRefund.findFirst({
      where: { id: refundId, paymentId, organizationId },
    });

    if (!refund) {
      throw new NotFoundException('Refund not found');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [toDay(refund.refundedAt)]);
      await lockStudent(tx, student.id);

      const { count } = await tx.paymentRefund.updateMany({
        where: { id: refundId, status: RefundStatus.COMPLETED },
        data: { status: RefundStatus.CANCELED },
      });

      if (count === 0) {
        throw new ConflictException('Refund is already canceled');
      }

      await tx.studentSubscription.update({
        where: { id: refund.subscriptionId },
        data: {
          lessonsLeft: { increment: refund.lessonsCount },
          status: SubscriptionStatus.ACTIVE,
        },
      });

      await tx.subscriptionUsage.create({
        data: {
          organizationId,
          subscriptionId: refund.subscriptionId,
          studentId: student.id,
          type: SubscriptionUsageType.ADJUSTMENT,
          lessonsDelta: refund.lessonsCount,
          comment: 'Отмена возврата',
          createdByUserId: session.user.id,
        },
      });

      // После возврата занятия могли проводиться в долг
      await settleLessonDebts(tx, {
        organizationId,
        studentId: student.id,
        subscriptionId: refund.subscriptionId,
        userId: session.user.id,
      });

      await tx.financeLog.create({
        data: {
          organizationId,
          entityType: FinanceLogEntity.REFUND,
          entityId: refund.id,
          studentId: student.id,
          action: FinanceLogAction.CANCELED,
          description: describeRefundCanceled({
            studentName: studentName(student),
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
            lessonsCount: refund.lessonsCount,
            method: refund.method,
            refundedOn: toDay(refund.refundedAt),
            paidOn: toDay(paidAt),
          }),
          actorUserId: session.user.id,
        },
      });

      return tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        include: paymentInclude,
      });
    });

    return toPaymentResponse(updated);
  }

  private async findPayment(organizationId: string, id: string) {
    const payment = await this.prisma.payment.findFirst({
      where: { id, organizationId },
      select: {
        paidAt: true,
        student: { select: { id: true, firstName: true, lastName: true } },
      },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    return payment;
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
