import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../../config/index.js';
import { MetricsService } from '../../infra/metrics/metrics.service.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { EmailSender } from './email-sender.js';
import {
  EmailSendError,
  type PostboxClient,
  toEmailSendError,
} from './postbox-client.js';

const pending = {
  id: 'email-1',
  type: 'INVITATION',
  invitationId: 'inv-1',
  userId: null,
  secret: null,
  to: 'anna@example.com',
  // Попытку засчитывает сам запрос, который забирает письмо
  attempts: 1,
};

function invitation(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inv-1',
    role: 'admin',
    status: 'pending',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    organization: { name: 'Школа', timezone: 'Europe/Moscow' },
    inviter: { name: 'Иван' },
    teacher: null,
    ...overrides,
  };
}

function setup(
  send: PostboxClient['send'],
  found: ReturnType<typeof invitation> | null = invitation(),
) {
  const update = vi.fn();
  const prisma = {
    $queryRaw: vi.fn().mockResolvedValueOnce([pending]).mockResolvedValue([]),
    invitation: { findUnique: vi.fn().mockResolvedValue(found) },
    emailMessage: { updateMany: update },
  } as unknown as PrismaService;
  const postbox = { isEnabled: true, send } as unknown as PostboxClient;
  const config = {
    get: () => 'https://edudash.org/',
  } as unknown as ConfigService<Env, true>;

  const metrics = new MetricsService();

  return {
    sender: new EmailSender(prisma, postbox, config, metrics),
    update,
    metrics,
  };
}

describe('EmailSender', () => {
  it('считает отправку и ошибку в метриках', async () => {
    const ok = setup(vi.fn().mockResolvedValue('msg-1'));
    await ok.sender.tick();

    expect(await ok.metrics.registry.metrics()).toContain(
      'outbox_send_total{queue="email",type="INVITATION",result="sent"} 1',
    );

    const failing = setup(
      vi.fn().mockRejectedValue(new EmailSendError('denied', true)),
    );
    await failing.sender.tick();

    expect(await failing.metrics.registry.metrics()).toContain(
      'outbox_send_total{queue="email",type="INVITATION",result="failed"} 1',
    );
  });

  it('заводит счётчики неудач с нуля при запуске', async () => {
    const { sender, metrics } = setup(vi.fn());

    sender.onApplicationBootstrap();
    await sender.onModuleDestroy();

    const text = await metrics.registry.metrics();

    for (const type of ['INVITATION', 'PASSWORD_RESET']) {
      expect(text).toContain(
        `outbox_send_total{queue="email",type="${type}",result="failed"} 0`,
      );
    }
  });

  it('отправляет письмо со ссылкой на приглашение', async () => {
    const send = vi.fn().mockResolvedValue('msg-1');
    const { sender, update } = setup(send);

    await sender.tick();

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'anna@example.com',
        text: expect.stringContaining('https://edudash.org/invite/inv-1'),
      }),
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: 'email-1' },
      data: expect.objectContaining({
        status: 'SENT',
        providerMessageId: 'msg-1',
      }),
    });
  });

  it('временная ошибка оставляет письмо в очереди', async () => {
    const { sender, update } = setup(
      vi.fn().mockRejectedValue(new EmailSendError('503', false)),
    );

    await sender.tick();

    expect(update).toHaveBeenCalledWith({
      where: { id: 'email-1', status: 'PENDING' },
      data: expect.objectContaining({ status: 'PENDING' }),
    });
  });

  it('постоянная ошибка сразу помечает письмо неотправленным', async () => {
    const { sender, update } = setup(
      vi.fn().mockRejectedValue(new EmailSendError('rejected', true)),
    );

    await sender.tick();

    expect(update).toHaveBeenCalledWith({
      where: { id: 'email-1', status: 'PENDING' },
      data: expect.objectContaining({ status: 'FAILED' }),
    });
  });

  it('не отправляет письмо по отозванному приглашению', async () => {
    const send = vi.fn();
    const { sender, update } = setup(send, invitation({ status: 'canceled' }));

    await sender.tick();

    expect(send).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'email-1', status: 'PENDING' },
      data: { status: 'CANCELED', secret: null },
    });
  });
});

describe('toEmailSendError', () => {
  function sdkError(name: string, status: number) {
    return Object.assign(new Error('boom'), {
      name,
      $metadata: { httpStatusCode: status },
    });
  }

  it('400 — постоянная ошибка, лимиты и 5xx — временные', () => {
    expect(toEmailSendError(sdkError('MessageRejected', 400)).permanent).toBe(
      true,
    );
    expect(
      toEmailSendError(sdkError('TooManyRequestsException', 400)).permanent,
    ).toBe(false);
    expect(toEmailSendError(sdkError('InternalError', 500)).permanent).toBe(
      false,
    );
    expect(toEmailSendError(new Error('socket hang up')).permanent).toBe(false);
  });
});
