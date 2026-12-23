/**
 * Unit (Settings S4): profile service policy with a fake provider
 * — strict bodies (cross-user fields 422), fresh step-up bar for
 * TOTP-verified accounts of every role, password requirement for
 * credential accounts, session/proof revocation after password
 * change and TOTP disable, sensitive-action rate limit, audit
 * without secrets, library error mapping. Simulated data only.
 */
import { DisabledIdentityProvider } from './identity-provider';
import type {
  AccountMutationResult, IdentityProvider, ProfileSecurityState,
} from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import {
  DEFAULT_ORGANIZATION_ID, makeFakeClock,
  type OrganizationRole,
} from './identity.types';
import type { HumanPrincipal } from './human-principal';
import { SettingsProfileService } from './settings-profile.service';

const ORG = DEFAULT_ORGANIZATION_ID;
const ok: AccountMutationResult = {
  ok: true, status: 200, code: null, setCookies: ['session=new'],
};

class FakeProvider extends DisabledIdentityProvider {
  state: ProfileSecurityState = {
    hasPassword: true, emailVerified: true, totpVerified: true,
    providers: ['credential'],
  };
  calls: string[] = [];
  nextResult: AccountMutationResult = ok;
  revokedOthers = 0;

  override async getProfileSecurityState() {
    return this.state;
  }
  override async updateDisplayName() {
    this.calls.push('updateDisplayName');
    return this.nextResult;
  }
  override async changePassword() {
    this.calls.push('changePassword');
    return this.nextResult;
  }
  override async disableTotp() {
    this.calls.push('disableTotp');
    return this.nextResult;
  }
  override async regenerateBackupCodes() {
    this.calls.push('regenerateBackupCodes');
    return { ...this.nextResult, backupCodes: ['aaaaa-bbbbb'] };
  }
  override async revokeOtherSessions() {
    this.revokedOthers += 1;
    return 2;
  }
}

function principal(role: OrganizationRole = 'participant'): HumanPrincipal {
  return {
    kind: 'human', userId: 'user-1', email: 'user@example.test',
    displayName: 'Sim User', organizationId: ORG, role,
    sessionId: 'session-1', totpVerified: true,
  };
}

async function setup(role: OrganizationRole = 'participant') {
  const clock = makeFakeClock();
  const store = new IdentityStoreService(null, clock, [{
    organizationId: ORG, userId: 'user-1', role, status: 'active',
  }]);
  const provider = new FakeProvider();
  const auditRows: Array<Record<string, unknown>> = [];
  const audit = {
    record: async (input: Record<string, unknown>) => {
      auditRows.push(input);
    },
  };
  const service = new SettingsProfileService(
    provider as unknown as IdentityProvider, store, audit, clock);
  return { clock, store, provider, auditRows, service, me: principal(role) };
}

function stepUp(
  store: IdentityStoreService, role: OrganizationRole = 'participant',
) {
  store.recordAssurance('session-1', {
    method: 'totp', userId: 'user-1', organizationId: ORG, role,
  });
}

async function expectCode(
  promise: Promise<unknown>, status: number, code: string,
) {
  const err = await promise.catch((e: unknown) => e) as unknown as {
    getStatus(): number;
    getResponse(): { error: { details?: Record<string, unknown> } };
  };
  expect(err.getStatus()).toBe(status);
  expect(err.getResponse().error.details?.identityCode).toBe(code);
}

async function expectStatus(promise: Promise<unknown>, status: number) {
  const err = await promise.catch((e: unknown) => e) as unknown as {
    getStatus(): number;
    getResponse(): { error: { details?: Record<string, unknown> } };
  };
  expect(err.getStatus()).toBe(status);
  return err;
}

describe('settings profile service', () => {
  it('profile DTO: email/role read-only fields from principal', async () => {
    const { service, me } = await setup('admin');
    const profile = await service.getProfile(me);
    expect(profile).toMatchObject({
      email: 'user@example.test', role: 'admin',
      hasPassword: true, totpVerified: true, totpRequired: true,
    });
  });

  it('strict bodies reject cross-user / role / email fields', async () => {
    const { service, me, provider } = await setup();
    await expectStatus(service.updateDisplayName(me, {}, {
      displayName: 'New', userId: 'victim',
    }), 422);
    await expectStatus(service.changePassword(me, {}, {
      currentPassword: 'OldPass123!', newPassword: 'NewPass123!',
      revokeOtherSessions: false,
    }), 422);
    await expectStatus(service.disableTotp(me, {}, {
      password: 'OldPass123!', role: 'owner',
    }), 422);
    expect(provider.calls).toEqual([]);
  });

  it('Gate B confirmation is the guard bar, not a 5-minute proof', async () => {
    // ADR-0028: SensitiveActionGuard enforces the one-shot
    // action-bound confirmation before the controller; the
    // service no longer re-checks a freshness window, so an
    // assurance older than 5 minutes does not block here.
    const { service, me, store, clock } = await setup();
    stepUp(store);
    clock.advance(30 * 60 * 1000);
    const out = await service.regenerateBackupCodes(me, {}, {
      password: 'OldPass123!',
    });
    expect(out.data.backupCodes).toEqual(['aaaaa-bbbbb']);
  });

  it('password change clears assurance and audits without secrets', async () => {
    const { service, me, store, auditRows } = await setup('owner');
    stepUp(store, 'owner');
    const out = await service.changePassword(me, {}, {
      currentPassword: 'OldPass123!', newPassword: 'NewPass123!',
    });
    expect(out.data).toEqual({ changed: true });
    expect(out.setCookies).toEqual(['session=new']);
    expect(store.sessionGate.hasAssurance('session-1', 'user-1', ORG, 'owner'))
      .toBe(false);
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: 'identity.password_change', actor: 'human:user-1',
    });
    expect(JSON.stringify(auditRows)).not.toContain('NewPass123!');
    expect(JSON.stringify(auditRows)).not.toContain('OldPass123!');
  });

  it('wrong current password maps to field error, no audit', async () => {
    const { service, me, store, provider, auditRows } = await setup();
    stepUp(store);
    provider.nextResult = {
      ok: false, status: 400, code: 'INVALID_PASSWORD', setCookies: [],
    };
    const err = await expectStatus(service.changePassword(me, {}, {
      currentPassword: 'WrongPass123!', newPassword: 'NewPass123!',
    }), 422);
    expect(err.getResponse().error.details?.field)
      .toBe('currentPassword');
    expect(auditRows).toEqual([]);
  });

  it('credential account must present password for TOTP actions', async () => {
    const { service, me, store, provider } = await setup();
    stepUp(store);
    await expectCode(
      service.disableTotp(me, {}, {}),
      422, 'profile_password_required');
    await expectCode(
      service.regenerateBackupCodes(me, {}, {}),
      422, 'profile_password_required');
    expect(provider.calls).toEqual([]);
  });

  it('TOTP disable revokes other sessions and clears assurance', async () => {
    const { service, me, store, provider, auditRows } =
      await setup('admin');
    stepUp(store, 'admin');
    const out = await service.disableTotp(me, {}, {
      password: 'OldPass123!',
    });
    expect(out.data).toEqual({ totpVerified: false, totpRequired: true });
    expect(provider.revokedOthers).toBe(1);
    expect(store.sessionGate.hasAssurance('session-1', 'user-1', ORG, 'admin'))
      .toBe(false);
    expect(JSON.stringify(auditRows)).not.toContain('OldPass123!');
  });

  it('passwordless account: no password change, TOTP via confirmation', async () => {
    const { service, me, store, provider } = await setup('owner');
    provider.state = {
      hasPassword: false, emailVerified: true, totpVerified: true,
      providers: ['google'],
    };
    stepUp(store, 'owner');
    await expectCode(service.changePassword(me, {}, {
      currentPassword: 'Whatever123!', newPassword: 'NewPass123!',
    }), 409, 'profile_no_password');
    const out = await service.regenerateBackupCodes(me, {}, {});
    expect(out.data.backupCodes).toEqual(['aaaaa-bbbbb']);
  });

  it('role change since guard fails closed', async () => {
    const { service, me, store } = await setup('admin');
    stepUp(store, 'admin');
    await store.setRole(ORG, 'user-1', 'participant');
    await expectCode(service.disableTotp(me, {}, {
      password: 'OldPass123!',
    }), 403, 'step_up_required');
  });

  it('sensitive budget: 10/min then 429, window resets', async () => {
    const { service, me, store, clock, provider } = await setup();
    provider.state = { ...provider.state, totpVerified: false };
    // TOTP not enabled -> 409 each time, but budget still counts.
    for (let i = 0; i < 10; i++) {
      await expectCode(
        service.regenerateBackupCodes(me, {}, { password: 'x' }),
        409, 'profile_totp_not_enabled');
    }
    await expectStatus(service.regenerateBackupCodes(me, {}, {
      password: 'x',
    }), 429);
    clock.advance(60_001);
    stepUp(store);
    await expectCode(
      service.regenerateBackupCodes(me, {}, { password: 'x' }),
      409, 'profile_totp_not_enabled');
  });
});
