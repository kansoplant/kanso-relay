/**
 * ADR-0028 session gate: Gate A per-session MFA assurance (no
 * 5-minute freshness), 60-minute inactivity soft lock, Gate B
 * one-shot action-bound confirmations. Simulated data only.
 */
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IdentityStoreService } from './identity-store.service';
import { IdentityService } from './identity.service';
import { SessionActionsService } from './session-actions.service';
import type {
  IdentityProvider, IdentitySession,
} from './identity-provider';
import {
  DEFAULT_ORGANIZATION_ID,
  makeFakeClock,
  type OrganizationMembership,
} from './identity.types';
import {
  SensitiveAction, SensitiveActionGuard,
} from './sensitive-action.guard';

const ORG = DEFAULT_ORGANIZATION_ID;
const MIN = 60_000;

function membership(
  role: OrganizationMembership['role'],
): OrganizationMembership {
  return { organizationId: ORG, userId: 'u1', role, status: 'active' };
}

function setup(role: OrganizationMembership['role'] = 'owner') {
  const clock = makeFakeClock();
  const store = new IdentityStoreService(null, clock, [membership(role)]);
  const gate = (totpVerified = true, sessionId = 's1') =>
    store.privilegedGate({
      sessionId, userId: 'u1', membership: membership(role), totpVerified,
    });
  const assure = (sessionId = 's1') => store.recordAssurance(sessionId, {
    userId: 'u1', organizationId: ORG, role, method: 'totp',
  });
  return { clock, store, gate, assure };
}

describe('Gate A assurance', () => {
  it('Google-style session: totpVerified alone never opens Gate A', () => {
    const { gate, assure } = setup('owner');
    // Account enrolled, but this session never proved Relay TOTP.
    expect(gate(true).code).toBe('step_up_required');
    expect(gate(true, 'other-session').code).toBe('step_up_required');
    assure();
    expect(gate(true).ok).toBe(true);
    // Assurance is per session, not per user.
    expect(gate(true, 'other-session').code).toBe('step_up_required');
  });

  it('chat stays open past 5 minutes while the user is active', () => {
    const { clock, store, gate, assure } = setup('admin');
    assure();
    clock.advance(6 * MIN);
    expect(gate(true).ok).toBe(true);
    clock.advance(30 * MIN);
    store.sessionGate.touchActivity('s1', 'u1');
    clock.advance(59 * MIN);
    expect(gate(true).ok).toBe(true);
  });

  it('participant/monitor without TOTP is not forced into Relay TOTP', () => {
    for (const role of ['participant', 'monitor'] as const) {
      const { clock, gate } = setup(role);
      expect(gate(false).ok).toBe(true);
      clock.advance(180 * MIN);
      // No code to unlock with: no soft lock for non-enrolled roles.
      expect(gate(false).ok).toBe(true);
    }
  });

  it('enrolled participant who proved TOTP soft-locks like privileged', () => {
    const { clock, gate, assure } = setup('participant');
    assure();
    clock.advance(60 * MIN);
    expect(gate(true).code).toBe('session_locked_inactivity');
  });
});

describe('60-minute inactivity soft lock', () => {
  it('59 minutes open, 60 locked once, polls never move the marker', () => {
    const { clock, gate, assure } = setup('owner');
    assure();
    for (let i = 0; i < 5; i++) {
      clock.advance(11 * MIN);
      expect(gate(true).ok).toBe(true); // poll/read: no activity credit
    }
    clock.advance(4 * MIN); // 59 total
    expect(gate(true).ok).toBe(true);
    clock.advance(1 * MIN); // 60 total
    const locked = gate(true);
    expect(locked.code).toBe('session_locked_inactivity');
    expect(locked.justLocked).toBe(true);
    expect(gate(true).justLocked).toBe(false);
  });

  it('genuine activity moves the marker; heartbeat cannot unlock', () => {
    const { clock, store, gate, assure } = setup('owner');
    assure();
    clock.advance(59 * MIN);
    expect(store.sessionGate.touchActivity('s1', 'u1')).toBe(true);
    clock.advance(59 * MIN);
    expect(gate(true).ok).toBe(true);
    clock.advance(1 * MIN);
    expect(gate(true).code).toBe('session_locked_inactivity');
    // Assurance died with the lock; activity alone cannot reopen.
    expect(store.sessionGate.hasAssurance('s1', 'u1', ORG, 'owner'))
      .toBe(false);
    expect(store.sessionGate.touchActivity('s1', 'u1')).toBe(false);
    expect(gate(true).code).toBe('session_locked_inactivity');
    assure(); // unlock proof
    expect(gate(true).ok).toBe(true);
  });
});

describe('Gate B one-shot action-bound confirmation', () => {
  const binding = (digest: string) => ({
    userId: 'u1', sessionId: 's1', organizationId: ORG,
    role: 'owner' as const, action: 'audit-logs.view',
    payloadDigest: digest,
  });

  it('consumes exactly once; replay and expiry fail closed', () => {
    const { clock, store } = setup();
    const gate = store.sessionGate;
    const digest = gate.payloadDigest(
      'audit-logs.view', 'GET', {}, { limit: '50' }, null);
    gate.createConfirmation(binding(digest));
    expect(gate.consumeConfirmation(binding(digest))).toBe(true);
    expect(gate.consumeConfirmation(binding(digest))).toBe(false);
    gate.createConfirmation(binding(digest));
    clock.advance(2 * MIN + 1);
    expect(gate.consumeConfirmation(binding(digest))).toBe(false);
  });

  it('wrong payload/action/role/org/session/user never consumes', () => {
    const { store } = setup();
    const gate = store.sessionGate;
    const digest = gate.payloadDigest(
      'audit-logs.view', 'GET', {}, { limit: '50' }, null);
    const otherDigest = gate.payloadDigest(
      'audit-logs.view', 'GET', {}, { limit: '51' }, null);
    gate.createConfirmation(binding(digest));
    expect(gate.consumeConfirmation(binding(otherDigest))).toBe(false);
    expect(gate.consumeConfirmation({
      ...binding(digest), action: 'allowlist.add',
    })).toBe(false);
    expect(gate.consumeConfirmation({
      ...binding(digest), role: 'admin',
    })).toBe(false);
    expect(gate.consumeConfirmation({
      ...binding(digest), organizationId: 'org-b',
    })).toBe(false);
    expect(gate.consumeConfirmation({
      ...binding(digest), sessionId: 's2',
    })).toBe(false);
    expect(gate.consumeConfirmation({
      ...binding(digest), userId: 'u2',
    })).toBe(false);
    // The exact binding still works once after the failed probes.
    expect(gate.consumeConfirmation(binding(digest))).toBe(true);
  });

  it('digest is canonical: key order does not matter, values do', () => {
    const { store } = setup();
    const gate = store.sessionGate;
    const a = gate.payloadDigest('invite.create', 'POST', {},
      {}, { email: 'a@example.test', role: 'admin' });
    const b = gate.payloadDigest('invite.create', 'POST', {},
      {}, { role: 'admin', email: 'a@example.test' });
    const c = gate.payloadDigest('invite.create', 'POST', {},
      {}, { email: 'a@example.test', role: 'participant' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('role change and session clear kill pending confirmations', async () => {
    const { store } = setup();
    const gate = store.sessionGate;
    const digest = gate.payloadDigest('member.role.change', 'POST',
      { userId: 'u2' }, {}, { role: 'admin' });
    gate.createConfirmation({
      ...binding(digest), action: 'member.role.change',
    });
    await store.setRole(ORG, 'u1', 'admin');
    expect(gate.consumeConfirmation({
      ...binding(digest), action: 'member.role.change',
    })).toBe(false);
  });
});

describe('SensitiveActionGuard', () => {
  class Handler {
    @SensitiveAction('audit-logs.view')
    view() { return true; }
  }

  function context(req: Record<string, unknown>): ExecutionContext {
    return {
      getHandler: () => Handler.prototype.view,
      getClass: () => Handler,
      switchToHttp: () => ({ getRequest: () => req }),
    } as never;
  }

  function request(totpVerified = true) {
    return {
      method: 'GET', params: {}, query: { limit: '50' }, body: null,
      humanPrincipal: {
        kind: 'human', userId: 'u1', email: 'u1@example.test',
        displayName: null, organizationId: ORG, role: 'owner',
        sessionId: 's1', totpVerified,
      },
    };
  }

  it('rejects with action+digest, then consumes the confirmation once', () => {
    const { store, assure } = setup();
    assure();
    const guard = new SensitiveActionGuard(new Reflector(), store);
    let details: Record<string, unknown> = {};
    try {
      guard.canActivate(context(request()));
    } catch (error) {
      details = (error as {
        getResponse(): { error: { details: Record<string, unknown> } };
      }).getResponse().error.details;
    }
    expect(details.identityCode).toBe('sensitive_confirmation_required');
    expect(details.action).toBe('audit-logs.view');
    store.sessionGate.createConfirmation({
      userId: 'u1', sessionId: 's1', organizationId: ORG, role: 'owner',
      action: 'audit-logs.view',
      payloadDigest: details.payloadDigest as string,
    });
    expect(guard.canActivate(context(request()))).toBe(true);
    // Replay of the same request needs a new confirmation.
    expect(() => guard.canActivate(context(request()))).toThrow();
  });

  it('non-enrolled non-privileged principal keeps the old bar', () => {
    const { store } = setup('participant');
    const guard = new SensitiveActionGuard(new Reflector(), store);
    const req = request(false);
    req.humanPrincipal.role = 'participant' as never;
    expect(guard.canActivate(context(req))).toBe(true);
  });
});

describe('SessionActionsService.confirmSensitive', () => {
  function session(): IdentitySession {
    return {
      sessionId: 's1', sessionToken: 'sim', userId: 'u1',
      email: 'u1@example.test', emailVerified: true, displayName: null,
      totpVerified: true, activeOrganizationId: ORG,
      createdAt: new Date(), expiresAt: new Date(Date.now() + 3600_000),
    };
  }

  function service(ok: boolean) {
    const clock = makeFakeClock();
    const store = new IdentityStoreService(null, clock, [membership('owner')]);
    store.recordAssurance('s1', {
      userId: 'u1', organizationId: ORG, role: 'owner', method: 'totp',
    });
    const auditRows: Array<Record<string, unknown>> = [];
    const provider = {
      verifyTotp: jest.fn(async () => ({
        ok, status: ok ? 200 : 401, setCookies: [],
        session: ok ? session() : null,
      })),
    } as unknown as IdentityProvider;
    const core = new IdentityService(provider, store, {
      record: async (input) => { auditRows.push(input as never); },
    });
    const identity = new SessionActionsService(
      provider, store, core, clock);
    return { clock, store, identity, auditRows };
  }

  const input = (digest: string) => ({
    code: '123456', method: 'totp' as const,
    action: 'audit-logs.view', payloadDigest: digest,
  });

  it('mints a bound confirmation and audits granted, metadata only', async () => {
    const { store, identity, auditRows } = service(true);
    const digest = store.sessionGate.payloadDigest(
      'audit-logs.view', 'GET', {}, {}, null);
    const out = await identity.confirmSensitive(session(), {}, input(digest));
    expect(out.expiresAt).toBeTruthy();
    expect(store.sessionGate.consumeConfirmation({
      userId: 'u1', sessionId: 's1', organizationId: ORG, role: 'owner',
      action: 'audit-logs.view', payloadDigest: digest,
    })).toBe(true);
    expect(auditRows).toMatchObject([{
      action: 'identity.sensitive_confirmation',
      metadata: { action: 'audit-logs.view', result: 'granted' },
    }]);
    expect(JSON.stringify(auditRows)).not.toContain('123456');
  });

  it('wrong code mints nothing and audits rejected', async () => {
    const { store, identity, auditRows } = service(false);
    const digest = store.sessionGate.payloadDigest(
      'audit-logs.view', 'GET', {}, {}, null);
    await expect(identity.confirmSensitive(session(), {}, input(digest)))
      .rejects.toMatchObject({ status: 401 });
    expect(store.sessionGate.consumeConfirmation({
      userId: 'u1', sessionId: 's1', organizationId: ORG, role: 'owner',
      action: 'audit-logs.view', payloadDigest: digest,
    })).toBe(false);
    expect(auditRows).toMatchObject([{
      metadata: { result: 'rejected' },
    }]);
  });

  it('unknown action is a validation error before code verify', async () => {
    const { identity } = service(true);
    await expect(identity.confirmSensitive(session(), {}, {
      ...input('a'.repeat(64)), action: 'nope.nope',
    })).rejects.toMatchObject({ status: 422 });
  });

  it('failed code entry locks out after 10 failures', async () => {
    const { store, identity } = service(false);
    const digest = store.sessionGate.payloadDigest(
      'audit-logs.view', 'GET', {}, {}, null);
    for (let i = 0; i < 10; i++) {
      await expect(identity.confirmSensitive(session(), {}, input(digest)))
        .rejects.toMatchObject({ status: 401 });
    }
    await expect(identity.confirmSensitive(session(), {}, input(digest)))
      .rejects.toMatchObject({ status: 429 });
  });
});
