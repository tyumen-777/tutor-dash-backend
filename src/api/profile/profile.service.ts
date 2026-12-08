import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { hashPassword, verifyPassword } from 'better-auth/crypto';

import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type {
  ChangePasswordDto,
  ProfileResponseDto,
  ProfileSessionDto,
  RevokeSessionsResponseDto,
  UpdateProfileDto,
} from './dto/profile.dto.js';

type ProfileSession = {
  user: { id: string };
  session: { id: string };
};

// Логин по email и паролю better-auth хранит в account с этим провайдером
const CREDENTIAL_PROVIDER = 'credential';

export const INVALID_CURRENT_PASSWORD = 'Current password is incorrect';

@Injectable()
export class ProfileService {
  constructor(private readonly prisma: PrismaService) {}

  async getProfile(session: ProfileSession): Promise<ProfileResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, name: true, email: true, createdAt: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return { ...user, createdAt: user.createdAt.toISOString() };
  }

  async updateProfile(
    session: ProfileSession,
    dto: UpdateProfileDto,
  ): Promise<ProfileResponseDto> {
    const user = await this.prisma.user.update({
      where: { id: session.user.id },
      data: { name: dto.name },
      select: { id: true, name: true, email: true, createdAt: true },
    });

    return { ...user, createdAt: user.createdAt.toISOString() };
  }

  /**
   * Меняет пароль напрямую в account, как это делает better-auth, но без
   * пересоздания текущей сессии: cookie остаётся прежней.
   */
  async changePassword(
    session: ProfileSession,
    dto: ChangePasswordDto,
  ): Promise<RevokeSessionsResponseDto> {
    const account = await this.prisma.account.findFirst({
      where: { userId: session.user.id, providerId: CREDENTIAL_PROVIDER },
      select: { id: true, password: true },
    });

    if (!account?.password) {
      throw new BadRequestException('Password sign in is not set up');
    }

    const valid = await verifyPassword({
      hash: account.password,
      password: dto.currentPassword,
    });

    if (!valid) {
      throw new BadRequestException(INVALID_CURRENT_PASSWORD);
    }

    const passwordHash = await hashPassword(dto.newPassword);

    return this.prisma.$transaction(async (tx) => {
      await tx.account.update({
        where: { id: account.id },
        data: { password: passwordHash },
      });

      if (!dto.revokeOtherSessions) {
        return { revoked: 0 };
      }

      const { count } = await tx.session.deleteMany({
        where: { userId: session.user.id, id: { not: session.session.id } },
      });

      return { revoked: count };
    });
  }

  async listSessions(session: ProfileSession): Promise<ProfileSessionDto[]> {
    const sessions = await this.prisma.session.findMany({
      where: { userId: session.user.id, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      // Токен сессии наружу не отдаём
      select: {
        id: true,
        userAgent: true,
        ipAddress: true,
        createdAt: true,
        updatedAt: true,
        expiresAt: true,
      },
    });

    return sessions
      .map((item) => ({
        ...item,
        current: item.id === session.session.id,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
        expiresAt: item.expiresAt.toISOString(),
      }))
      .sort((a, b) => Number(b.current) - Number(a.current));
  }

  async revokeSession(session: ProfileSession, id: string): Promise<void> {
    if (id === session.session.id) {
      throw new BadRequestException('Use logout to end the current session');
    }

    // Чужие сессии для пользователя не существуют
    const { count } = await this.prisma.session.deleteMany({
      where: { id, userId: session.user.id },
    });

    if (count === 0) {
      throw new NotFoundException('Session not found');
    }
  }

  async revokeOtherSessions(
    session: ProfileSession,
  ): Promise<RevokeSessionsResponseDto> {
    const { count } = await this.prisma.session.deleteMany({
      where: { userId: session.user.id, id: { not: session.session.id } },
    });

    return { revoked: count };
  }
}
