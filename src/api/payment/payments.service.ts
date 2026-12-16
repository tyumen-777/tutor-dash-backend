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
  StudentStatus,
  SubscriptionStatus,
  SubscriptionUsageType,
} from '../../generated/prisma/enums.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import {
  describeCanceled,
  describeCreated,
  diffPayment,
  type PaymentChanges,
  toJson,
} from '../finance-log/payment-log.js';
import { lockStudent, settleLessonDebts } from '../shared/lesson-debt.js';
import { assertPeriodsOpen } from '../shared/period-lock.js';
import type { CreatePaymentDto } from './dto/create-payment.dto.js';
import type { ListPaymentsQueryDto } from './dto/list-payments-query.dto.js';
import type {
  PaymentListResponseDto,
  PaymentResponseDto,
} from './dto/payment-response.dto.js';
import type { UpdatePaymentDto } from './dto/update-payment.dto.js';
import {
  paymentInclude,
  type PaymentWithRelations,
  toDay,
  toNoonUtc,
  toPaymentResponse,
  toPaymentSnapshot,
} from './payment-mapper.js';

type OrganizationSession = {
  user: { id: string };
  session: { activeOrganizationId?: string | null };
};

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  async listPayments(
    session: OrganizationSession,
    query: ListPaymentsQueryDto,
  ): Promise<PaymentListResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const where: Prisma.PaymentWhereInput = { organizationId };
    const period =
      query.from || query.to
        ? {
            gte: query.from
              ? new Date(`${query.from}T00:00:00.000Z`)
              : undefined,
            lte: query.to ? new Date(`${query.to}T23:59:59.999Z`) : undefined,
          }
        : undefined;
    // Возвраты относятся к периоду по своей дате, а не по дате оплаты
    const refundsWhere: Prisma.PaymentRefundWhereInput = {
      organizationId,
      status: RefundStatus.COMPLETED,
      refundedAt: period,
      studentId: query.studentId,
      method: query.method,
    };

    if (query.hasRefunds) {
      where.refunds = {
        some: {
          status: RefundStatus.COMPLETED,
          refundedAt: period,
          method: query.method,
        },
      };
    } else {
      where.paidAt = period;
      where.method = query.method;
    }

    if (query.studentId) {
      where.studentId = query.studentId;
    }

    if (query.status) {
      where.status = query.status;
    }

    // Итоги считаются только по проведённым оплатам
    const completedWhere: Prisma.PaymentWhereInput = {
      AND: [where, { status: PaymentStatus.COMPLETED }],
    };

    const [payments, total, amountSummary, lessonsSummary, refundSummary] =
      await this.prisma.$transaction([
        this.prisma.payment.findMany({
          where,
          orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          take: query.limit,
          skip: query.offset,
          include: paymentInclude,
        }),
        this.prisma.payment.count({ where }),
        this.prisma.payment.aggregate({
          where: completedWhere,
          _sum: { amount: true },
          _count: { _all: true },
        }),
        this.prisma.studentSubscription.aggregate({
          where: { organizationId, payments: { some: completedWhere } },
          _sum: { lessonsTotal: true },
        }),
        this.prisma.paymentRefund.aggregate({
          where: refundsWhere,
          _sum: { amount: true },
        }),
      ]);
    const zero = new Prisma.Decimal(0);
    const totalAmount = amountSummary._sum.amount ?? zero;
    // У отменённых оплат возвратов не бывает
    const refundedAmount =
      query.status === PaymentStatus.CANCELED
        ? zero
        : (refundSummary._sum.amount ?? zero);

    return {
      items: payments.map((payment) => toPaymentResponse(payment)),
      total,
      limit: query.limit,
      offset: query.offset,
      summary: {
        totalAmount: totalAmount.toFixed(2),
        refundedAmount: refundedAmount.toFixed(2),
        netAmount: totalAmount.minus(refundedAmount).toFixed(2),
        paymentsCount: amountSummary._count._all,
        lessonsCount: lessonsSummary._sum.lessonsTotal ?? 0,
      },
    };
  }

  async getPayment(
    session: OrganizationSession,
    id: string,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const payment = await this.findPayment(organizationId, id);

    return toPaymentResponse(payment);
  }

  async createPayment(
    session: OrganizationSession,
    dto: CreatePaymentDto,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const organization = await this.prisma.organization.findUniqueOrThrow({
      where: { id: organizationId },
      select: { currency: true, timezone: true },
    });

    this.assertNotInFuture(dto.paidOn, organization.timezone);

    const student = await this.prisma.student.findFirst({
      where: { id: dto.studentId, organizationId },
      select: { id: true, status: true },
    });

    if (!student) {
      throw new BadRequestException('Student not found');
    }

    // Сначала ученика нужно вернуть из архива
    if (student.status === StudentStatus.ARCHIVED) {
      throw new BadRequestException('Student is archived');
    }

    const amount = dto.amount.toFixed(2);

    const payment = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [dto.paidOn]);
      await lockStudent(tx, dto.studentId);

      const subscription = await tx.studentSubscription.create({
        data: {
          organizationId,
          studentId: dto.studentId,
          name: this.packageName(dto.lessonsCount),
          lessonsTotal: dto.lessonsCount,
          lessonsLeft: dto.lessonsCount,
          lessonDuration: dto.lessonDuration ?? null,
          price: amount,
          purchasedOn: this.parseDate(dto.paidOn),
        },
      });

      // Начисление пакета — первая запись журнала, чтобы сумма lessonsDelta
      // совпадала с остатком
      await tx.subscriptionUsage.create({
        data: {
          organizationId,
          subscriptionId: subscription.id,
          studentId: dto.studentId,
          type: SubscriptionUsageType.ADJUSTMENT,
          lessonsDelta: dto.lessonsCount,
          comment: 'Оплата',
          createdByUserId: session.user.id,
        },
      });

      // Занятия, проведённые в долг, списываются с нового пакета сегодняшним
      // числом — выручка за них попадает в текущий месяц
      await settleLessonDebts(tx, {
        organizationId,
        studentId: dto.studentId,
        subscriptionId: subscription.id,
        userId: session.user.id,
      });

      const created = await tx.payment.create({
        data: {
          organizationId,
          studentId: dto.studentId,
          subscriptionId: subscription.id,
          amount,
          currency: organization.currency,
          method: dto.method,
          paidAt: toNoonUtc(dto.paidOn),
          comment: dto.comment ?? null,
          createdByUserId: session.user.id,
        },
        include: paymentInclude,
      });

      await this.writeLog(tx, session, created, {
        action: FinanceLogAction.CREATED,
        description: describeCreated(toPaymentSnapshot(created)),
      });

      return created;
    });

    return toPaymentResponse(payment);
  }

  async updatePayment(
    session: OrganizationSession,
    id: string,
    dto: UpdatePaymentDto,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const payment = await this.findPayment(organizationId, id);

    if (payment.status !== PaymentStatus.COMPLETED) {
      throw new ConflictException('Only completed payments can be edited');
    }

    if (dto.paidOn) {
      const organization = await this.prisma.organization.findUniqueOrThrow({
        where: { id: organizationId },
        select: { timezone: true },
      });

      this.assertNotInFuture(dto.paidOn, organization.timezone);
    }

    const paidOn = toDay(payment.paidAt);
    // В закрытом месяце можно поправить только комментарий
    const changesPackage =
      (dto.amount !== undefined && !payment.amount.equals(dto.amount)) ||
      (dto.lessonsCount !== undefined &&
        dto.lessonsCount !== payment.subscription?.lessonsTotal) ||
      (dto.paidOn !== undefined && dto.paidOn !== paidOn);
    const changesMoney =
      changesPackage ||
      (dto.method !== undefined && dto.method !== payment.method);

    const { subscription } = payment;

    if (
      (dto.lessonsCount !== undefined || dto.lessonDuration !== undefined) &&
      !subscription
    ) {
      throw new ConflictException('Payment is not linked to a lesson package');
    }

    const amount = dto.amount?.toFixed(2);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (changesMoney) {
        await assertPeriodsOpen(tx, organizationId, [
          paidOn,
          dto.paidOn ?? paidOn,
        ]);
      }

      // Ученик блокируется раньше оплаты — в том же порядке, что при отмене
      // и возврате, иначе встречные блокировки дают дедлок
      await lockStudent(tx, payment.student.id);

      // Сумма возврата посчитана по цене занятия и дате этой оплаты
      if (changesPackage) {
        await this.assertNoRefunds(tx, id);
      }

      // Условное обновление блокирует строку оплаты до конца транзакции:
      // параллельная отмена дождётся нас или, наоборот, мы получим count = 0
      const { count } = await tx.payment.updateMany({
        where: { id, organizationId, status: PaymentStatus.COMPLETED },
        data: {
          amount,
          method: dto.method,
          paidAt: dto.paidOn ? toNoonUtc(dto.paidOn) : undefined,
          comment: dto.comment === undefined ? undefined : dto.comment || null,
        },
      });

      if (count === 0) {
        throw new ConflictException('Only completed payments can be edited');
      }

      if (subscription) {
        if (dto.lessonsCount !== undefined) {
          await this.changePackageSize(
            tx,
            organizationId,
            subscription.id,
            dto.lessonsCount,
            session.user.id,
          );
          // Если пакет увеличили, добавленные занятия гасят долги
          await settleLessonDebts(tx, {
            organizationId,
            studentId: payment.student.id,
            subscriptionId: subscription.id,
            userId: session.user.id,
          });
        }

        const data: Prisma.StudentSubscriptionUpdateInput = {};

        if (amount !== undefined) {
          data.price = amount;
        }

        if (dto.paidOn) {
          data.purchasedOn = this.parseDate(dto.paidOn);
        }

        // Длительность справочная: меняется и в закрытом месяце
        if (dto.lessonDuration !== undefined) {
          data.lessonDuration = dto.lessonDuration;
        }

        if (Object.keys(data).length > 0) {
          await tx.studentSubscription.update({
            where: { id: subscription.id },
            data,
          });
        }
      }

      const fresh = await tx.payment.findUniqueOrThrow({
        where: { id },
        include: paymentInclude,
      });
      const diff = diffPayment(
        toPaymentSnapshot(payment),
        toPaymentSnapshot(fresh),
      );

      if (diff) {
        await this.writeLog(tx, session, fresh, {
          action: FinanceLogAction.UPDATED,
          description: diff.description,
          changes: diff.changes,
        });
      }

      return fresh;
    });

    return toPaymentResponse(updated);
  }

  async cancelPayment(
    session: OrganizationSession,
    id: string,
  ): Promise<PaymentResponseDto> {
    const organizationId = this.getOrganizationId(session);
    const payment = await this.findPayment(organizationId, id);

    if (payment.status !== PaymentStatus.COMPLETED) {
      throw new ConflictException('Payment is already canceled');
    }

    const { subscription } = payment;

    if (payment.refunds.length > 0) {
      throw this.hasRefundsException();
    }

    if (subscription && subscription.lessonsLeft < subscription.lessonsTotal) {
      throw this.packageUsedException();
    }

    const canceled = await this.prisma.$transaction(async (tx) => {
      await assertPeriodsOpen(tx, organizationId, [toDay(payment.paidAt)]);
      // Ученик блокируется раньше пакета — в том же порядке, что при
      // проведении занятия, иначе встречные блокировки дают дедлок
      await lockStudent(tx, payment.student.id);
      await this.assertNoRefunds(tx, id);

      const { count } = await tx.payment.updateMany({
        where: { id, organizationId, status: PaymentStatus.COMPLETED },
        data: { status: PaymentStatus.CANCELED },
      });

      if (count === 0) {
        throw new ConflictException('Payment is already canceled');
      }

      if (subscription) {
        // Размер пакета меняется только через оплату, а она уже заблокирована
        const { lessonsTotal } = await tx.studentSubscription.findUniqueOrThrow(
          { where: { id: subscription.id }, select: { lessonsTotal: true } },
        );

        // Условие по остатку не даст аннулировать пакет, если занятие
        // успели списать после проверки выше
        const { count: canceledPackages } =
          await tx.studentSubscription.updateMany({
            where: {
              id: subscription.id,
              status: { not: SubscriptionStatus.CANCELED },
              lessonsLeft: lessonsTotal,
            },
            data: { status: SubscriptionStatus.CANCELED, lessonsLeft: 0 },
          });

        if (canceledPackages === 0) {
          throw this.packageUsedException();
        }

        if (lessonsTotal > 0) {
          await tx.subscriptionUsage.create({
            data: {
              organizationId,
              subscriptionId: subscription.id,
              studentId: payment.student.id,
              type: SubscriptionUsageType.ADJUSTMENT,
              lessonsDelta: -lessonsTotal,
              comment: 'Отмена оплаты',
              createdByUserId: session.user.id,
            },
          });
        }
      }

      await this.writeLog(tx, session, payment, {
        action: FinanceLogAction.CANCELED,
        description: describeCanceled(toPaymentSnapshot(payment)),
      });

      return tx.payment.findUniqueOrThrow({
        where: { id },
        include: paymentInclude,
      });
    });

    return toPaymentResponse(canceled);
  }

  /**
   * Меняет количество занятий в пакете на разницу (дельту), а не перезаписывает
   * остаток: так не теряются списания, которые прошли параллельно.
   * Каждое изменение пишется в журнал SubscriptionUsage как ADJUSTMENT.
   */
  private async changePackageSize(
    tx: Prisma.TransactionClient,
    organizationId: string,
    subscriptionId: string,
    lessonsCount: number,
    userId: string,
  ): Promise<void> {
    const current = await tx.studentSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { studentId: true, lessonsTotal: true },
    });
    const delta = lessonsCount - current.lessonsTotal;

    if (delta === 0) {
      return;
    }

    // Новый остаток = lessonsLeft + delta ≥ 0, то есть занятий не меньше,
    // чем уже списано. Postgres перепроверит условие по свежей строке,
    // если её параллельно изменило списание занятия.
    const { count } = await tx.studentSubscription.updateMany({
      where: {
        id: subscriptionId,
        status: { not: SubscriptionStatus.CANCELED },
        lessonsTotal: current.lessonsTotal,
        lessonsLeft: { gte: -delta },
      },
      data: {
        name: this.packageName(lessonsCount),
        lessonsTotal: lessonsCount,
        lessonsLeft: { increment: delta },
      },
    });

    if (count === 0) {
      const fresh = await tx.studentSubscription.findUniqueOrThrow({
        where: { id: subscriptionId },
        select: { lessonsTotal: true, lessonsLeft: true },
      });
      const used = fresh.lessonsTotal - fresh.lessonsLeft;

      throw new ConflictException(
        `Package already has ${used} used lessons; lessonsCount cannot be lower`,
      );
    }

    await tx.studentSubscription.updateMany({
      where: { id: subscriptionId, lessonsLeft: 0 },
      data: { status: SubscriptionStatus.EXHAUSTED },
    });
    await tx.studentSubscription.updateMany({
      where: { id: subscriptionId, lessonsLeft: { gt: 0 } },
      data: { status: SubscriptionStatus.ACTIVE },
    });

    await tx.subscriptionUsage.create({
      data: {
        organizationId,
        subscriptionId,
        studentId: current.studentId,
        type: SubscriptionUsageType.ADJUSTMENT,
        lessonsDelta: delta,
        comment: `Изменение оплаты: ${current.lessonsTotal} → ${lessonsCount} зан.`,
        createdByUserId: userId,
      },
    });
  }

  private async writeLog(
    tx: Prisma.TransactionClient,
    session: OrganizationSession,
    payment: PaymentWithRelations,
    entry: {
      action: FinanceLogAction;
      description: string;
      changes?: PaymentChanges;
    },
  ): Promise<void> {
    await tx.financeLog.create({
      data: {
        organizationId: this.getOrganizationId(session),
        entityType: FinanceLogEntity.PAYMENT,
        entityId: payment.id,
        studentId: payment.student.id,
        action: entry.action,
        description: entry.description,
        changes: entry.changes ? toJson(entry.changes) : undefined,
        actorUserId: session.user.id,
      },
    });
  }

  /** Вызывающий код держит lockStudent: новый возврат не появится. */
  private async assertNoRefunds(
    tx: Prisma.TransactionClient,
    paymentId: string,
  ): Promise<void> {
    const refund = await tx.paymentRefund.findFirst({
      where: { paymentId, status: RefundStatus.COMPLETED },
      select: { id: true },
    });

    if (refund) {
      throw this.hasRefundsException();
    }
  }

  private hasRefundsException(): ConflictException {
    return new ConflictException(
      'Payment has refunds; cancel them before changing or canceling it',
    );
  }

  private packageUsedException(): ConflictException {
    return new ConflictException(
      'Lessons from this package have already been used; the payment cannot be canceled',
    );
  }

  private async findPayment(
    organizationId: string,
    id: string,
  ): Promise<PaymentWithRelations> {
    const payment = await this.prisma.payment.findFirst({
      where: { id, organizationId },
      include: paymentInclude,
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    return payment;
  }

  private assertNotInFuture(paidOn: string, timezone: string): void {
    if (paidOn > this.schoolToday(timezone)) {
      throw new BadRequestException('paidOn cannot be in the future');
    }
  }

  private schoolToday(timezone: string): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }

  private packageName(lessonsCount: number): string {
    return `Пакет: ${lessonsCount} зан.`;
  }

  private parseDate(date: string): Date {
    return new Date(`${date}T00:00:00.000Z`);
  }

  private getOrganizationId(session: OrganizationSession): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }
}
