import type { ConfigService } from '@nestjs/config';
import { hashPassword, verifyPassword } from 'better-auth/crypto';

import { EmailSender } from '../../src/api/email/email-sender.js';
import type {
  OutgoingEmail,
  PostboxClient,
} from '../../src/api/email/postbox-client.js';
import { PasswordResetService } from '../../src/api/password-reset/password-reset.service.js';
import type { Env } from '../../src/config/index.js';
import { MetricsService } from '../../src/infra/metrics/metrics.service.js';
import { createSchool, useDatabase } from './harness.js';

const MINUTE = 60 * 1000;

describe('Сброс пароля (реальная база)', () => {
  const { prisma } = useDatabase();
  const passwordReset = new PasswordResetService(prisma);
  const send = vi.fn<(email: OutgoingEmail) => Promise<string>>();
  const sender = new EmailSender(
    prisma,
    { isEnabled: true, send } as unknown as PostboxClient,
    { get: () => 'https://edudash.test' } as unknown as ConfigService<
      Env,
      true
    >,
    new MetricsService(),
  );

  beforeEach(() => {
    send.mockReset();
    send.mockResolvedValue('postbox-message-id');
  });

  async function createUserWithPassword() {
    const { user } = await createSchool(prisma);
    const now = new Date();

    await prisma.account.create({
      data: {
        id: `account-${user.id}`,
        accountId: user.id,
        providerId: 'credential',
        userId: user.id,
        password: await hashPassword('old-password'),
        createdAt: now,
        updatedAt: now,
      },
    });
    await prisma.session.create({
      data: {
        id: `session-${user.id}`,
        token: `token-${user.id}`,
        userId: user.id,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * MINUTE),
        createdAt: now,
        updatedAt: now,
      },
    });

    return user;
  }

  async function sendAndExtractToken(): Promise<string> {
    await sender.tick();
    const email = send.mock.calls.at(-1)![0];
    const match = /reset-password#([\w-]+)/.exec(email.text);

    return match![1];
  }

  it('ссылка из письма задаёт новый пароль и завершает все сессии', async () => {
    const user = await createUserWithPassword();

    await passwordReset.request({ email: user.email });
    const token = await sendAndExtractToken();

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: user.email,
        subject: 'Восстановление пароля в EduDash',
      }),
    );
    // После отправки секрет стирается из очереди
    expect(
      await prisma.emailMessage.findFirstOrThrow({
        where: { userId: user.id },
        select: { status: true, secret: true },
      }),
    ).toEqual({ status: 'SENT', secret: null });

    await passwordReset.confirm({ token, password: 'new-password' });

    const account = await prisma.account.findFirstOrThrow({
      where: { userId: user.id },
    });
    expect(
      await verifyPassword({
        hash: account.password!,
        password: 'new-password',
      }),
    ).toBe(true);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
        .emailVerified,
    ).toBe(true);

    await expect(
      passwordReset.confirm({ token, password: 'another-password' }),
    ).rejects.toThrow('Invalid or expired reset link');
  });

  it('на неизвестный адрес ничего не отправляется', async () => {
    await passwordReset.request({ email: 'nobody@example.test' });

    expect(await prisma.emailMessage.count()).toBe(0);
    expect(await prisma.passwordResetToken.count()).toBe(0);
  });

  it('новый запрос отменяет прежнюю ссылку; не чаще раза в минуту', async () => {
    const user = await createUserWithPassword();

    await passwordReset.request({ email: user.email });
    const first = await sendAndExtractToken();

    // Повтор в ту же минуту молча игнорируется
    await passwordReset.request({ email: user.email });
    expect(await prisma.passwordResetToken.count()).toBe(1);

    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await passwordReset.request({ email: user.email });
    const second = await sendAndExtractToken();

    await expect(
      passwordReset.confirm({ token: first, password: 'new-password' }),
    ).rejects.toThrow('Invalid or expired reset link');
    await passwordReset.confirm({ token: second, password: 'new-password' });
  });

  it('истёкшая ссылка не работает, неотправленное письмо отменяется', async () => {
    const user = await createUserWithPassword();

    await passwordReset.request({ email: user.email });
    vi.setSystemTime(Date.now() + 61 * MINUTE);
    await sender.tick();

    expect(send).not.toHaveBeenCalled();
    expect(
      await prisma.emailMessage.findFirstOrThrow({
        where: { userId: user.id },
        select: { status: true, secret: true },
      }),
    ).toEqual({ status: 'CANCELED', secret: null });
  });

  it('не больше 5 ссылок в сутки', async () => {
    const user = await createUserWithPassword();

    for (let i = 0; i < 6; i++) {
      await passwordReset.request({ email: user.email });
      vi.setSystemTime(Date.now() + 2 * MINUTE);
    }

    expect(
      await prisma.passwordResetToken.count({ where: { userId: user.id } }),
    ).toBe(5);
  });
});
