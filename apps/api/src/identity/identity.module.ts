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
 *
 * Slice 2 adds invites/members/accept + the transactional mail
 * outbox worker (sink delivery until real mail is approved).
 */
import { DynamicModule, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { getDataSourceToken, getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import { Pool } from 'pg';
import type { DataSource, Repository } from 'typeorm';
import { AgentsModule } from '../agents/agents.module';
import { AgentsService } from '../agents/agents.service';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { TokensService } from '../auth/tokens.service';
import { AuditService } from '../audit/audit.service';
import { HumanInvite } from '../database/entities/human-invite.entity';
import {
  HumanInviteGrant,
  HumanThreadGrant,
} from '../database/entities/human-thread-grant.entity';
import { Organization } from '../database/entities/organization.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import {
  IdentityInviteBinding,
  IdentityMailOutbox,
} from '../database/entities/identity-mail-outbox.entity';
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
import { SignInController } from './sign-in.controller';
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
import { SmtpMailAdapter } from './smtp-mail.adapter';
import { InviteAcceptController } from './invite-accept.controller';
import { InviteAcceptService } from './invite-accept.service';
import { InviteRateLimiter } from './invite-http';
import type { InviteStore } from './invite-store';
import { InviteController, MembersController } from './invite.controller';
import { InviteService } from './invite.service';
import { MailOutboxService, type MailSender } from './mail-outbox.service';
import { MemoryInviteStore } from './memory-invite-store';
import { PgInviteStore } from './pg-invite-store';
import { MemberAdminController } from './member-admin.controller';
import { MemberAdminService } from './member-admin.service';
import type { MemberAdminStore } from './member-admin-store';
import { MemoryMemberAdminStore } from './memory-member-admin-store';
import { PgMemberAdminStore } from './pg-member-admin-store';
import { HumanSessionGuard } from './human-session.guard';
import { SettingsAgentsController } from './settings-agents.controller';
import { SettingsAgentsService } from './settings-agents.service';
import type { SettingsAgentsStore } from './settings-agents-store';
import { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { PgSettingsAgentsStore } from './pg-settings-agents-store';

export const INVITE_STORE = 'INVITE_STORE';
export const MEMBER_ADMIN_STORE = 'MEMBER_ADMIN_STORE';
export const SETTINGS_AGENTS_STORE = 'SETTINGS_AGENTS_STORE';

export interface IdentityModuleOptions {
  config?: Partial<IdentityConfig>;
  databaseMode?: 'postgres' | 'memory';
  /** Memory-adapter tables (tests); created empty when omitted. */
  memoryDb?: Record<string, unknown[]>;
  seedMemberships?: OrganizationMembership[];
  mockOAuth?: MockOAuthProvider;
  clock?: IdentityClock;
  audit?: IdentityAuditPort | null;
  /** Test seam: failing mail sender for outbox retry tests. */
  mailSender?: MailSender;
  /** Test seam: pre-seeded memory invite store. */
  inviteStore?: InviteStore;
  /** Test seam: pre-seeded memory Settings agents store. */
  settingsAgentsStore?: SettingsAgentsStore;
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
    // Real delivery only when explicitly configured (Slice 4):
    // transport=smtp + mail enabled + complete SMTP env, validated
    // in loadIdentityConfig. Otherwise the sink discards.
    const sender: MailSender =
      config.enabled && config.mailTransport === 'smtp' && config.smtp
        ? new SmtpMailAdapter(config.smtp)
        : mail;
    // The auth adapter is built before DI creates the outbox
    // service; reset mail enqueues through this late-bound ref,
    // assigned by the MailOutboxService factory below. Requests
    // only arrive after module init, so the ref is always set;
    // if it somehow is not, fail closed instead of dropping mail.
    const outboxRef: { current: MailOutboxService | null } = {
      current: null,
    };

    const provider: IdentityProvider = !config.enabled
      ? new DisabledIdentityProvider()
      : new BetterAuthAdapter({
          config,
          onPasswordResetMail: async ({ email, actionUrl }) => {
            if (!outboxRef.current) {
              throw new Error('mail outbox not ready');
            }
            await outboxRef.current.enqueuePasswordReset(email, actionUrl);
          },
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
      // Global so human content routes (ViewerModule) resolve the
      // same IdentityService/step-up store instead of a second
      // instance with split proofs (Slice 4).
      global: true,
      imports: usePostgres
        ? [
            TypeOrmModule.forFeature([
              Organization,
              OrganizationMember,
              HumanInvite,
              HumanInviteGrant,
              HumanThreadGrant,
              IdentityMailOutbox,
              IdentityInviteBinding,
            ]),
            AuditModule,
            // Settings S2 writes go through the table owners'
            // transaction-scoped methods (ARCHITECTURE.md §4).
            AgentsModule,
            AuthModule,
          ]
        : [],
      controllers: config.enabled
        ? [
            IdentityController, IdentityAuthController, SignInController, InviteController,
            MembersController, InviteAcceptController, MemberAdminController,
            SettingsAgentsController,
          ]
        : [],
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
        {
          provide: INVITE_STORE,
          useFactory: (
            dataSource: DataSource | null,
            audit: AuditService | null,
          ): InviteStore => {
            if (options.inviteStore) return options.inviteStore;
            if (!usePostgres) return new MemoryInviteStore();
            if (!dataSource) {
              throw new Error('identity postgres mode requires a DataSource');
            }
            return new PgInviteStore(dataSource, audit);
          },
          inject: [
            { token: getDataSourceToken(), optional: true },
            { token: AuditService, optional: true },
          ],
        },
        {
          provide: MailOutboxService,
          useFactory: (store: InviteStore) => {
            const service = new MailOutboxService(
              store, sender, config, clock, options.mailSender ?? null);
            outboxRef.current = service;
            return service;
          },
          inject: [INVITE_STORE],
        },
        {
          provide: InviteService,
          useFactory: (
            identity: IdentityService,
            identityStore: IdentityStoreService,
            store: InviteStore,
            mailOutbox: MailOutboxService,
          ) =>
            new InviteService(
              config, provider, identity, identityStore, store,
              mailOutbox, clock, new InviteRateLimiter(clock)),
          inject: [
            IdentityService, IdentityStoreService, INVITE_STORE,
            MailOutboxService,
          ],
        },
        {
          provide: MEMBER_ADMIN_STORE,
          useFactory: (
            identityStore: IdentityStoreService,
            store: InviteStore,
            dataSource: DataSource | null,
            audit: AuditService | null,
          ): MemberAdminStore => {
            if (!usePostgres) {
              if (!(store instanceof MemoryInviteStore)) {
                throw new Error('memory member admin needs MemoryInviteStore');
              }
              return new MemoryMemberAdminStore(identityStore, store);
            }
            if (!dataSource) {
              throw new Error('identity postgres mode requires a DataSource');
            }
            return new PgMemberAdminStore(dataSource, audit);
          },
          inject: [
            IdentityStoreService, INVITE_STORE,
            { token: getDataSourceToken(), optional: true },
            { token: AuditService, optional: true },
          ],
        },
        {
          provide: MemberAdminService,
          useFactory: (
            identity: IdentityService,
            identityStore: IdentityStoreService,
            store: MemberAdminStore,
          ) => new MemberAdminService(
            provider, identity, identityStore, store, clock),
          inject: [IdentityService, IdentityStoreService, MEMBER_ADMIN_STORE],
        },
        {
          provide: InviteAcceptService,
          useFactory: (
            identityStore: IdentityStoreService,
            store: InviteStore,
          ) =>
            new InviteAcceptService(
              config, provider, identityStore, store, clock,
              new InviteRateLimiter(clock)),
          inject: [IdentityStoreService, INVITE_STORE],
        },
        {
          provide: SETTINGS_AGENTS_STORE,
          useFactory: (
            identityStore: IdentityStoreService,
            dataSource: DataSource | null,
            audit: AuditService | null,
            agents: AgentsService | null,
            tokens: TokensService | null,
          ): SettingsAgentsStore => {
            if (options.settingsAgentsStore) {
              return options.settingsAgentsStore;
            }
            if (!usePostgres) {
              return new MemorySettingsAgentsStore(identityStore);
            }
            if (!dataSource || !agents || !tokens) {
              throw new Error('identity postgres mode requires a DataSource');
            }
            return new PgSettingsAgentsStore(
              dataSource, audit, agents, tokens);
          },
          inject: [
            IdentityStoreService,
            { token: getDataSourceToken(), optional: true },
            { token: AuditService, optional: true },
            { token: AgentsService, optional: true },
            { token: TokensService, optional: true },
          ],
        },
        {
          provide: SettingsAgentsService,
          useFactory: (store: SettingsAgentsStore) =>
            new SettingsAgentsService(store, clock),
          inject: [SETTINGS_AGENTS_STORE],
        },
        HumanSessionGuard,
        IdentityMiddleware,
      ],
      exports: [
        IDENTITY_CONFIG, IDENTITY_PROVIDER, IdentityStoreService,
        IdentityService, SinkMailAdapter, INVITE_STORE, InviteService,
        InviteAcceptService, MailOutboxService, MemberAdminService,
        MEMBER_ADMIN_STORE, SETTINGS_AGENTS_STORE, SettingsAgentsService,
        HumanSessionGuard,
      ],
    };
  }
}
