import { HttpException, HttpStatus } from '@nestjs/common';

import type { Prisma } from '../../generated/prisma/client.js';
import { EmailStatus, EmailType } from '../../generated/prisma/enums.js';
import type { EmailDeliveryDto } from './dto/email-delivery.dto.js';

type Tx = Prisma.TransactionClient;

// Повторная отправка одного приглашения: не чаще раза в минуту и 5 раз в сутки
export const RESEND_INTERVAL_MS = 60_000;
export const RESEND_DAILY_LIMIT = 5;

// Последнее письмо по приглашению: для include/select в запросах приглашений
export const LATEST_EMAIL_SELECT = {
  orderBy: { createdAt: 'desc' },
  take: 1,
  select: { status: true, sentAt: true },
} satisfies Prisma.invitation$emailsArgs;

export function toEmailDelivery(
  emails: { status: EmailStatus; sentAt: Date | null }[],
): EmailDeliveryDto {
  const [email] = emails;

  return email
    ? { status: email.status, sentAt: email.sentAt?.toISOString() ?? null }
    : null;
}

/**
 * Ставит письмо-приглашение в очередь. Вызывается в транзакции, создающей
 * приглашение: письмо уйдёт, только если приглашение сохранилось.
 */
export async function enqueueInvitationEmail(
  tx: Tx,
  invitation: { id: string; organizationId: string; email: string },
): Promise<void> {
  // Время приложения, а не базы: по нему считаются лимиты повторов
  const now = new Date();

  await tx.emailMessage.create({
    data: {
      createdAt: now,
      sendAt: now,
      organizationId: invitation.organizationId,
      invitationId: invitation.id,
      type: EmailType.INVITATION,
      to: invitation.email,
    },
  });
}

/**
 * Отменяет ещё не отправленные письма по приглашениям.
 */
export async function cancelInvitationEmails(
  tx: Tx,
  where: Prisma.invitationWhereInput,
): Promise<void> {
  await tx.emailMessage.updateMany({
    where: { status: EmailStatus.PENDING, invitation: where },
    data: { status: EmailStatus.CANCELED },
  });
}

/**
 * Повторная отправка приглашения: заменяет письмо, ещё ждущее в очереди.
 */
export async function resendInvitationEmail(
  tx: Tx,
  invitation: { id: string; organizationId: string; email: string },
  now = new Date(),
): Promise<void> {
  // Параллельные повторы одного приглашения проходят проверку лимита по очереди
  await tx.$queryRaw`SELECT 1 FROM "invitation" WHERE "id" = ${invitation.id} FOR UPDATE`;

  const recent = await tx.emailMessage.findMany({
    where: {
      invitationId: invitation.id,
      createdAt: { gt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
    },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });

  if (
    recent.length >= RESEND_DAILY_LIMIT ||
    (recent[0] &&
      now.getTime() - recent[0].createdAt.getTime() < RESEND_INTERVAL_MS)
  ) {
    throw new HttpException('Too many emails', HttpStatus.TOO_MANY_REQUESTS);
  }

  await cancelInvitationEmails(tx, { id: invitation.id });
  await enqueueInvitationEmail(tx, invitation);
}
