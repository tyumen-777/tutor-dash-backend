import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthModule as BetterAuthModule } from '@thallesp/nestjs-better-auth';

import type { Env } from '../../config/index.js';
import { InfraModule } from '../../infra/infra.module.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { createAuth } from './auth.js';
import { BackendAuthController } from './auth.controller.js';
import { AuthApiService } from './auth.service.js';
import { SlugService } from './slug.js';

@Module({
  imports: [
    InfraModule,
    BetterAuthModule.forRootAsync({
      // AuthService нужен и в других модулях (приглашения)
      isGlobal: true,
      inject: [PrismaService, ConfigService],
      useFactory: (
        prisma: PrismaService,
        config: ConfigService<Env, true>,
      ) => ({
        auth: createAuth(prisma, {
          BETTER_AUTH_URL: config.get('BETTER_AUTH_URL', { infer: true }),
          BETTER_AUTH_SECRET: config.get('BETTER_AUTH_SECRET', { infer: true }),
          FRONTEND_ORIGIN: config.get('FRONTEND_ORIGIN', { infer: true }),
          COOKIE_DOMAIN: config.get('COOKIE_DOMAIN', { infer: true }),
          TRUSTED_PROXIES: config.get('TRUSTED_PROXIES', { infer: true }),
        }),
        bodyParser: {
          json: { limit: '2mb' },
          urlencoded: { extended: true, limit: '2mb' },
        },
      }),
    }),
  ],
  controllers: [BackendAuthController],
  providers: [AuthApiService, SlugService],
})
export class BackendAuthModule {}
