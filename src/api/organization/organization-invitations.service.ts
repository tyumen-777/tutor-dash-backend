import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { hashPassword } from 'better-auth/crypto';
import { fromNodeHeaders } from 'better-auth/node';
import { AuthService } from '@thallesp/nestjs-better-auth';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { AppAuth } from '../auth/auth.js';
import { toAuthHeaders } from '../auth/auth-headers.js';
import {
  cancelInvitationEmails,
  enqueueInvitationEmail,
  LATEST_EMAIL_SELECT,
  resendInvitationEmail,
  toEmailDelivery,
} from '../email/email-outbox.js';
import { TEACHER_ROLE } from '../teacher/teacher-access.js';
import type { AcceptInvitationDto } from './dto/accept-invitation.dto.js';
import type { CreateInvitationDto } from './dto/create-invitation.dto.js';
import type { InvitationResponseDto } from './dto/invitation-response.dto.js';
import type { StaffInvitationResponseDto } from './dto/staff.dto.js';

const INVITATION_INCLUDE = {
  organization: true,
  teacher: { select: { id: true, fullName: true } },
} satisfies Prisma.invitationInclude;

type InvitationWithRelations = Prisma.invitationGetPayload<{
  include: typeof INVITATION_INCLUDE;
}>;

type SessionUser = {
  id: string;
  email: string;
};

@Injectable()
export class OrganizationInvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly betterAuth: AuthService<AppAuth>,
  ) {}

  async createInvitation(
    session: {
      user: SessionUser;
      session: { activeOrganizationId?: string | null };
    },
    dto: CreateInvitationDto,
  ) {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    // Учителю без карточки нечего показать в кабинете
    if (dto.role === TEACHER_ROLE) {
      throw new BadRequestException(
        'Teachers are invited from their profile: POST /teachers/{id}/access/invite',
      );
    }

    const existingMember = await this.prisma.member.findFirst({
      where: {
        organizationId,
        user: {
          email: dto.email,
        },
      },
    });

    if (existingMember) {
      throw new ConflictException(
        'User is already a member of this organization',
      );
    }

    const now = new Date();
    // Просроченная ссылка уже не работает и не мешает пригласить заново
    const existingInvitation = await this.prisma.invitation.findFirst({
      where: {
        organizationId,
        email: dto.email,
        status: 'pending',
        expiresAt: { gt: now },
      },
    });

    if (existingInvitation) {
      throw new ConflictException('Pending invitation already exists');
    }

    const invitation = await this.prisma.$transaction(async (tx) => {
      // Просроченные приглашения сотрудника заменяются новым и пропадают
      // из списка ожидающих
      await tx.invitation.updateMany({
        where: {
          organizationId,
          email: dto.email,
          status: 'pending',
          teacherId: null,
          expiresAt: { lte: now },
        },
        data: { status: 'canceled' },
      });

      const created = await tx.invitation.create({
        data: {
          id: randomUUID(),
          organizationId,
          email: dto.email,
          role: dto.role,
          status: 'pending',
          expiresAt: this.getDefaultExpirationDate(),
          inviterId: session.user.id,
        },
        include: INVITATION_INCLUDE,
      });

      await enqueueInvitationEmail(tx, created);

      return created;
    });

    return this.toInvitationResponse(invitation);
  }

  async listInvitations(session: {
    session: { activeOrganizationId?: string | null };
  }): Promise<StaffInvitationResponseDto[]> {
    const organizationId = this.getOrganizationId(session);
    const now = new Date();
    const invitations = await this.prisma.invitation.findMany({
      // Приглашениями в кабинет преподавателя управляет его карточка
      where: { organizationId, status: 'pending', teacherId: null },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        email: true,
        role: true,
        createdAt: true,
        expiresAt: true,
        inviter: { select: { id: true, name: true } },
        emails: LATEST_EMAIL_SELECT,
      },
    });

    return invitations.map((invitation) => ({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      createdAt: invitation.createdAt.toISOString(),
      expiresAt: invitation.expiresAt.toISOString(),
      expired: invitation.expiresAt <= now,
      inviter: invitation.inviter,
      delivery: toEmailDelivery(invitation.emails),
    }));
  }

  async revokeInvitation(
    session: { session: { activeOrganizationId?: string | null } },
    id: string,
  ): Promise<void> {
    const organizationId = this.getOrganizationId(session);
    const invitation = await this.prisma.invitation.findFirst({
      where: { id, organizationId },
      select: { status: true, teacherId: true },
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (invitation.teacherId) {
      throw new BadRequestException(
        'Teacher invitations are revoked from the teacher profile: DELETE /teachers/{id}/access',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      // Условие по статусу: принятое тем временем приглашение не трогаем
      const { count } = await tx.invitation.updateMany({
        where: { id, organizationId, status: 'pending' },
        data: { status: 'canceled' },
      });

      if (count === 0) {
        throw new ConflictException('Invitation is not pending');
      }

      await cancelInvitationEmails(tx, { id });
    });
  }

  async resendInvitation(
    session: { session: { activeOrganizationId?: string | null } },
    id: string,
  ): Promise<void> {
    const organizationId = this.getOrganizationId(session);

    await this.prisma.$transaction(async (tx) => {
      const invitation = await tx.invitation.findFirst({
        where: { id, organizationId },
        select: {
          id: true,
          organizationId: true,
          email: true,
          status: true,
          expiresAt: true,
          teacherId: true,
        },
      });

      if (!invitation) {
        throw new NotFoundException('Invitation not found');
      }

      if (invitation.teacherId) {
        throw new BadRequestException(
          'Teacher invitations are resent from the teacher profile: POST /teachers/{id}/access/resend',
        );
      }

      this.assertInvitationCanBeAccepted(invitation);
      await resendInvitationEmail(tx, invitation);
    });
  }

  async getInvitation(id: string) {
    const invitation = await this.findInvitation(id);
    const accountExists = await this.prisma.user.count({
      where: { email: invitation.email },
    });

    return this.toInvitationResponse(invitation, accountExists > 0);
  }

  async acceptInvitation(
    id: string,
    dto: AcceptInvitationDto,
    request: Request,
    response: Response,
  ) {
    const invitation = await this.findInvitation(id);
    this.assertInvitationCanBeAccepted(invitation);

    const existingUser = await this.prisma.user.findUnique({
      where: { email: invitation.email },
    });
    const session = await this.betterAuth.api.getSession({
      headers: fromNodeHeaders(request.headers),
    });

    if (existingUser) {
      if (!session) {
        throw new UnauthorizedException(
          'Sign in with the invited email to accept this invitation',
        );
      }

      if (session.user.email.toLowerCase() !== invitation.email) {
        throw new ForbiddenException(
          'Current session email does not match invitation email',
        );
      }

      await this.addMemberAndAcceptInvitation(existingUser.id, invitation);
      await this.setActiveOrganizationFromRequest(
        request,
        response,
        invitation.organizationId,
      );

      return {
        user: {
          id: existingUser.id,
          email: existingUser.email,
          name: existingUser.name,
        },
        organization: {
          id: invitation.organization.id,
          name: invitation.organization.name,
          slug: invitation.organization.slug,
        },
      };
    }

    if (!dto.name || !dto.password) {
      throw new BadRequestException('Name and password are required');
    }

    const userId = randomUUID();
    const now = new Date();
    const passwordHash = await hashPassword(dto.password);

    const user = await this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          id: userId,
          email: invitation.email,
          name: dto.name!,
          emailVerified: false,
          createdAt: now,
          updatedAt: now,
          accounts: {
            create: {
              id: randomUUID(),
              accountId: userId,
              providerId: 'credential',
              password: passwordHash,
              createdAt: now,
              updatedAt: now,
            },
          },
        },
      });

      const member = await tx.member.create({
        data: {
          id: randomUUID(),
          organizationId: invitation.organizationId,
          userId: createdUser.id,
          role: invitation.role,
          createdAt: now,
        },
      });

      await this.linkTeacherProfile(tx, invitation, member.id);
      await this.markAccepted(tx, invitation.id);

      return createdUser;
    });

    const signInResponse = await this.betterAuth.api.signInEmail({
      body: {
        email: invitation.email,
        password: dto.password,
      },
      headers: toAuthHeaders(request),
      asResponse: true,
    });
    const setCookieHeaders = this.getSetCookieHeaders(signInResponse.headers);
    this.setCookieHeaders(response, setCookieHeaders);

    await this.setActiveOrganizationFromCookieHeaders(
      setCookieHeaders,
      response,
      invitation.organizationId,
    );

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
      organization: {
        id: invitation.organization.id,
        name: invitation.organization.name,
        slug: invitation.organization.slug,
      },
    };
  }

  private async addMemberAndAcceptInvitation(
    userId: string,
    invitation: InvitationWithRelations,
  ) {
    const existingMember = await this.prisma.member.findUnique({
      where: {
        organizationId_userId: {
          organizationId: invitation.organizationId,
          userId,
        },
      },
    });

    if (existingMember) {
      throw new ConflictException(
        'User is already a member of this organization',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const member = await tx.member.create({
        data: {
          id: randomUUID(),
          organizationId: invitation.organizationId,
          userId,
          role: invitation.role,
        },
      });

      await this.linkTeacherProfile(tx, invitation, member.id);
      await this.markAccepted(tx, invitation.id);
    });
  }

  // Приглашение из карточки учителя связывает её с новым участником школы
  private async linkTeacherProfile(
    tx: Prisma.TransactionClient,
    invitation: InvitationWithRelations,
    memberId: string,
  ): Promise<void> {
    if (!invitation.teacherId) {
      return;
    }

    const { count } = await tx.teacher.updateMany({
      where: {
        id: invitation.teacherId,
        organizationId: invitation.organizationId,
        isActive: true,
        memberId: null,
      },
      data: { memberId },
    });

    if (count === 0) {
      throw new ConflictException('Teacher profile is no longer available');
    }
  }

  private async markAccepted(
    tx: Prisma.TransactionClient,
    invitationId: string,
  ): Promise<void> {
    // Условие по статусу защищает от двойного принятия одной ссылки
    const { count } = await tx.invitation.updateMany({
      where: { id: invitationId, status: 'pending' },
      data: { status: 'accepted' },
    });

    if (count === 0) {
      throw new ConflictException('Invitation is not pending');
    }
  }

  private async findInvitation(id: string) {
    const invitation = await this.prisma.invitation.findUnique({
      where: { id },
      include: INVITATION_INCLUDE,
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    return invitation;
  }

  private assertInvitationCanBeAccepted(invitation: {
    status: string;
    expiresAt: Date;
  }): void {
    if (invitation.status !== 'pending') {
      throw new ConflictException('Invitation is not pending');
    }

    if (invitation.expiresAt <= new Date()) {
      throw new GoneException('Invitation has expired');
    }
  }

  private toInvitationResponse(
    invitation: InvitationWithRelations,
    accountExists = true,
  ): InvitationResponseDto {
    return {
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt.toISOString(),
      organization: {
        id: invitation.organization.id,
        name: invitation.organization.name,
        slug: invitation.organization.slug,
      },
      teacher: invitation.teacher
        ? { id: invitation.teacher.id, fullName: invitation.teacher.fullName }
        : null,
      accountExists,
    };
  }

  private getOrganizationId(session: {
    session: { activeOrganizationId?: string | null };
  }): string {
    const organizationId = session.session.activeOrganizationId;

    if (!organizationId) {
      throw new BadRequestException('Active organization is required');
    }

    return organizationId;
  }

  private getDefaultExpirationDate(): Date {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    return expiresAt;
  }

  private async setActiveOrganizationFromRequest(
    request: Request,
    response: Response,
    organizationId: string,
  ): Promise<void> {
    const setActiveResponse = await this.betterAuth.api.setActiveOrganization({
      body: { organizationId },
      headers: fromNodeHeaders(request.headers),
      asResponse: true,
    });

    this.setCookieHeaders(
      response,
      this.getSetCookieHeaders(setActiveResponse.headers),
    );
  }

  private async setActiveOrganizationFromCookieHeaders(
    cookies: string[],
    response: Response,
    organizationId: string,
  ): Promise<void> {
    const setActiveResponse = await this.betterAuth.api.setActiveOrganization({
      body: { organizationId },
      headers: new Headers({
        cookie: this.toCookieHeader(cookies),
      }),
      asResponse: true,
    });

    this.setCookieHeaders(
      response,
      this.getSetCookieHeaders(setActiveResponse.headers),
    );
  }

  private getSetCookieHeaders(headers: Headers): string[] {
    const maybeGetSetCookie = headers as Headers & {
      getSetCookie?: () => string[];
    };

    if (maybeGetSetCookie.getSetCookie) {
      return maybeGetSetCookie.getSetCookie();
    }

    const cookie = headers.get('set-cookie');

    return cookie ? [cookie] : [];
  }

  private setCookieHeaders(response: Response, cookies: string[]): void {
    for (const cookie of cookies) {
      response.append('set-cookie', cookie);
    }
  }

  private toCookieHeader(cookies: string[]): string {
    return cookies.map((cookie) => cookie.split(';')[0]).join('; ');
  }
}
