/**
 * Unit tests: Relay wrappers (Gate A assurance binding, privileged
 * gate), route allowlist, tenant guards, config and sink mail.
 */
import { NotFoundError } from '../common/errors';
import { loadIdentityConfig } from './identity-config';
import {
  isAllowlistedAuthRoute,
  isEnrollOnlyRoute,
} from './identity-routes';
import { IdentityStoreService } from './identity-store.service';
import {
  assertAgentTenant,
  assertSameTenant,
  filterByTenant,
  requireActiveMembership,
  resolveActiveMembership,
} from './identity-tenant';
import {
  DEFAULT_ORGANIZATION_ID,
  makeFakeClock,
  type OrganizationMembership,
} from './identity.types';
import { SinkMailAdapter } from './sink-mail.adapter';
import { IdentityModule } from './identity.module';
import { IDENTITY_PROVIDER } from './identity-provider';

const ORG_A = DEFAULT_ORGANIZATION_ID;
const ORG_B = '00000000-0000-4000-8000-000000000002';
const owner: OrganizationMembership = {
  organizationId: ORG_A,
  userId: 'u1',
  role: 'owner',
  status: 'active',
};

describe('Gate A assurance binding (wrapper 2)', () => {
  it('binds to same session/user/org/role and does not expire at 5 minutes', () => {
    const clock = makeFakeClock();
    const store = new IdentityStoreService(null, clock, [owner]);
    store.recordAssurance('s1', {
      method: 'totp',
      userId: 'u1',
      organizationId: ORG_A,
      role: 'owner',
    });
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'owner')).toBe(true);
    expect(store.sessionGate.hasAssurance('s2', 'u1', ORG_A, 'owner')).toBe(false);
    expect(store.sessionGate.hasAssurance('s1', 'u2', ORG_A, 'owner')).toBe(false);
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_B, 'owner')).toBe(false);
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'admin')).toBe(false);
    // No 5-minute freshness window for ordinary chat (ADR-0028):
    // assurance is durable for the session while activity keeps
    // the 60-minute soft lock away.
    clock.advance(5 * 60 * 1000 + 1);
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'owner')).toBe(true);
    clock.advance(50 * 60 * 1000);
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'owner')).toBe(true);
  });

  it('role change clears every assurance of the user', async () => {
    const clock = makeFakeClock();
    const store = new IdentityStoreService(null, clock, [owner]);
    store.recordAssurance('s1', {
      method: 'totp',
      userId: 'u1',
      organizationId: ORG_A,
      role: 'owner',
    });
    await store.setRole(ORG_A, 'u1', 'participant');
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'owner')).toBe(false);
    await store.setRole(ORG_A, 'u1', 'owner');
    // Promotion does not resurrect the old assurance.
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG_A, 'owner')).toBe(false);
  });
});

describe('privileged gate (wrapper 3)', () => {
  it('enroll-only without verified TOTP, step-up required with it', () => {
    const clock = makeFakeClock();
    const store = new IdentityStoreService(null, clock, [owner]);
    const base = { sessionId: 's1', userId: 'u1', membership: owner };
    expect(store.privilegedGate({ ...base, totpVerified: false }).code).toBe(
      'totp_enrollment_required',
    );
    expect(store.privilegedGate({ ...base, totpVerified: true }).code).toBe(
      'step_up_required',
    );
    store.recordAssurance('s1', {
      method: 'totp',
      userId: 'u1',
      organizationId: ORG_A,
      role: 'owner',
    });
    expect(store.privilegedGate({ ...base, totpVerified: true }).ok).toBe(true);
  });

  it('participant passes, stranger and locked member do not', () => {
    const store = new IdentityStoreService(null, makeFakeClock(), []);
    const participant = { ...owner, role: 'participant' as const };
    expect(
      store.privilegedGate({
        sessionId: 's',
        userId: 'u1',
        membership: participant,
        totpVerified: false,
      }).ok,
    ).toBe(true);
    expect(
      store.privilegedGate({
        sessionId: 's',
        userId: 'u1',
        membership: null,
        totpVerified: true,
      }).code,
    ).toBe('no_membership');
    expect(
      store.privilegedGate({
        sessionId: 's',
        userId: 'u1',
        membership: { ...owner, status: 'locked' },
        totpVerified: true,
      }).code,
    ).toBe('account_locked');
  });
});

describe('route allowlist', () => {
  it('allows only spec routes, exact method+path', () => {
    expect(isAllowlistedAuthRoute('POST', '/api/auth/sign-in/email', false)).toBe(true);
    expect(isAllowlistedAuthRoute('GET', '/api/auth/callback/google', false)).toBe(false);
    expect(isAllowlistedAuthRoute('GET', '/api/auth/callback/google', false, 'google')).toBe(true);
    expect(isAllowlistedAuthRoute('GET', '/api/auth/callback/github', false, 'google')).toBe(false);
    expect(isAllowlistedAuthRoute('GET', '/api/auth/callback/a/b', false)).toBe(false);
    expect(isAllowlistedAuthRoute('GET', '/api/auth/sign-in/email', false)).toBe(false);
    for (const path of [
      '/api/auth/sign-up/email',
      '/api/auth/delete-user',
      '/api/auth/change-email',
      '/api/auth/change-password',
      '/api/auth/unlink-account',
      '/api/auth/link-social',
      '/api/auth/get-access-token',
      '/api/auth/list-sessions',
      '/api/auth/list-accounts',
      '/api/auth/update-user',
      '/api/auth/admin/list-users',
      '/api/auth/organization/list',
      '/api/auth/two-factor/disable',
      '/api/auth/two-factor/generate-backup-codes',
      '/api/auth/two-factor/view-backup-codes',
      '/api/auth/set-password',
      '/api/auth/ok',
    ]) {
      expect(isAllowlistedAuthRoute('POST', path, false)).toBe(false);
    }
  });

  it('password reset routes only when mail is enabled', () => {
    expect(isAllowlistedAuthRoute('POST', '/api/auth/request-password-reset', false)).toBe(false);
    expect(isAllowlistedAuthRoute('POST', '/api/auth/request-password-reset', true)).toBe(true);
    expect(isAllowlistedAuthRoute('POST', '/api/auth/reset-password', true)).toBe(true);
  });

  it('enroll-only route set is narrow', () => {
    expect(isEnrollOnlyRoute('/api/auth/two-factor/enable')).toBe(true);
    expect(isEnrollOnlyRoute('/identity/step-up')).toBe(true);
    expect(isEnrollOnlyRoute('/identity/sessions')).toBe(false);
    expect(isEnrollOnlyRoute('/api/auth/revoke-session')).toBe(false);
    expect(isEnrollOnlyRoute('/api/auth/two-factor/get-totp-uri')).toBe(false);
  });
});

describe('cross-tenant guards', () => {
  it('denies other-tenant access without disclosing existence', () => {
    expect(() => assertSameTenant(ORG_A, ORG_B)).toThrow(NotFoundError);
    expect(() => assertSameTenant(ORG_A, null)).toThrow(NotFoundError);
    expect(() => assertAgentTenant(ORG_B, ORG_A)).toThrow(NotFoundError);
    expect(() => requireActiveMembership([owner], ORG_B)).toThrow(NotFoundError);
    expect(requireActiveMembership([owner], ORG_A)).toBe(owner);
    expect(
      filterByTenant(
        [{ organizationId: ORG_A }, { organizationId: ORG_B }],
        ORG_A,
      ),
    ).toHaveLength(1);
  });

  it('resolves active membership, locked explicit org stays locked', () => {
    const lockedB: OrganizationMembership = {
      organizationId: ORG_B,
      userId: 'u1',
      role: 'admin',
      status: 'locked',
    };
    expect(resolveActiveMembership([owner, lockedB], ORG_B, ORG_A)).toBe(lockedB);
    expect(resolveActiveMembership([owner, lockedB], null, ORG_A)).toBe(owner);
    expect(resolveActiveMembership([], null, ORG_A)).toBeNull();
  });
});

describe('config and sink mail', () => {
  it('defaults disabled; enabled requires secret and https base', () => {
    expect(loadIdentityConfig({}).enabled).toBe(false);
    expect(() =>
      loadIdentityConfig({}, { enabled: true, secret: 'short' }),
    ).toThrow(/IDENTITY_SECRET/);
    expect(() =>
      loadIdentityConfig(
        {},
        {
          enabled: true,
          secret: 'x'.repeat(40),
          baseUrl: 'http://relay.example.test',
        },
      ),
    ).toThrow(/https/);
    expect(() =>
      loadIdentityConfig(
        {},
        { enabled: true, secret: 'x'.repeat(40), baseUrl: 'https://relay.example.test' },
      ),
    ).toThrow(/IDENTITY_OUTBOX_KEY/);
    const config = loadIdentityConfig(
      {},
      {
        enabled: true, secret: 'x'.repeat(40),
        baseUrl: 'https://relay.example.test',
        outboxKey: 'ab'.repeat(32),
      },
    );
    expect(config.mailEnabled).toBe(false);
    expect(config.trustedOrigins).toEqual(['https://relay.example.test']);
  });

  it('sink mail records metadata only, never the URL', async () => {
    const mail = new SinkMailAdapter();
    await mail.send({
      to: 'a@example.test',
      kind: 'password-reset',
      actionUrl: 'https://relay.example.test/reset?token=super-secret-token',
    });
    const sent = mail.sent();
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain('super-secret-token');
    expect(JSON.stringify(sent)).not.toContain('reset?');
  });
});

describe('flag off by default', () => {
  it('registers inert provider and no controllers', () => {
    const dynamic = IdentityModule.register({ config: { enabled: false } });
    expect(dynamic.controllers).toEqual([]);
    const provider = (dynamic.providers ?? []).find(
      (p) => typeof p === 'object' && 'provide' in p && p.provide === IDENTITY_PROVIDER,
    ) as { useValue: { enabled: boolean } };
    expect(provider.useValue.enabled).toBe(false);
  });
});

describe('cross-tenant isolation (PR46 findings)', () => {
  it('assertAgentTenant rejects cross-tenant, accepts same', () => {
    expect(() => assertAgentTenant(ORG_B, ORG_A)).toThrow();
    expect(() => assertAgentTenant(ORG_A, ORG_A)).not.toThrow();
    expect(() => assertAgentTenant(null, ORG_A)).toThrow();
  });
});
