/**
 * Settings S3a/S3b unit contract (plan v0.4 §3 S3a/S3b + §5):
 * allowlist Owner-only with default-open semantics (0→1 closes,
 * 1→0 widens), Admin reads audit only, Participant/Monitor get
 * nothing, cross-tenant non-disclosure, exact audit filters with
 * stable pagination and no content, audit-first atomicity,
 * 120/min tenant+user rate limit, read-only kv_ fallback status.
 * Simulated principals/memberships only.
 */
import type { HumanPrincipal } from './human-principal';
import { IdentityStoreService } from './identity-store.service';
import {
  DEFAULT_ORGANIZATION_ID, makeFakeClock, type OrganizationRole,
} from './identity.types';
import { InviteRateLimiter } from './invite-http';
import { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { MemorySettingsSecurityStore } from './memory-settings-security-store';
import { viewerFallbackStatus } from './settings-security.dto';
import { SettingsSecurityService } from './settings-security.service';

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

function setup(options: {
  auditWriter?: ConstructorParameters<
    typeof MemorySettingsSecurityStore>[2];
  env?: NodeJS.ProcessEnv;
} = {}) {
  const clock = makeFakeClock();
  const identityStore = new IdentityStoreService(null, clock, [
    { organizationId: ORG, userId: 'user-owner', role: 'owner', status: 'active' },
    { organizationId: ORG, userId: 'user-owner2', role: 'owner', status: 'active' },
    { organizationId: ORG, userId: 'user-admin', role: 'admin', status: 'active' },
    { organizationId: ORG, userId: 'user-participant', role: 'participant', status: 'active' },
    { organizationId: ORG, userId: 'user-monitor', role: 'monitor', status: 'active' },
    { organizationId: ORG_B, userId: 'user-foreign', role: 'owner', status: 'active' },
  ]);
  const agents = new MemorySettingsAgentsStore(identityStore);
  const store = new MemorySettingsSecurityStore(
    identityStore, agents, options.auditWriter);
  const limiter = new InviteRateLimiter(clock);
  const service = new SettingsSecurityService(
    store, clock, limiter, options.env ?? {});
  const sender = agents.seedAgent(ORG, 'muse-sender');
  const recipient = agents.seedAgent(ORG, 'muse-recipient');
  const other = agents.seedAgent(ORG, 'muse-other');
  const foreign = agents.seedAgent(ORG_B, 'muse-foreign');
  return {
    clock, identityStore, agents, store, service, limiter,
    sender, recipient, other, foreign,
    owner: principal('owner'), admin: principal('admin'),
    participant: principal('participant'), monitor: principal('monitor'),
  };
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

describe('allowlist default-open semantics', () => {
  it('0→1 closes the list, 1→0 widens back to everyone', async () => {
    const { service, store, owner, sender, recipient, other } = setup();
    expect((await service.listAllowlist(owner, {})).total).toBe(0);

    const first = await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    expect(first).toMatchObject({
      senderHandle: 'muse-sender', recipientHandle: 'muse-recipient',
      senderEntryCount: 1, isLastForSender: true,
    });
    const second = await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: other.id,
    });
    expect(second.senderEntryCount).toBe(2);
    expect(second.isLastForSender).toBe(false);
    const list = await service.listAllowlist(owner, {
      senderAgentId: sender.id,
    });
    expect(list.total).toBe(2);
    expect(list.data.every((r) => r.senderEntryCount === 2)).toBe(true);

    const removedOne = await service.removeAllowlist(
      owner, sender.id, other.id);
    expect(removedOne).toEqual({ removed: true, senderEntryCount: 1 });
    // Removing the last row widens: sender is default-open again.
    const removedLast = await service.removeAllowlist(
      owner, sender.id, recipient.id);
    expect(removedLast).toEqual({ removed: true, senderEntryCount: 0 });
    expect((await service.listAllowlist(owner, {})).total).toBe(0);
    // Idempotent re-remove: no extra audit row.
    const audits = store.auditLog().length;
    expect(await service.removeAllowlist(owner, sender.id, recipient.id))
      .toEqual({ removed: false, senderEntryCount: 0 });
    expect(store.auditLog()).toHaveLength(audits);
    expect(store.auditLog().map((a) => a.action)).toEqual([
      'allowlist.add', 'allowlist.add',
      'allowlist.remove', 'allowlist.remove',
    ]);
    expect(store.auditLog()[0].actor).toBe('human:user-owner');
  });

  it('duplicate 409, self 422, unknown field 422, bad uuid 422', async () => {
    const { service, owner, sender, recipient } = setup();
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    await expectError(service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    }), 409);
    await expectError(service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: sender.id,
    }), 422);
    await expectError(service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
      tenantId: ORG_B,
    }), 422);
    await expectError(service.addAllowlist(owner, {
      senderAgentId: 'nope', recipientAgentId: recipient.id,
    }), 422);
    await expectError(
      service.listAllowlist(owner, { keyword: 'muse' }), 422);
  });

  it('cross-tenant sender/recipient 404 and lists stay separate', async () => {
    const { service, owner, sender, recipient, foreign } = setup();
    await expectError(service.addAllowlist(owner, {
      senderAgentId: foreign.id, recipientAgentId: recipient.id,
    }), 404);
    await expectError(service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: foreign.id,
    }), 404);
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    const foreignOwner = principal('owner', 'user-foreign', ORG_B);
    expect((await service.listAllowlist(foreignOwner, {})).total).toBe(0);
    // Foreign remove cannot touch this tenant's row.
    expect(await service.removeAllowlist(
      foreignOwner, sender.id, recipient.id))
      .toEqual({ removed: false, senderEntryCount: 0 });
    expect((await service.listAllowlist(owner, {})).total).toBe(1);
    // Audit is tenant-scoped too.
    expect((await service.listAudit(foreignOwner, {})).total).toBe(0);
  });

  it('audit failure rolls the mutation back (add and remove)', async () => {
    let fail = true;
    const { service, store, owner, sender, recipient } = setup({
      auditWriter: () => {
        if (fail) throw new Error('audit down');
      },
    });
    await expect(service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    })).rejects.toThrow('audit down');
    expect((await service.listAllowlist(owner, {})).total).toBe(0);
    expect(store.auditLog()).toHaveLength(0);

    fail = false;
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    fail = true;
    await expect(service.removeAllowlist(owner, sender.id, recipient.id))
      .rejects.toThrow('audit down');
    expect((await service.listAllowlist(owner, {})).total).toBe(1);
  });
});

describe('allowlist counts beyond the first page', () => {
  it('senderCounts + pair filter stay exact past page size', async () => {
    const { service, agents, owner, sender, recipient, other } =
      setup();
    const filler = agents.seedAgent(ORG, 'muse-filler');
    const fresh = agents.seedAgent(ORG, 'muse-fresh');
    // 55 filler rows push the target sender's rows past the
    // default 50-row page; the fresh sender has no rows at all.
    for (let i = 0; i < 55; i += 1) {
      const bulk = agents.seedAgent(ORG, `muse-bulk-${i}`);
      await service.addAllowlist(owner, {
        senderAgentId: filler.id, recipientAgentId: bulk.id,
      });
    }
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: other.id,
    });

    const page1 = await service.listAllowlist(owner, { limit: 50 });
    expect(page1.total).toBe(57);
    expect(page1.data).toHaveLength(50);
    expect(page1.data.some((r) => r.senderAgentId === sender.id))
      .toBe(false);
    // Exact counts independent of the loaded page; the fresh
    // sender is absent, which means exactly zero (default-open),
    // never "unknown".
    expect(page1.senderCounts).toContainEqual({
      senderAgentId: filler.id, senderEntryCount: 55,
    });
    expect(page1.senderCounts).toContainEqual({
      senderAgentId: sender.id, senderEntryCount: 2,
    });
    expect(page1.senderCounts.some(
      (c) => c.senderAgentId === fresh.id)).toBe(false);

    const page2 = await service.listAllowlist(
      owner, { limit: 50, offset: 50 });
    expect(page2.data).toHaveLength(7);
    const targetRows = page2.data.filter(
      (r) => r.senderAgentId === sender.id);
    expect(targetRows).toHaveLength(2);
    expect(targetRows.every(
      (r) => r.senderEntryCount === 2 && !r.isLastForSender))
      .toBe(true);
    // Stable pagination: pages tile the list, no repeats/gaps.
    const ids = [...page1.data, ...page2.data].map((r) => r.id);
    expect(new Set(ids).size).toBe(57);

    // Exact duplicate-pair check finds the pair beyond page 1
    // and proves a missing pair absent.
    const pair = await service.listAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
      limit: 1,
    });
    expect(pair.total).toBe(1);
    expect(pair.data[0].recipientAgentId).toBe(recipient.id);
    expect((await service.listAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: fresh.id,
    })).total).toBe(0);
    expect((await service.listAllowlist(owner, {
      senderAgentId: fresh.id, recipientAgentId: recipient.id,
    })).total).toBe(0);
    await expectError(service.listAllowlist(owner, {
      recipientAgentId: 'nope',
    }), 422);
  });
});

describe('role matrix per endpoint', () => {
  it('admin: no allowlist view/edit, audit read ok, security denied', async () => {
    const { service, owner, admin, sender, recipient } = setup();
    await service.addAllowlist(owner, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    });
    await expectError(
      service.listAllowlist(admin, {}), 403,
      'settings_allowlist_forbidden');
    await expectError(service.addAllowlist(admin, {
      senderAgentId: sender.id, recipientAgentId: recipient.id,
    }), 403, 'settings_allowlist_forbidden');
    await expectError(
      service.removeAllowlist(admin, sender.id, recipient.id), 403,
      'settings_allowlist_forbidden');
    const audit = await service.listAudit(admin, {});
    expect(audit.total).toBe(1);
    expect(audit.data[0].action).toBe('allowlist.add');
    await expectError(
      service.systemSecurity(admin), 403, 'settings_security_forbidden');
    // Denied mutations changed nothing.
    expect((await service.listAllowlist(owner, {})).total).toBe(1);
  });

  it('participant and monitor are denied on every endpoint', async () => {
    const { service, participant, monitor, sender, recipient } = setup();
    for (const caller of [participant, monitor]) {
      await expectError(service.listAllowlist(caller, {}), 403,
        'settings_allowlist_forbidden');
      await expectError(service.addAllowlist(caller, {
        senderAgentId: sender.id, recipientAgentId: recipient.id,
      }), 403, 'settings_allowlist_forbidden');
      await expectError(
        service.removeAllowlist(caller, sender.id, recipient.id), 403,
        'settings_allowlist_forbidden');
      await expectError(service.listAudit(caller, {}), 403,
        'settings_audit_forbidden');
      await expectError(service.systemSecurity(caller), 403,
        'settings_security_forbidden');
    }
  });

  it('store re-reads membership: demoted owner loses access', async () => {
    const { service, identityStore, owner } = setup();
    await identityStore.upsertMembership({
      organizationId: ORG, userId: 'user-owner',
      role: 'admin', status: 'active',
    });
    // Principal still claims owner; the store check must deny.
    await expectError(service.listAllowlist(owner, {}), 403,
      'settings_allowlist_forbidden');
    await expectError(service.systemSecurity(owner), 403,
      'settings_security_forbidden');
    // Admin audit read still works after demotion.
    expect((await service.listAudit(owner, {})).total).toBe(0);
  });
});

describe('audit list filters and pagination', () => {
  it('exact actor/action/target/time filters, no content fields', async () => {
    const { service, store, owner, admin } = setup();
    const t0 = new Date('2026-12-22T00:00:00.000Z');
    store.seedAudit({
      tenantId: ORG, actor: 'muse-hanah', action: 'token.issue',
      targetType: 'token', targetId: 'tok-1', createdAt: t0,
    });
    store.seedAudit({
      tenantId: ORG, actor: 'human:user-owner', action: 'allowlist.add',
      targetType: 'allowlist', targetId: 'al-1',
      createdAt: new Date(t0.getTime() + 1000),
    });
    store.seedAudit({
      tenantId: ORG_B, actor: 'muse-hanah', action: 'token.issue',
      targetType: 'token', targetId: 'tok-2', createdAt: t0,
    });

    const all = await service.listAudit(admin, {});
    expect(all.total).toBe(2);
    expect(all.data[0].action).toBe('allowlist.add');
    expect(Object.keys(all.data[0]).sort()).toEqual([
      'action', 'actor', 'createdAt', 'id', 'targetId', 'targetType',
    ]);
    expect((await service.listAudit(admin, { actor: 'muse-hanah' })).total)
      .toBe(1);
    expect((await service.listAudit(admin, { actor: 'muse' })).total)
      .toBe(0);
    expect((await service.listAudit(admin, {
      action: 'token.issue', targetType: 'token', targetId: 'tok-1',
    })).total).toBe(1);
    // Half-open [from, to) (visual S3): a row exactly at `to`
    // is excluded, a row exactly at `from` is included.
    expect((await service.listAudit(admin, {
      from: t0.toISOString(), to: t0.toISOString(),
    })).total).toBe(0);
    expect((await service.listAudit(admin, {
      from: t0.toISOString(),
      to: new Date(t0.getTime() + 1).toISOString(),
    })).total).toBe(1);
    await expectError(service.listAudit(owner, { keyword: 'x' }), 422);
    await expectError(service.listAudit(owner, { from: 'not-a-date' }), 422);
    await expectError(service.listAudit(owner, {
      from: '2026-12-23T00:00:00.000Z', to: t0.toISOString(),
    }), 422);
  });

  it('pagination is stable across equal timestamps', async () => {
    const { service, store, admin } = setup();
    const at = new Date('2026-12-22T00:00:00.000Z');
    for (let i = 0; i < 5; i += 1) {
      store.seedAudit({
        tenantId: ORG, actor: 'system', action: `evt.${i}`,
        createdAt: at,
      });
    }
    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = await service.listAudit(admin, { limit: 2, offset });
      expect(page.total).toBe(5);
      seen.push(...page.data.map((r) => r.action));
    }
    expect(seen).toEqual(['evt.4', 'evt.3', 'evt.2', 'evt.1', 'evt.0']);
  });
});

describe('rate limit and system security status', () => {
  it('120/min tenant+user, 121st 429, other user and reset unaffected', async () => {
    const { service, clock, admin } = setup();
    for (let i = 0; i < 120; i += 1) {
      await service.listAudit(admin, {});
    }
    const err = await service.listAudit(admin, {})
      .catch((e: unknown) => e) as unknown as {
        getStatus(): number;
        getResponse(): { error: { details?: Record<string, unknown> } };
      };
    expect(err.getStatus()).toBe(429);
    expect(err.getResponse().error.details?.retryAfterSeconds)
      .toBeGreaterThan(0);
    const otherAdmin = principal('admin', 'user-admin');
    void otherAdmin;
    const owner = principal('owner');
    expect((await service.listAudit(owner, {})).total).toBe(0);
    clock.advance(60_001);
    expect((await service.listAudit(admin, {})).total).toBe(0);
  });

  it('session policy shows only chốt values with sources', async () => {
    const { service, owner } = setup();
    const status = await service.systemSecurity(owner);
    expect(status.sessionPolicy).toEqual({
      rememberDeviceDays: 30,
      totpRequiredRoles: ['owner', 'admin'],
      idleLockMinutes: 60,
      sensitiveConfirmationMinutes: 2,
    });
    expect(status.viewerFallback).toEqual({
      enabled: true, state: 'enabled', reenableUntil: null,
      readOnly: true,
    });
  });

  it('kv_ fallback status mirrors the server env rule, fail closed', () => {
    const now = Date.parse('2026-12-22T00:00:00.000Z');
    expect(viewerFallbackStatus({}, now).state).toBe('enabled');
    expect(viewerFallbackStatus(
      { VIEWER_FALLBACK_ENABLED: 'false' }, now))
      .toMatchObject({ enabled: false, state: 'disabled' });
    const soon = new Date(now + 3600_000).toISOString();
    expect(viewerFallbackStatus({
      VIEWER_FALLBACK_ENABLED: 'false',
      VIEWER_FALLBACK_REENABLE_UNTIL: soon,
    }, now)).toMatchObject({
      enabled: true, state: 'temporarily-reenabled',
      reenableUntil: soon,
    });
    const tooFar = new Date(now + 25 * 3600_000).toISOString();
    expect(viewerFallbackStatus({
      VIEWER_FALLBACK_ENABLED: '0',
      VIEWER_FALLBACK_REENABLE_UNTIL: tooFar,
    }, now)).toMatchObject({ enabled: false, state: 'disabled' });
    expect(viewerFallbackStatus({
      VIEWER_FALLBACK_ENABLED: 'false',
      VIEWER_FALLBACK_REENABLE_UNTIL: 'garbage',
    }, now)).toMatchObject({
      enabled: false, state: 'disabled', reenableUntil: null,
    });
    const past = new Date(now - 1000).toISOString();
    expect(viewerFallbackStatus({
      VIEWER_FALLBACK_ENABLED: 'false',
      VIEWER_FALLBACK_REENABLE_UNTIL: past,
    }, now)).toMatchObject({ enabled: false, state: 'disabled' });
  });
});
