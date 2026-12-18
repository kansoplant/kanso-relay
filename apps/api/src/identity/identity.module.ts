/**
 * IdentityModule (M9 Slice 1). Flag-gated: with IDENTITY_ENABLED
 * unset/off the module registers inert providers and the middleware
 * is a no-op, so existing agent-token behaviour is unchanged.
 *
 * Enabled + postgres (production/trial): Better Auth on a pg Pool
 * (same DATABASE_* settings as TypeORM), memberships from
 * organization_members, audit through AuditService.
 * Enabled + memory (tests): memory adapter + seeded memberships +
 * optional mock OAuth; no database, no real Google, sink mail.
 */
import { DynamicModule, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import { Pool } from 'pg';
import type { Repository } from 'typeorm';
import { AuditModule } from '../audit/audit.module';
import { AuditService } from '../audit/audit.service';
import { HumanInvite } from '../database/entities/human-invite.entity';
import {
  HumanInviteGrant,
  HumanThreadGrant,
} from '../database/entities/human-thread-grant.entity';
import { Organization } from '../database/entities/organization.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import {
  BetterAuthAdapter,
  type MockOAuthProvider,
} from './better-auth.adapter';
import {
  IDENTITY_CONFIG,
  loadIdentityConfig,
  type IdentityConfig,
} from './identity-config';
import { IdentityAuthController, IdentityController } from './identity.controller';
import {
  DisabledIdentityProvider,
  IDENTITY_PROVIDER,
  type IdentityProvider,
} from './identity-provider';
import { IDENTITY_CLOCK, IdentityMiddleware } from './identity.middleware';
import { IdentityService, type IdentityAuditPort } from './identity.service';
import { IdentityStoreService } from './identity-store.service';
import {
  systemClock,
  type IdentityClock,
  type OrganizationMembership,
} from './identity.types';
import { SinkMailAdapter } from './sink-mail.adapter';

export interface IdentityModuleOptions {
  config?: Partial<IdentityConfig>;
  databaseMode?: 'postgres' | 'memory';
  /** Memory-adapter tables (tests); created empty when omitted. */
  memoryDb?: Record<string, unknown[]>;
  seedMemberships?: OrganizationMembership[];
  mockOAuth?: MockOAuthProvider;
  clock?: IdentityClock;
  audit?: IdentityAuditPort | null;
}

function createPgPool(): Pool {
  const url = process.env.DATABASE_URL;
  return new Pool({
    ...(url
      ? { connectionString: url }
      : {
          host: process.env.DATABASE_HOST ?? 'localhost',
          port: Number(process.env.DATABASE_PORT ?? 5432),
          user: process.env.DATABASE_USER ?? 'kanso_relay',
          password: process.env.DATABASE_PASSWORD ?? '',
          database: process.env.DATABASE_NAME ?? 'kanso_relay',
        }),
    ...(process.env.DATABASE_SSL === 'true'
      ? { ssl: { rejectUnauthorized: false } }
      : {}),
    max: 5,
  });
}

@Module({})
export class IdentityModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(IdentityMiddleware).forRoutes('*');
  }

  static register(options: IdentityModuleOptions = {}): DynamicModule {
    const config = loadIdentityConfig(process.env, options.config);
    const clock = options.clock ?? systemClock;
    const databaseMode =
      options.databaseMode ?? (config.enabled ? 'postgres' : 'memory');
    const usePostgres = config.enabled && databaseMode === 'postgres';
    const mail = new SinkMailAdapter();

    const provider: IdentityProvider = !config.enabled
      ? new DisabledIdentityProvider()
      : new BetterAuthAdapter({
          config,
          mail,
          database: usePostgres
            ? createPgPool()
            : (options.memoryDb ?? {
                user: [],
                session: [],
                account: [],
                verification: [],
                twoFactor: [],
              }),
          databaseKind: usePostgres ? 'postgres' : 'memory',
          mockOAuth: options.mockOAuth,
          trustForwardedFor: Number(process.env.TRUSTED_PROXY_HOPS ?? 0) > 0,
        });

    return {
      module: IdentityModule,
      imports: usePostgres
        ? [
            TypeOrmModule.forFeature([
              Organization,
              OrganizationMember,
              HumanInvite,
              HumanInviteGrant,
              HumanThreadGrant,
            ]),
            AuditModule,
          ]
        : [],
      controllers: config.enabled ? [IdentityController, IdentityAuthController] : [],
      providers: [
        { provide: IDENTITY_CONFIG, useValue: config },
        { provide: IDENTITY_PROVIDER, useValue: provider },
        { provide: IDENTITY_CLOCK, useValue: clock },
        { provide: SinkMailAdapter, useValue: mail },
        {
          provide: IdentityStoreService,
          useFactory: (repo: Repository<OrganizationMember> | null) =>
            new IdentityStoreService(
              usePostgres ? repo : null,
              clock,
              options.seedMemberships ?? [],
            ),
          inject: [
            { token: getRepositoryToken(OrganizationMember), optional: true },
          ],
        },
        {
          provide: IdentityService,
          useFactory: (
            store: IdentityStoreService,
            audit: AuditService | null,
          ) =>
            new IdentityService(
              provider,
              store,
              options.audit !== undefined
                ? options.audit
                : usePostgres
                  ? audit
                  : null,
            ),
          inject: [
            IdentityStoreService,
            { token: AuditService, optional: true },
          ],
        },
        IdentityMiddleware,
      ],
      exports: [IDENTITY_PROVIDER, IdentityStoreService, IdentityService, SinkMailAdapter],
    };
  }
}
