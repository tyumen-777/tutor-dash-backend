import { hashPassword, verifyPassword } from 'better-auth/crypto';

import { ProfileService } from '../../src/api/profile/profile.service.js';
import { createSchool, useDatabase } from './harness.js';

const DAY = 24 * 60 * 60 * 1000;

describe('Профиль (реальная база)', () => {
  const { prisma } = useDatabase();
  const profile = new ProfileService(prisma);

  async function signedInUser(prefix = 'ses') {
    const { user } = await createSchool(prisma);

    await prisma.account.create({
      data: {
        id: `acc-${user.id}`,
        accountId: user.id,
        providerId: 'credential',
        userId: user.id,
        password: await hashPassword('old-password'),
      },
    });

    const expiresAt = new Date(Date.now() + 7 * DAY);
    for (const id of ['current', 'phone', 'laptop'].map(
      (name) => `${prefix}-${name}`,
    )) {
      await prisma.session.create({
        data: { id, token: `token-${id}`, userId: user.id, expiresAt },
      });
    }

    return { user: { id: user.id }, session: { id: `${prefix}-current` } };
  }

  it('меняет пароль и завершает остальные сеансы, текущий остаётся', async () => {
    const session = await signedInUser();

    await expect(
      profile.changePassword(session, {
        currentPassword: 'old-password',
        newPassword: 'new-password',
        revokeOtherSessions: true,
      }),
    ).resolves.toEqual({ revoked: 2 });

    const account = await prisma.account.findFirstOrThrow({
      where: { userId: session.user.id },
    });
    expect(
      await verifyPassword({
        hash: account.password!,
        password: 'new-password',
      }),
    ).toBe(true);
    expect(
      await verifyPassword({
        hash: account.password!,
        password: 'old-password',
      }),
    ).toBe(false);

    const sessions = await profile.listSessions(session);
    expect(sessions.map((item) => item.id)).toEqual(['ses-current']);
  });

  it('с неверным текущим паролем ничего не меняет', async () => {
    const session = await signedInUser();

    await expect(
      profile.changePassword(session, {
        currentPassword: 'wrong-password',
        newPassword: 'new-password',
        revokeOtherSessions: true,
      }),
    ).rejects.toThrow('Current password is incorrect');

    expect(await profile.listSessions(session)).toHaveLength(3);
  });

  it('завершает один сеанс и не трогает сеансы другого пользователя', async () => {
    const session = await signedInUser();
    const other = await signedInUser('other');

    // Чужой сеанс для пользователя не существует
    await expect(profile.revokeSession(session, 'other-phone')).rejects.toThrow(
      'Session not found',
    );
    expect(await profile.listSessions(other)).toHaveLength(3);

    await profile.revokeSession(session, 'ses-phone');

    expect(
      (await profile.listSessions(session)).map((item) => item.id),
    ).toEqual(['ses-current', 'ses-laptop']);
    await expect(profile.revokeSession(session, 'ses-phone')).rejects.toThrow(
      'Session not found',
    );
  });

  it('меняет имя', async () => {
    const session = await signedInUser();

    await expect(
      profile.updateProfile(session, { name: 'Анна Иванова' }),
    ).resolves.toMatchObject({ name: 'Анна Иванова' });
  });
});
