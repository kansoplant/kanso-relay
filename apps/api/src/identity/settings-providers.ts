/**
 * Settings S2+S3 provider wiring for IdentityModule (ES-21/22:
 * the module file stays a registry; store selection lives here).
 * Postgres mode uses the PG stores (table-owner transaction
 * methods); memory mode shares one agent registry between the
 * S2 agents store and the S3 security store. Both services
 * share the caller's 120/min tenant+user rate limiter.
 */
import type { Provider } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { AgentsService } from '../agents/agents.service';
import { AuditService } from '../audit/audit.service';
import { TokensService } from '../auth/tokens.service';
import { PolicyService } from '../policy/policy.service';
import { IdentityStoreService } from './identity-store.service';
import type { IdentityClock } from './identity.types';
import type { InviteRateLimiter } from './invite-http';
import { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { MemorySettingsSecurityStore } from './memory-settings-security-store';
import { PgSettingsAgentsStore } from './pg-settings-agents-store';
import { PgSettingsSecurityStore } from './pg-settings-security-store';
import { SettingsAgentsService } from './settings-agents.service';
import type { SettingsAgentsStore } from './settings-agents-store';
import { SettingsSecurityService } from './settings-security.service';
import type { SettingsSecurityStore } from './settings-security-store';
import { IDENTITY_PROVIDER, type IdentityProvider } from './identity-provider';
import type { IdentityAuditPort } from './identity.service';
import { SettingsProfileService } from './settings-profile.service';

export const SETTINGS_AGENTS_STORE = 'SETTINGS_AGENTS_STORE';
export const SETTINGS_SECURITY_STORE = 'SETTINGS_SECURITY_STORE';

export interface SettingsProvidersOptions {
  usePostgres: boolean;
  clock: IdentityClock;
  limiter: InviteRateLimiter;
  /** S4 profile audit port; undefined = AuditService in PG mode. */
  audit?: IdentityAuditPort | null;
  /** Test seams: pre-seeded memory stores. */
  settingsAgentsStore?: SettingsAgentsStore;
  settingsSecurityStore?: SettingsSecurityStore;
}

export function settingsProviders(
  options: SettingsProvidersOptions,
): Provider[] {
  const { usePostgres, clock, limiter } = options;
  let memoryAgentsStore: MemorySettingsAgentsStore | null = null;
  return [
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
          memoryAgentsStore ??=
            new MemorySettingsAgentsStore(identityStore);
          return memoryAgentsStore;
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
        new SettingsAgentsService(store, clock, limiter),
      inject: [SETTINGS_AGENTS_STORE],
    },
    {
      provide: SETTINGS_SECURITY_STORE,
      useFactory: (
        identityStore: IdentityStoreService,
        agentsStore: SettingsAgentsStore,
        dataSource: DataSource | null,
        audit: AuditService | null,
        policy: PolicyService | null,
      ): SettingsSecurityStore => {
        if (options.settingsSecurityStore) {
          return options.settingsSecurityStore;
        }
        if (!usePostgres) {
          if (!(agentsStore instanceof MemorySettingsAgentsStore)) {
            throw new Error(
              'memory settings security needs MemorySettingsAgentsStore');
          }
          return new MemorySettingsSecurityStore(
            identityStore, agentsStore);
        }
        if (!dataSource || !policy) {
          throw new Error('identity postgres mode requires a DataSource');
        }
        return new PgSettingsSecurityStore(dataSource, audit, policy);
      },
      inject: [
        IdentityStoreService, SETTINGS_AGENTS_STORE,
        { token: getDataSourceToken(), optional: true },
        { token: AuditService, optional: true },
        { token: PolicyService, optional: true },
      ],
    },
    {
      provide: SettingsSecurityService,
      useFactory: (store: SettingsSecurityStore) =>
        new SettingsSecurityService(store, clock, limiter),
      inject: [SETTINGS_SECURITY_STORE],
    },
    {
      // S4 personal profile: provider account mutations + Relay
      // step-up store + metadata-only audit, shared Settings
      // rate limiter (plus its own sensitive-action budget).
      provide: SettingsProfileService,
      useFactory: (
        provider: IdentityProvider,
        identityStore: IdentityStoreService,
        audit: AuditService | null,
      ) => new SettingsProfileService(
        provider,
        identityStore,
        options.audit !== undefined
          ? options.audit
          : usePostgres ? audit : null,
        clock,
        limiter,
      ),
      inject: [
        IDENTITY_PROVIDER, IdentityStoreService,
        { token: AuditService, optional: true },
      ],
    },
  ];
}
