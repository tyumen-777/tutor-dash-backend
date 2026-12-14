import { prismaAdapter } from '@better-auth/prisma-adapter';
import { betterAuth } from 'better-auth';
import { organization } from 'better-auth/plugins';

import type { Env } from '../../config/index.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import {
  accountant,
  admin,
  manager,
  organizationAccessControl,
  owner,
  teacher,
} from './auth.permissions.js';

// Организациями и приглашениями управляет наш API (/organization/*,
// /admin/*), а нативные HTTP-эндпоинты плагина обходят его правила:
// создание школ, роли при приглашении, приём приглашения без проверок.
// Серверные вызовы auth.api.* disabledPaths не затрагивает.
const disabledOrganizationPaths = [
  'accept-invitation',
  'add-team-member',
  'cancel-invitation',
  'check-slug',
  'create',
  'create-role',
  'create-team',
  'delete',
  'delete-role',
  'get-active-member',
  'get-active-member-role',
  'get-full-organization',
  'get-invitation',
  'get-organization',
  'get-role',
  'has-permission',
  'invite-member',
  'leave',
  'list',
  'list-invitations',
  'list-members',
  'list-roles',
  'list-team-members',
  'list-teams',
  'list-user-invitations',
  'list-user-teams',
  'reject-invitation',
  'remove-member',
  'remove-team',
  'remove-team-member',
  'set-active',
  'set-active-team',
  'update',
  'update-member-role',
  'update-role',
  'update-team',
].map((path) => `/organization/${path}`);

export type AuthConfig = Pick<
  Env,
  | 'BETTER_AUTH_URL'
  | 'BETTER_AUTH_SECRET'
  | 'FRONTEND_ORIGIN'
  | 'COOKIE_DOMAIN'
  | 'TRUSTED_PROXIES'
>;

/**
 * Экземпляр better-auth поверх общего PrismaService: у приложения один пул
 * соединений с БД. Настройки берутся из провалидированного Env.
 */
export function createAuth(prisma: PrismaService, config: AuthConfig) {
  const trustedProxies = config.TRUSTED_PROXIES;
  const cookieDomain = config.COOKIE_DOMAIN?.trim() || undefined;

  return betterAuth({
    basePath: '/api/auth',
    baseURL: config.BETTER_AUTH_URL,
    secret: config.BETTER_AUTH_SECRET,
    trustedOrigins: [config.FRONTEND_ORIGIN],
    disabledPaths: disabledOrganizationPaths,
    advanced: {
      ipAddress: trustedProxies.length > 0 ? { trustedProxies } : undefined,
      // Фронт (edudash.org) проверяет cookie сессии в proxy.ts, а ставит её
      // API (api.edudash.org) — без общего домена фронт её не увидит.
      crossSubDomainCookies: cookieDomain
        ? { enabled: true, domain: cookieDomain }
        : undefined,
    },
    database: prismaAdapter(prisma, {
      provider: 'postgresql',
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: false,
    },
    databaseHooks: {
      session: {
        create: {
          // Единственную организацию выбираем сразу; при нескольких
          // фронт показывает выбор и вызывает POST /auth/active-organization.
          before: async (session) => {
            if (session.activeOrganizationId) {
              return;
            }

            const memberships = await prisma.member.findMany({
              where: { userId: session.userId },
              select: { organizationId: true },
              take: 2,
            });

            if (memberships.length !== 1) {
              return;
            }

            return {
              data: {
                ...session,
                activeOrganizationId: memberships[0].organizationId,
              },
            };
          },
        },
      },
    },
    plugins: [
      organization({
        ac: organizationAccessControl,
        roles: {
          owner,
          admin,
          manager,
          teacher,
          accountant,
        },
        creatorRole: 'owner',
        // Школы создаёт только SaaS-админ через POST /admin/organizations
        allowUserToCreateOrganization: false,
        teams: {
          enabled: false,
        },
        dynamicAccessControl: {
          enabled: false,
        },
      }),
    ],
  });
}

export type AppAuth = ReturnType<typeof createAuth>;
