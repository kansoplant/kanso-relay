/**
 * Settings S2 unit contract (plan v0.4 §5): Owner-only policy on
 * every endpoint, cross-tenant non-disclosure, strict bodies
 * (client never chooses scope/tenant), audit-first atomicity
 * (audit failure rolls back), concurrent rotate single-winner,
 * revoke/suspend idempotency, 120/min tenant+user rate limit.
 * Simulated principals/memberships only.
 */
import type { ExecutionContext } from '@nestjs/common';
import type { HumanPrincipal } from './human-principal';
import { HumanSessionGuard, type HumanRequest } from './human-session.guard';
import { loadIdentityConfig } from './identity-config';
import { IdentityStoreService } from './identity-store.service';
import {
  DEFAULT_ORGANIZATION_ID, makeFakeClock, type OrganizationRole,
} from './identity.types';
import { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { SettingsAgentsController } from './settings-agents.controller';
import { SettingsAgentsService } from './settings-agents.service';
import { InviteError } from './invite.types';

const ORG = DEFAULT_ORGANIZATION_ID;
const ORG_B = '00000000-0000-4000-8000-000000000002';

function principal(
  role: OrganizationRole, userId = `user-${role}`,
  organizationId = ORG,
): HumanPrincipal {
  return {
    kind: 'human', userId, email: `${userId}@example.test`,
    displayName: null, organizationId, role, sessionId: 'sess-1', totpVerified: true,
  };
}

function setup(auditWriter?: ConstructorParameters<
  typeof MemorySettingsAgentsStore>[1]) {
  const clock = makeFakeClock();
  const identityStore = new IdentityStoreService(null, clock, [
    { organizationId: ORG, userId: 'user-owner', role: 'owner', status: 'active' },
    { organizationId: ORG, userId: 'user-owner2', role: 'owner', status: 'active' },
    { organizationId: ORG, userId: 'user-admin', role: 'admin', status: 'active' },
    { organizationId: ORG, userId: 'user-participant', role: 'participant', status: 'active' },
    { organizationId: ORG, userId: 'user-monitor', role: 'monitor', status: 'active' },
    { organizationId: ORG_B, userId: 'user-foreign', role: 'owner', status: 'active' },
  ]);
  const store = new MemorySettingsAgentsStore(identityStore, auditWriter);
  const service = new SettingsAgentsService(store, clock);
  return { clock, identityStore, store, service, owner: principal('owner') };
}

async function expectError(
  promise: Promise<unknown>, status: number, identityCode?: string,
): Promise<void> {
  const err = await promise.catch((e: unknown) => e) as unknown as {
    getStatus(): number;
    getResponse(): { error: { details?: Record<string, unknown> } };
  };
  expect(err.getStatus()).toBe(status);
  if (identityCode) {
    expect(err.getResponse().error.details?.identityCode)
      .toBe(identityCode);
  }
}

describe('Settings agents happy path + audit', () => {
  it('create/list/get/suspend/reactivate with audit-first rows', async () => {
    const { service, store, owner } = setup();
    const agent = await service.createAgent(owner, {
      handle: 'muse-test', displayName: ' Test Agent ',
      title: ' Content Marketing Specialist ',
    });
    expect(agent).toMatchObject({
      handle: 'muse-test', displayName: 'Test Agent',
      title: 'Content Marketing Specialist', status: 'active',
    });
    expect((await service.listAgents(owner, {})).data).toHaveLength(1);
    expect((await service.getAgent(owner, agent.id)).id).toBe(agent.id);
    expect((await service.suspendAgent(owner, agent.id, {})).status)
      .toBe('suspended');
    // Idempotent: second suspend adds no audit row.
    const auditsAfterSuspend = store.auditLog().length;
    await service.suspendAgent(owner, agent.id, {});
    expect(store.auditLog()).toHaveLength(auditsAfterSuspend);
    expect((await service.reactivateAgent(owner, agent.id, {})).status)
      .toBe('active');
    expect(store.auditLog().map((a) => a.action)).toEqual([
      'agent.create', 'agent.suspend', 'agent.update',
    ]);
    expect(store.auditLog()[0]).toMatchObject({
      tenantId: ORG, actor: 'human:user-owner', targetType: 'agent',
      targetId: agent.id,
      metadata: { handle: 'muse-test', via: 'settings' },
    });
  });

  it('issue shows plaintext once; list shows prefix/status only', async () => {
    const { service, store, owner } = setup();
    const agent = await service.createAgent(owner, { handle: 'muse-test' });
    const issued = await service.issueToken(owner, agent.id, {});
    expect(issued.token).toMatch(/^kr_[0-9a-f]{64}$/);
    expect(issued.scope).toBe('messaging');
    const list = await service.listTokens(owner, agent.id, {});
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      tokenPrefix: issued.tokenPrefix, scope: 'messaging',
      status: 'active', lastUsedAt: null,
    });
    expect(JSON.stringify(list)).not.toContain(issued.token);
    expect(JSON.stringify(store.auditLog())).not.toContain(issued.token);
    // Audit metadata key avoids the sanitizer's 'token' substring.
    expect(store.auditLog().find((a) => a.action === 'token.issue')
      ?.metadata).toMatchObject({ scope: 'messaging', via: 'settings' });
    const rotated = await service.rotateToken(owner, issued.tokenId, {});
    expect(rotated.rotatedTokenId).toBe(issued.tokenId);
    expect(rotated.token).not.toBe(issued.token);
    const after = await service.listTokens(owner, agent.id, {});
    expect(after.data.map((t) => t.status).sort())
      .toEqual(['active', 'revoked']);
    const revoked = await service.revokeToken(owner, rotated.tokenId, {});
    expect(revoked.status).toBe('revoked');
    const audits = store.auditLog().length;
    await service.revokeToken(owner, rotated.tokenId, {});
    expect(store.auditLog()).toHaveLength(audits);
    expect(store.auditLog().find((a) => a.action === 'token.rotate')
      ?.metadata).toMatchObject({ rotatedId: issued.tokenId });
    await expectError(
      service.rotateToken(owner, rotated.tokenId, {}), 409);
  });

  it('list/get carry the effective code count for the card', async () => {
    const { service, store, owner } = setup();
    const agent = store.seedAgent(ORG, 'muse-counted');
    store.seedToken(agent);
    store.seedToken(agent, { scope: 'admin' });
    store.seedToken(agent, { revokedAt: new Date() });
    store.seedToken(agent, {
      expiresAt: new Date(Date.now() - 1000),
    });
    const other = store.seedAgent(ORG, 'muse-empty');
    const list = await service.listAgents(owner, {});
    expect(list.data.find((a) => a.id === agent.id)?.activeTokenCount)
      .toBe(2);
    expect(list.data.find((a) => a.id === other.id)?.activeTokenCount)
      .toBe(0);
    expect((await service.getAgent(owner, agent.id)).activeTokenCount)
      .toBe(2);
    // Suspended keeps the count: the card reads it as locked codes.
    expect((await service.suspendAgent(owner, agent.id, {}))
      .activeTokenCount).toBe(2);
  });

  it('admin rotate is rejected, no mutation/audit; revoke still works', async () => {
    const { service, store, owner } = setup();
    const agent = store.seedAgent(ORG, 'muse-legacy');
    const legacy = store.seedToken(agent, {
      scope: 'admin', lastUsedAt: new Date('2026-12-20T00:00:00Z'),
    });
    const auditsBefore = store.auditLog().length;
    await expectError(
      service.rotateToken(owner, legacy.id, {}),
      403, 'settings_admin_token_rotate_forbidden');
    // Nothing created, old token untouched, no audit row.
    const list = await service.listTokens(owner, agent.id, {});
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      id: legacy.id, scope: 'admin', status: 'active',
      revokedAt: null, rotatedAt: null,
      lastUsedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(store.auditLog()).toHaveLength(auditsBefore);
    // Revoking an admin token in Settings stays allowed.
    const revoked = await service.revokeToken(owner, legacy.id, {});
    expect(revoked).toMatchObject({ scope: 'admin', status: 'revoked' });
    // Even revoked, admin rotate reports the stable Settings denial.
    await expectError(
      service.rotateToken(owner, legacy.id, {}),
      403, 'settings_admin_token_rotate_forbidden');
    expect(store.auditLog().filter((a) => a.action === 'token.rotate'))
      .toHaveLength(0);
  });

  it('messaging rotate preserves expiry; expired + lastUsedAt surface', async () => {
    const { service, store, owner } = setup();
    const agent = store.seedAgent(ORG, 'muse-legacy');
    const expiresAt = new Date(Date.now() + 86_400_000);
    const legacy = store.seedToken(agent, {
      expiresAt, lastUsedAt: new Date('2026-12-20T00:00:00Z'),
    });
    const rotated = await service.rotateToken(owner, legacy.id, {});
    expect(rotated.scope).toBe('messaging');
    expect(rotated.expiresAt).toBe(expiresAt.toISOString());
    const stale = store.seedToken(agent, {
      expiresAt: new Date(Date.now() - 1000),
    });
    const list = await service.listTokens(owner, agent.id, {});
    expect(list.data.find((t) => t.id === stale.id)?.status)
      .toBe('expired');
    expect(list.data.find((t) => t.id === legacy.id)?.lastUsedAt)
      .toBe('2026-12-20T00:00:00.000Z');
  });
});

describe('Settings agents negative matrix', () => {
  it('admin/participant/monitor are denied on every endpoint', async () => {
    const { service, store, owner } = setup();
    const agent = await service.createAgent(owner, { handle: 'muse-test' });
    const issued = await service.issueToken(owner, agent.id, {});
    for (const role of ['admin', 'participant', 'monitor'] as const) {
      const caller = principal(role);
      const calls = [
        service.listAgents(caller, {}),
        service.getAgent(caller, agent.id),
        service.createAgent(caller, { handle: 'muse-nope' }),
        service.suspendAgent(caller, agent.id, {}),
        service.reactivateAgent(caller, agent.id, {}),
        service.listTokens(caller, agent.id, {}),
        service.issueToken(caller, agent.id, {}),
        service.rotateToken(caller, issued.tokenId, {}),
        service.revokeToken(caller, issued.tokenId, {}),
      ];
      for (const call of calls) {
        await expectError(call, 403, 'settings_agents_forbidden');
      }
    }
    expect(store.hasAgentHandle('muse-nope')).toBe(false);
    expect((await service.getAgent(owner, agent.id)).status).toBe('active');
  });

  it('role lost after the guard still denies (store re-read)', async () => {
    const { service, identityStore, owner } = setup();
    await identityStore.upsertMembership({
      organizationId: ORG, userId: owner.userId,
      role: 'admin', status: 'active',
    });
    await expectError(
      service.listAgents(owner, {}), 403, 'settings_agents_forbidden');
    await expectError(
      service.createAgent(owner, { handle: 'muse-nope' }),
      403, 'settings_agents_forbidden');
  });

  it('cross-tenant rows are 404 on every endpoint, list excludes', async () => {
    const { service, store, owner } = setup();
    const foreign = store.seedAgent(ORG_B, 'muse-foreign');
    const foreignToken = store.seedToken(foreign);
    const calls = [
      service.getAgent(owner, foreign.id),
      service.suspendAgent(owner, foreign.id, {}),
      service.reactivateAgent(owner, foreign.id, {}),
      service.listTokens(owner, foreign.id, {}),
      service.issueToken(owner, foreign.id, {}),
      service.rotateToken(owner, foreignToken.id, {}),
      service.revokeToken(owner, foreignToken.id, {}),
    ];
    for (const call of calls) await expectError(call, 404);
    // Cross-tenant admin token: 404, never the admin-rotate denial.
    const foreignAdmin = store.seedToken(foreign, { scope: 'admin' });
    await expectError(
      service.rotateToken(owner, foreignAdmin.id, {}), 404);
    expect((await service.listAgents(owner, {})).data).toHaveLength(0);
  });

  it('strict bodies: scope/tenant smuggling and bad fields are 422', async () => {
    const { service, owner } = setup();
    const agent = await service.createAgent(owner, { handle: 'muse-test' });
    await expectError(
      service.issueToken(owner, agent.id, { scope: 'admin' }), 422);
    await expectError(
      service.createAgent(owner, { handle: 'muse-x', tenantId: ORG_B }),
      422);
    await expectError(
      service.createAgent(owner, { handle: 'Bad Handle' }), 422);
    await expectError(
      service.createAgent(owner, {
        handle: 'muse-y', title: 'x'.repeat(129),
      }), 422);
    await expectError(
      service.createAgent(owner, { handle: 'muse-test' }), 409);
    await expectError(
      service.suspendAgent(owner, agent.id, { status: 'active' }), 422);
    const err = await service.issueToken(owner, agent.id, { scope: 'admin' })
      .catch((e: unknown) => e) as InviteError;
    expect((err.getResponse() as {
      error: { details: { field: string } };
    }).error.details.field).toBe('scope');
  });

  it('dual credential cookie+Bearer is 403 before any trust', async () => {
    const config = loadIdentityConfig({}, {
      enabled: true, secret: 'simulated-secret-value-0123456789',
      baseUrl: 'https://relay.example.test',
      outboxKey: 'ab'.repeat(32),
    });
    const identity = { resolvePrincipal: jest.fn() };
    const guard = new HumanSessionGuard(identity as never, config);
    const req = {
      method: 'GET',
      headers: {
        cookie: '__Secure-better-auth.session_token=sim',
        authorization: 'Bearer kr_simulated',
      },
      identitySession: null,
    } as Partial<HumanRequest>;
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as never as ExecutionContext;
    await expectError(
      guard.canActivate(ctx), 403, 'dual_credential_rejected');
    expect(identity.resolvePrincipal).not.toHaveBeenCalled();
  });
});

describe('Settings agents atomicity + concurrency', () => {
  it('audit is written before the mutation lands (ES-16)', async () => {
    let handleAtAudit: boolean | null = null;
    const holder: { store?: MemorySettingsAgentsStore } = {};
    const { service, store, owner } = setup(() => {
      handleAtAudit = holder.store?.hasAgentHandle('muse-order') ?? null;
    });
    holder.store = store;
    await service.createAgent(owner, { handle: 'muse-order' });
    expect(handleAtAudit).toBe(false);
    expect(store.hasAgentHandle('muse-order')).toBe(true);
  });

  it('audit failure rolls back create/suspend/issue/rotate/revoke', async () => {
    const failing = () => { throw new Error('audit down'); };
    {
      const { service, store, owner } = setup(failing);
      await expect(service.createAgent(owner, { handle: 'muse-x' }))
        .rejects.toThrow('audit down');
      expect(store.hasAgentHandle('muse-x')).toBe(false);
    }
    {
      const { service, store, owner } = setup(failing);
      const agent = store.seedAgent(ORG, 'muse-x');
      const token = store.seedToken(agent);
      await expect(service.suspendAgent(owner, agent.id, {}))
        .rejects.toThrow('audit down');
      expect((await service.getAgent(owner, agent.id)).status)
        .toBe('active');
      await expect(service.issueToken(owner, agent.id, {}))
        .rejects.toThrow('audit down');
      await expect(service.rotateToken(owner, token.id, {}))
        .rejects.toThrow('audit down');
      await expect(service.revokeToken(owner, token.id, {}))
        .rejects.toThrow('audit down');
      const tokens = await service.listTokens(owner, agent.id, {});
      expect(tokens.data).toHaveLength(1);
      expect(tokens.data[0].status).toBe('active');
    }
  });

  it('concurrent rotate: exactly one wins, loser gets 409', async () => {
    const { service, store, owner } = setup();
    const agent = await service.createAgent(owner, { handle: 'muse-test' });
    const issued = await service.issueToken(owner, agent.id, {});
    const results = await Promise.allSettled([
      service.rotateToken(owner, issued.tokenId, {}),
      service.rotateToken(owner, issued.tokenId, {}),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled'))
      .toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as
      PromiseRejectedResult;
    expect((loser.reason as InviteError).getStatus()).toBe(409);
    const tokens = await service.listTokens(owner, agent.id, {});
    expect(tokens.data.filter((t) => t.status === 'active'))
      .toHaveLength(1);
    expect(store.auditLog().filter((a) => a.action === 'token.rotate'))
      .toHaveLength(1);
  });
});

describe('Settings agents rate limit (120/min tenant+user)', () => {
  it('threshold, no mutation while limited, key separation, reset', async () => {
    const { service, store, clock, owner } = setup();
    for (let i = 0; i < 120; i += 1) {
      await service.listAgents(owner, {});
    }
    const err = await service.createAgent(owner, { handle: 'muse-late' })
      .catch((e: unknown) => e) as InviteError;
    expect(err.getStatus()).toBe(429);
    const details = (err.getResponse() as {
      error: { details: { identityCode: string; retryAfterSeconds: number } };
    }).error.details;
    expect(details.identityCode).toBe('rate_limited');
    expect(details.retryAfterSeconds).toBeGreaterThan(0);
    expect(details.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(store.hasAgentHandle('muse-late')).toBe(false);
    // Separate keys: another owner in the tenant, and another tenant.
    await service.listAgents(principal('owner', 'user-owner2'), {});
    await service.listAgents(
      principal('owner', 'user-foreign', ORG_B), {});
    // Window reset frees the original key.
    clock.advance(60_000);
    await service.listAgents(owner, {});
    const created = await service.createAgent(owner, { handle: 'muse-late' });
    expect(created.handle).toBe('muse-late');
  });

  it('controller surfaces Retry-After header on 429', async () => {
    const limited = {
      listAgents: jest.fn(async () => {
        throw new InviteError(429, 'rate_limited', 'Too many requests', {
          retryAfterSeconds: 42,
        });
      }),
    };
    const controller = new SettingsAgentsController(limited as never);
    const headers: Record<string, string> = {};
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };
    await expect(controller.listAgents(
      principal('owner'), {}, res as never)).rejects.toThrow();
    expect(headers['retry-after']).toBe('42');
  });
});
