import { Module } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { EmailSender } from '../../src/api/email/email-sender.js';
import {
  EmailSendError,
  type OutgoingEmail,
  type PostboxClient,
} from '../../src/api/email/postbox-client.js';
import { NotificationSender } from '../../src/api/telegram/notification-sender.js';
import {
  type TelegramApi,
  TelegramApiError,
} from '../../src/api/telegram/telegram-api.js';
import type { Env } from '../../src/config/index.js';
import { MetricsService } from '../../src/infra/metrics/metrics.service.js';
import { PrismaService } from '../../src/infra/prisma/prisma.service.js';
import { createSchool, useDatabase } from './harness.js';

// Заведомо раньше NOW: сообщения уже пора отправлять
const QUEUED_AT = new Date('2026-01-01T00:00:00.000Z');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));

  return { promise, resolve };
}

describe('Очередь Telegram (реальная база)', () => {
  const { prisma } = useDatabase();
  const sendMessage =
    vi.fn<(chatId: bigint | number, text: string) => Promise<void>>();

  beforeEach(() => {
    sendMessage.mockReset();
    sendMessage.mockResolvedValue(undefined);
  });

  function createSender(client: PrismaService = prisma) {
    return new NotificationSender(
      client,
      { isEnabled: true, sendMessage } as unknown as TelegramApi,
      new MetricsService(),
    );
  }

  async function enqueue(count: number, attempts = 0) {
    const { organization } = await createSchool(prisma);

    await prisma.notification.createMany({
      data: Array.from({ length: count }, (_, i) => ({
        organizationId: organization.id,
        chatId: BigInt(i + 1),
        type: 'LOW_BALANCE' as const,
        text: `m${i + 1}`,
        attempts,
        sendAt: new Date(QUEUED_AT.getTime() + i),
      })),
    });
  }

  async function queue() {
    const rows = await prisma.notification.findMany({
      orderBy: { chatId: 'asc' },
      select: { text: true, status: true, attempts: true },
    });

    return rows.map((row) => `${row.text} ${row.status} ${row.attempts}`);
  }

  const sentTexts = () => sendMessage.mock.calls.map(([, text]) => text);

  it('отметка об отправке сохраняется сразу, не дожидаясь остальных', async () => {
    await enqueue(2);
    const started = deferred();
    const finish = deferred();
    sendMessage.mockResolvedValueOnce(undefined);
    sendMessage.mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    });

    const tick = createSender().tick();
    await started.promise;

    expect(await queue()).toEqual(['m1 SENT 1', 'm2 PENDING 1']);

    finish.resolve();
    await tick;
    expect(await queue()).toEqual(['m1 SENT 1', 'm2 SENT 1']);
  });

  it('несколько инстансов не отправляют одно сообщение дважды', async () => {
    await enqueue(10);

    await Promise.all([createSender().tick(), createSender().tick()]);

    expect(sentTexts()).toHaveLength(10);
    expect(new Set(sentTexts()).size).toBe(10);
  });

  it('остановка приложения: текущее сообщение сохраняется, остальные уходят после запуска', async () => {
    await enqueue(3);
    const started = deferred();
    const finish = deferred();
    sendMessage.mockImplementationOnce(() => {
      started.resolve();
      return finish.promise;
    });

    // Настоящий порядок остановки Nest: база должна отключиться последней
    const ownPrisma = new PrismaService();
    const sender = createSender(ownPrisma);

    class PrismaTestModule {}
    Module({ providers: [{ provide: PrismaService, useValue: ownPrisma }] })(
      PrismaTestModule,
    );
    class SenderTestModule {}
    Module({
      imports: [PrismaTestModule],
      providers: [{ provide: NotificationSender, useValue: sender }],
    })(SenderTestModule);

    const app = await NestFactory.createApplicationContext(SenderTestModule, {
      logger: false,
    });
    const tick = sender.tick();
    await started.promise;
    const closing = app.close();
    finish.resolve();
    await Promise.all([closing, tick]);

    expect(await queue()).toEqual([
      'm1 SENT 1',
      'm2 PENDING 0',
      'm3 PENDING 0',
    ]);

    await createSender().tick();
    expect(sentTexts()).toEqual(['m1', 'm2', 'm3']);
  });

  it('результат не сохранился: попытка засчитана, сразу сообщение не повторяется', async () => {
    await enqueue(1);
    const save = vi
      .spyOn(prisma.notification, 'updateMany')
      .mockRejectedValueOnce(new Error('connection lost'));

    await createSender().tick();
    save.mockRestore();
    await createSender().tick();

    expect(sentTexts()).toEqual(['m1']);
    expect(await queue()).toEqual(['m1 PENDING 1']);
  });

  it('после исчерпания попыток сообщение больше не отправляется', async () => {
    await enqueue(1, 5);

    await createSender().tick();

    expect(sendMessage).not.toHaveBeenCalled();
    expect(await queue()).toEqual(['m1 FAILED 5']);
  });

  it('ошибка — повтор позже, на пятой попытке — FAILED', async () => {
    await enqueue(1, 3);
    sendMessage.mockRejectedValue(new Error('fetch failed'));

    await createSender().tick();
    expect(await queue()).toEqual(['m1 PENDING 4']);

    await prisma.notification.updateMany({ data: { sendAt: QUEUED_AT } });
    await createSender().tick();
    expect(await queue()).toEqual(['m1 FAILED 5']);
  });

  it('429 не считается попыткой, 403 сразу завершает отправку', async () => {
    await enqueue(2);
    sendMessage
      .mockRejectedValueOnce(
        new TelegramApiError('sendMessage', 429, 'Too Many Requests', 3600),
      )
      .mockRejectedValueOnce(
        new TelegramApiError('sendMessage', 403, 'Forbidden'),
      );

    await createSender().tick();

    expect(await queue()).toEqual(['m1 PENDING 0', 'm2 FAILED 1']);
  });
});

describe('Очередь писем (реальная база)', () => {
  const { prisma } = useDatabase();
  const send = vi.fn<(email: OutgoingEmail) => Promise<string>>();

  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue('postbox-message-id');
  });

  function createSender() {
    return new EmailSender(
      prisma,
      { isEnabled: true, send } as unknown as PostboxClient,
      { get: () => 'https://edudash.test' } as unknown as ConfigService<
        Env,
        true
      >,
      new MetricsService(),
    );
  }

  async function enqueue(count: number) {
    const { organization, user } = await createSchool(prisma);

    for (let i = 1; i <= count; i += 1) {
      await prisma.invitation.create({
        data: {
          id: `inv-${i}`,
          organizationId: organization.id,
          inviterId: user.id,
          email: `user${i}@example.test`,
          role: 'admin',
          status: 'pending',
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
          emails: {
            create: {
              organizationId: organization.id,
              type: 'INVITATION',
              to: `user${i}@example.test`,
              sendAt: new Date(QUEUED_AT.getTime() + i),
            },
          },
        },
      });
    }
  }

  async function queue() {
    const rows = await prisma.emailMessage.findMany({
      orderBy: { to: 'asc' },
      select: { status: true, attempts: true },
    });

    return rows.map((row) => `${row.status} ${row.attempts}`);
  }

  it('остановка: отправленное письмо сохраняется и не уходит второй раз', async () => {
    await enqueue(2);
    const started = deferred();
    const finish = deferred();
    send.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return 'postbox-message-id';
    });
    const sender = createSender();

    void sender.tick();
    await started.promise;
    const stopped = sender.onModuleDestroy();
    finish.resolve();
    await stopped;

    expect(await queue()).toEqual(['SENT 1', 'PENDING 0']);

    await createSender().tick();
    expect(send.mock.calls.map(([email]) => email.to)).toEqual([
      'user1@example.test',
      'user2@example.test',
    ]);
    expect(await queue()).toEqual(['SENT 1', 'SENT 1']);
  });

  it('письмо, отменённое во время неудачной отправки, не возвращается в очередь', async () => {
    await enqueue(1);
    send.mockImplementationOnce(async () => {
      await prisma.emailMessage.updateMany({ data: { status: 'CANCELED' } });
      throw new EmailSendError('503', false);
    });

    await createSender().tick();

    expect(await queue()).toEqual(['CANCELED 1']);
  });
});
