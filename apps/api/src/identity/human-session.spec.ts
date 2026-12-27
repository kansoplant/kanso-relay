/**
 * Slice 4 human routing contract: guard matrix (cookie/Bearer/
 * both × gate states), CSRF on cookie mutations, landing
 * capability per role, middleware dual-credential + CSRF rules.
 * Simulated sessions only.
 */
import type { ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IdentityController } from './identity.controller';
import { IdentityModule } from './identity.module';
import { loadIdentityConfig } from './identity-config';
import { routingCapability } from './human-principal';
import {
  hasAuthorizationHeader,
  hasSessionCookie,
  HumanSessionGuard,
  type HumanRequest,
} from './human-session.guard';
import { IdentityMiddleware } from './identity.middleware';
import type { IdentitySession } from './identity-provider';
import type { ResolvedPrincipal } from './identity.service';
import {
  DEFAULT_ORGANIZATION_ID,
  type OrganizationRole,
} from './identity.types';

const ORG = DEFAULT_ORGANIZATION_ID;
const COOKIE = '__Secure-better-auth.session_token=sim-token';

function session(): IdentitySession {
  return {
    sessionId: 'sess-1',
    sessionToken: 'sim-token',
    userId: 'user-1',
    email: 'a@example.test',
    emailVerified: true,
    displayName: 'A',
    totpVerified: true,
    activeOrganizationId: ORG,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3600_000),
  };
}

function resolved(
  role: OrganizationRole | null,
  gateCode: ResolvedPrincipal['gate']['code'] = 'ok',
): ResolvedPrincipal {
  return {
    session: session(),
    membership: role
      ? {
          organizationId: ORG,
          userId: 'user-1',
          role,
          status: gateCode === 'account_locked' ? 'locked' : 'active',
        }
      : null,
    memberships: [],
    gate: {
      ok: gateCode === 'ok',
      code: gateCode,
      role,
      organizationId: role ? ORG : null,
    },
  };
}

function config(enabled = true) {
  return loadIdentityConfig({}, {
    enabled,
    secret: 's'.repeat(40),
    baseUrl: 'https://relay.example.test',
    outboxKey: 'ab'.repeat(32),
  });
}

function guardWith(res: ResolvedPrincipal, enabled = true) {
  const identity = {
    resolvePrincipal: jest.fn().mockResolvedValue(res),
    touchActivity: jest.fn(),
  };
  return {
    identity,
    guard: new HumanSessionGuard(identity as never, config(enabled)),
  };
}

function context(req: Partial<HumanRequest>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
}

function request(
  headers: Record<string, string>,
  method = 'GET',
  withSession = true,
): Partial<HumanRequest> {
  return {
    method,
    headers,
    identitySession: withSession ? session() : null,
  } as Partial<HumanRequest>;
}

describe('credential detection', () => {
  it('detects session cookie and authorization presence', () => {
    expect(hasSessionCookie({ cookie: COOKIE })).toBe(true);
    expect(hasSessionCookie({ cookie: 'other=1' })).toBe(false);
    expect(hasSessionCookie({})).toBe(false);
    expect(hasAuthorizationHeader({ authorization: 'Bearer kv_x' })).toBe(true);
    expect(hasAuthorizationHeader({})).toBe(false);
  });
});

describe('HumanSessionGuard matrix', () => {
  it('cookie-only authorized session attaches tenant-bound principal', async () => {
    const { guard } = guardWith(resolved('participant'));
    const req = request({ cookie: COOKIE });
    await expect(guard.canActivate(context(req))).resolves.toBe(true);
    expect(req.humanPrincipal).toMatchObject({
      kind: 'human', userId: 'user-1', organizationId: ORG,
      role: 'participant',
    });
  });

  it('cookie + Bearer is rejected fail-closed, never combined', async () => {
    const { guard, identity } = guardWith(resolved('owner'));
    const req = request({
      cookie: COOKIE,
      authorization: 'Bearer kv_sim',
    });
    await expect(guard.canActivate(context(req)))
      .rejects.toMatchObject({ status: 403 });
    expect(identity.resolvePrincipal).not.toHaveBeenCalled();
    expect(req.humanPrincipal).toBeUndefined();
  });

  it('Bearer-only and no-session are 401 human_session_required', async () => {
    const { guard } = guardWith(resolved('owner'));
    await expect(guard.canActivate(
      context(request({ authorization: 'Bearer kv_sim' }, 'GET', false))))
      .rejects.toMatchObject({ status: 401 });
    await expect(guard.canActivate(
      context(request({}, 'GET', false))))
      .rejects.toMatchObject({ status: 401 });
  });

  it('gate states are 403 with stable identityCode', async () => {
    for (const [role, code] of [
      [null, 'no_membership'],
      ['owner', 'totp_enrollment_required'],
      ['admin', 'step_up_required'],
      ['participant', 'account_locked'],
    ] as const) {
      const { guard } = guardWith(resolved(role, code));
      const error = await guard.canActivate(
        context(request({ cookie: COOKIE }))).catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 403 });
      expect(JSON.stringify(
        (error as { getResponse: () => unknown }).getResponse()))
        .toContain(code);
    }
  });

  it('identity disabled is 404, not an open route', async () => {
    const { guard } = guardWith(resolved('owner'), false);
    await expect(guard.canActivate(context(request({ cookie: COOKIE }))))
      .rejects.toMatchObject({ status: 404 });
  });

  it('cookie mutations require CSRF origin proof; reads do not', async () => {
    const { guard } = guardWith(resolved('participant'));
    await expect(guard.canActivate(
      context(request({ cookie: COOKIE }, 'POST'))))
      .rejects.toMatchObject({ status: 403 });
    await expect(guard.canActivate(context(request(
      { cookie: COOKIE, origin: 'https://evil.example.test' }, 'POST'))))
      .rejects.toMatchObject({ status: 403 });
    await expect(guard.canActivate(context(request(
      { cookie: COOKIE, origin: 'https://relay.example.test' }, 'POST'))))
      .resolves.toBe(true);
    await expect(guard.canActivate(context(request(
      { cookie: COOKIE, 'sec-fetch-site': 'same-origin' }, 'DELETE'))))
      .resolves.toBe(true);
    await expect(guard.canActivate(
      context(request({ cookie: COOKIE }, 'GET')))).resolves.toBe(true);
  });
});

describe('landing capability', () => {
  it('participant/admin/owner land in Messages, monitor in Monitor', () => {
    for (const role of ['participant', 'admin', 'owner'] as const) {
      const cap = routingCapability(session(), resolved(role));
      expect(cap).toMatchObject({
        landing: 'messages', canMessages: true, canSendMessage: true,
        canMonitor: true,
        organizationId: ORG, gate: 'ok',
      });
    }
    expect(routingCapability(session(), resolved('monitor')))
      .toMatchObject({
        landing: 'monitor', canMessages: false, canSendMessage: false,
        canMonitor: true,
        monitorScope: 'granted',
      });
    expect(routingCapability(session(), resolved('owner')).monitorScope)
      .toBe('agent-agent-default');
    expect(routingCapability(session(), resolved('admin')).monitorScope)
      .toBe('granted');
  });

  it('gate-blocked capability routes but grants no content access', () => {
    const cap = routingCapability(
      session(), resolved('owner', 'step_up_required'));
    expect(cap).toMatchObject({
      landing: 'messages', gate: 'step_up_required',
      canMessages: false, canSendMessage: false,
      canMonitor: false, monitorScope: 'none',
    });
    expect(routingCapability(session(), resolved(null, 'no_membership')))
      .toMatchObject({
        landing: null, role: null, organizationId: null,
        canSendMessage: false,
      });
  });
});

describe('IdentityMiddleware dual-credential + CSRF', () => {
  function middleware() {
    const provider = {
      getSession: jest.fn().mockResolvedValue(session()),
      revokeSessionToken: jest.fn(),
      handleAuthRequest: jest.fn(),
    };
    const store = {
      listMemberships: jest.fn().mockResolvedValue([{
        organizationId: ORG, userId: 'user-1',
        role: 'participant', status: 'active',
      }]),
      sessionGate: { clearSession: jest.fn() },
    };
    return new IdentityMiddleware(
      config(), provider as never, store as never);
  }

  async function run(
    mw: IdentityMiddleware,
    method: string,
    url: string,
    headers: Record<string, string>,
  ) {
    const req = {
      method, originalUrl: url, headers, url,
    } as never;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();
    await mw.use(req, res as never, next);
    return { res, next };
  }

  it('rejects cookie+Bearer on Bearer routes and human routes alike', async () => {
    const mw = middleware();
    for (const url of ['/viewer/monitor', '/human/monitor', '/identity/me']) {
      const { res, next } = await run(mw, 'GET', url, {
        cookie: COOKIE, authorization: 'Bearer kv_sim',
      });
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(JSON.stringify(res.json.mock.calls))
        .toContain('dual_credential_rejected');
    }
  });

  it('Bearer-only agent traffic passes through untouched', async () => {
    const { next } = await run(middleware(), 'GET', '/viewer/monitor', {
      authorization: 'Bearer kv_sim',
    });
    expect(next).toHaveBeenCalled();
  });

  it('cookie mutation without origin proof is CSRF-rejected', async () => {
    const mw = middleware();
    const blocked = await run(mw, 'POST', '/identity/step-up', {
      cookie: COOKIE,
    });
    expect(blocked.next).not.toHaveBeenCalled();
    expect(JSON.stringify(blocked.res.json.mock.calls))
      .toContain('csrf_origin_rejected');
    const allowed = await run(mw, 'POST', '/identity/step-up', {
      cookie: COOKIE, origin: 'https://relay.example.test',
    });
    expect(allowed.next).toHaveBeenCalled();
    // Token-capability invite accept keeps its looser rule.
    const accept = await run(
      mw, 'POST', '/identity/invites/accept/password', { cookie: COOKIE });
    expect(accept.next).toHaveBeenCalled();
  });
});

describe('mail health + module wiring', () => {
  it('mail-health is owner/admin gate-ok only', async () => {
    const health = { transport: 'sink', deadLetter: 0, counts: [] };
    const make = (role: OrganizationRole, gate: string) =>
      new IdentityController(
        {
          routing: jest.fn().mockResolvedValue({ role, gate }),
        } as never,
        {} as never,
        { health: jest.fn().mockResolvedValue(health) } as never,
        { enabled: true, mailEnabled: true, googleClientId: 'x' } as never,
      );
    const req = { identitySession: session() } as never;
    await expect(make('owner', 'ok').mailHealth(req)).resolves.toEqual(health);
    await expect(make('participant', 'ok').mailHealth(req))
      .rejects.toMatchObject({ status: 403 });
    await expect(make('admin', 'step_up_required').mailHealth(req))
      .rejects.toMatchObject({ status: 403 });
  });

  it('capabilities expose booleans only; kill switch hides fallback', () => {
    const make = (mailEnabled: boolean) => new IdentityController(
      {} as never, {} as never, {} as never,
      { enabled: true, mailEnabled, googleClientId: null } as never);
    expect(make(false).capabilities()).toEqual({
      identityEnabled: true, mailEnabled: false,
      googleAvailable: false, viewerFallbackEnabled: true,
    });
    process.env.VIEWER_FALLBACK_ENABLED = 'false';
    try {
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(false);
      process.env.VIEWER_FALLBACK_REENABLE_UNTIL =
        new Date(Date.now() + 60_000).toISOString();
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(true);
      process.env.VIEWER_FALLBACK_REENABLE_UNTIL =
        new Date(Date.now() - 60_000).toISOString();
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(false);
      // Re-enable window is capped at 24h in code: a timestamp
      // further out fails closed instead of reopening for days.
      process.env.VIEWER_FALLBACK_REENABLE_UNTIL =
        new Date(Date.now() + 24 * 3600_000 - 60_000).toISOString();
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(true);
      process.env.VIEWER_FALLBACK_REENABLE_UNTIL =
        new Date(Date.now() + 24 * 3600_000 + 60_000).toISOString();
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(false);
      process.env.VIEWER_FALLBACK_REENABLE_UNTIL = 'not-a-date';
      expect(make(true).capabilities().viewerFallbackEnabled).toBe(false);
    } finally {
      delete process.env.VIEWER_FALLBACK_ENABLED;
      delete process.env.VIEWER_FALLBACK_REENABLE_UNTIL;
    }
  });

  it('guard resolves IdentityService/config from the global module', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [IdentityModule.register({ config: { enabled: false } })],
      providers: [HumanSessionGuard],
    }).compile();
    expect(moduleRef.get(HumanSessionGuard)).toBeInstanceOf(HumanSessionGuard);
    await moduleRef.close();
  });
});
