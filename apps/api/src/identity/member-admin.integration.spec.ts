/**
 * Integration (Slice 3): capabilities, thread picker search,
 * Owner-only grant administration (reason + expiry, no self-grant,
 * last-grant acknowledgement), role/lock/session management with
 * last-Owner protection, monitor invite invariant, cross-tenant
 * negatives and audit records. Simulated accounts only.
 */
import {
  HEADERS, cookieJar, createIdentityHarness, type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('member admin integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let adminCookie: string;
  let partCookie: string;
  let ownerId: string;
  let owner2Id: string;
  let adminId: string;
  let partId: string;
  let raceId: string;
  let monitorId: string;
  let foreignOwnerId: string;
  let threadA: string;
  let threadB: string;
  let foreignThread: string;

  const req = async (method: string, path: string,
    options: { cookie?: string; body?: unknown } = {}) => {
    const res = await fetch(`${h.base}${path}`, {
      method,
      headers: { ...HEADERS,
        ...(options.cookie ? { cookie: options.cookie } : {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json & {
      error?: { details?: { identityCode?: string } };
    };
    const retry = await h.retrySensitive({
      cookie: options.cookie, method, path, body: options.body,
      headers: (options as { headers?: Record<string, string> }).headers,
      firstBody: body,
    });
    if (retry) {
      return retry as unknown as {
        status: number; body: typeof body; headers: Headers; res: Response;
      };
    }
    return { status: res.status, body, res };
  };
  const code = (r: { body: { error?: { details?: { identityCode?: string } } } }) =>
    r.body.error?.details?.identityCode;
  const expiry = () => new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

  beforeAll(async () => {
    h = await createIdentityHarness();
    ownerId = await h.seedUser({ email: 'owner@example.test', password: 'OwnerPass123!', role: 'owner' });
    owner2Id = await h.seedUser({ email: 'owner2@example.test', password: 'Owner2Pass123!', role: 'owner' });
    adminId = await h.seedUser({ email: 'admin@example.test', password: 'AdminPass123!', role: 'admin' });
    partId = await h.seedUser({ email: 'part@example.test', password: 'PartPass123!', role: 'participant' });
    raceId = await h.seedUser({ email: 'race@example.test', password: 'RacePass123!', role: 'participant' });
    monitorId = await h.seedUser({ email: 'mon@example.test', password: 'MonPass123!', role: 'monitor' });
    foreignOwnerId = await h.seedUser({ email: 'owner-b@example.test', password: 'OwnerBPass123!', role: 'owner', organizationId: ORG_B });
    ownerCookie = await h.managerCookie('owner@example.test', 'OwnerPass123!');
    adminCookie = await h.managerCookie('admin@example.test', 'AdminPass123!');
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    partCookie = cookieJar(signIn.res);
    threadA = h.inviteStore.seedThread(DEFAULT_ORGANIZATION_ID, undefined, {
      title: 'Hanah, Peter', kind: 'dm',
    });
    threadB = h.inviteStore.seedThread(DEFAULT_ORGANIZATION_ID, undefined, {
      title: 'Nhóm Komorebi', kind: 'group',
      members: [
        { agentId: 'a1', handle: 'muse-hanah', displayName: 'Hanah' },
        { agentId: 'a2', handle: 'muse-ethan', displayName: 'Ethan' },
        { agentId: 'a3', handle: 'muse-tony', displayName: 'Tony' },
      ],
    });
    foreignThread = h.inviteStore.seedThread(ORG_B);
  });

  afterAll(async () => { await h.close(); });

  it('capabilities come from the server role', async () => {
    const owner = await req('GET', '/identity/capabilities', { cookie: ownerCookie });
    expect(owner.body).toMatchObject({
      role: 'owner', canManageMembers: true, canInviteAdmin: true,
      canManageGrants: true, delegatedGrantAdmin: false,
    });
    const admin = await req('GET', '/identity/capabilities', { cookie: adminCookie });
    expect(admin.body).toMatchObject({
      role: 'admin', canInviteAdmin: false, canManageGrants: false,
    });
    expect((await req('GET', '/identity/capabilities',
      { cookie: partCookie })).status).toBe(403);
  });

  it('picker searches/filters/paginates tenant threads, Owner only', async () => {
    const all = await req('GET', '/identity/threads?limit=1&offset=0',
      { cookie: ownerCookie });
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    expect((all.body.threads as unknown[]).length).toBe(1);
    const search = await req('GET', '/identity/threads?query=komorebi',
      { cookie: ownerCookie });
    expect(search.body.total).toBe(1);
    const groups = await req('GET', '/identity/threads?kind=group',
      { cookie: ownerCookie });
    expect(groups.body.total).toBe(1);
    expect((await req('GET', '/identity/threads',
      { cookie: adminCookie })).status).toBe(403);
    expect((await req('GET', '/identity/threads?limit=99',
      { cookie: ownerCookie })).status).toBe(422);
  });

  it('monitor invite requires a thread grant', async () => {
    const noThread = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'mon2@example.test', role: 'monitor' },
    });
    expect(noThread.status).toBe(422);
    expect(code(noThread)).toBe('monitor_grant_required');
    const shortGrant = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'mon2@example.test', role: 'monitor',
        threadIds: [threadA],
        grantExpiresAt: new Date(Date.now() + 3600 * 1000).toISOString() },
    });
    expect(shortGrant.status).toBe(422);
  });

  it('grant admin: owner only, reason+expiry, no self, duplicate, viewers', async () => {
    const byAdmin = await req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: adminCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(byAdmin.status).toBe(403);
    expect(code(byAdmin)).toBe('grant_forbidden');
    const self = await req('POST', `/identity/members/${ownerId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(code(self)).toBe('grant_self_forbidden');
    const noReason = await req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'ngắn', expiresAt: expiry() },
    });
    expect(noReason.status).toBe(422);
    const foreign = await req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: foreignThread, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(foreign.status).toBe(404);

    const created = await req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      userId: monitorId, threadId: threadA, active: true,
      reason: 'Quan sát vận hành',
    });
    const duplicate = await req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(duplicate.status).toBe(409);
    expect(code(duplicate)).toBe('grant_already_active');

    const viewers = await req('GET', `/identity/threads/${threadA}/viewers`,
      { cookie: ownerCookie });
    expect(viewers.body.canManageViewers).toBe(true);
    expect(viewers.body.viewers as unknown[]).toHaveLength(1);
    const grants = await req('GET', `/identity/members/${monitorId}/grants`,
      { cookie: adminCookie });
    expect(grants.body.grants as unknown[]).toHaveLength(1);
  });

  it('explicit grant to another Owner is allowed; self-grant is not', async () => {
    const created = await req('POST', `/identity/members/${owner2Id}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Chủ sở hữu theo dõi luồng người',
        expiresAt: expiry() },
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      userId: owner2Id, threadId: threadA, active: true,
    });
    const duplicate = await req('POST', `/identity/members/${owner2Id}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Chủ sở hữu theo dõi luồng người',
        expiresAt: expiry() },
    });
    expect(duplicate.status).toBe(409);
    expect(code(duplicate)).toBe('grant_already_active');
    const self = await req('POST', `/identity/members/${ownerId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadB, reason: 'Tự cấp quyền xem', expiresAt: expiry() },
    });
    expect(self.status).toBe(403);
    expect(code(self)).toBe('grant_self_forbidden');
    const audit = h.memberAdminStore.auditLog().filter((a) =>
      a.action === 'identity.thread_grant_created' &&
      a.metadata?.userId === owner2Id);
    expect(audit).toHaveLength(1);
  });

  it('last grant revoke needs acknowledgement', async () => {
    const grants = await req('GET', `/identity/members/${monitorId}/grants`,
      { cookie: ownerCookie });
    const grantId = (grants.body.grants as Array<{ id: string }>)[0].id;
    const blocked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`, {
        cookie: ownerCookie, body: { reason: 'Hết nhu cầu quan sát' },
      });
    expect(blocked.status).toBe(409);
    expect(code(blocked)).toBe('last_grant_confirmation_required');
    const revoked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`, {
        cookie: ownerCookie,
        body: { reason: 'Hết nhu cầu quan sát', acknowledgeLastGrant: true },
      });
    expect(revoked.status).toBe(200);
    expect(revoked.body.lastGrantRevoked).toBe(true);
    const again = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`, {
        cookie: ownerCookie,
        body: { reason: 'Hết nhu cầu quan sát', acknowledgeLastGrant: true },
      });
    expect(again.status).toBe(404);
  });

  it('role change matrix + monitor grant invariant + last owner', async () => {
    const adminPromotes = await req('POST', `/identity/members/${partId}/role`, {
      cookie: adminCookie, body: { role: 'admin' },
    });
    expect(adminPromotes.status).toBe(403);
    const adminTouchesAdmin = await req('POST',
      `/identity/members/${adminId}/role`, {
        cookie: adminCookie, body: { role: 'participant' },
      });
    expect(adminTouchesAdmin.status).toBe(403);
    const toMonitorNoGrant = await req('POST', `/identity/members/${partId}/role`, {
      cookie: ownerCookie, body: { role: 'monitor' },
    });
    expect(toMonitorNoGrant.status).toBe(422);
    expect(code(toMonitorNoGrant)).toBe('monitor_grant_required');
    const clientOwner = await req('POST', `/identity/members/${partId}/role`, {
      cookie: ownerCookie, body: { role: 'owner' },
    });
    expect(clientOwner.status).toBe(403);
    const selfRole = await req('POST', `/identity/members/${ownerId}/role`, {
      cookie: ownerCookie, body: { role: 'admin' },
    });
    expect(selfRole.status).toBe(403);

    const grant = await req('POST', `/identity/members/${partId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadB, reason: 'Theo dõi nhóm Komorebi', expiresAt: expiry() },
    });
    expect(grant.status).toBe(201);
    const toMonitor = await req('POST', `/identity/members/${partId}/role`, {
      cookie: ownerCookie, body: { role: 'monitor', reason: 'Chuyển sang quan sát' },
    });
    expect(toMonitor.status).toBe(200);
    expect(toMonitor.body).toMatchObject({ role: 'monitor' });
    const back = await req('POST', `/identity/members/${partId}/role`, {
      cookie: adminCookie, body: { role: 'participant' },
    });
    expect(back.status).toBe(200);
  });

  it('lock cascades grants + sessions; unlock does not revive grants', async () => {
    const locked = await req('POST', `/identity/members/${partId}/lock`, {
      cookie: ownerCookie, body: { reason: 'Tạm khoá kiểm tra' },
    });
    expect(locked.status).toBe(200);
    expect(locked.body).toMatchObject({ status: 'locked', revokedGrantCount: 1 });
    const me = await req('GET', '/identity/me', { cookie: partCookie });
    expect(me.status).toBe(401);
    const grantWhileLocked = await req('POST',
      `/identity/members/${partId}/grants`, {
        cookie: ownerCookie,
        body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
      });
    expect(grantWhileLocked.status).toBe(409);
    const unlocked = await req('POST', `/identity/members/${partId}/unlock`, {
      cookie: ownerCookie, body: {},
    });
    expect(unlocked.body).toMatchObject({ status: 'active' });
    const grants = await req('GET', `/identity/members/${partId}/grants`,
      { cookie: ownerCookie });
    const rows = grants.body.grants as Array<{ active: boolean }>;
    expect(rows.every((g) => !g.active)).toBe(true);
  });

  it('session revoke for another member + audit trail', async () => {
    // Forbidden / cross-tenant targets are rejected before the
    // identity provider is touched at all.
    const listSpy = jest.spyOn(h.provider, 'listDeviceSessions');
    const self = await req('POST',
      `/identity/members/${adminId}/sessions/revoke`, {
        cookie: adminCookie, body: {},
      });
    expect(self.status).toBe(403);
    const adminOnOwner = await req('POST',
      `/identity/members/${owner2Id}/sessions/revoke`, {
        cookie: adminCookie, body: {},
      });
    expect(adminOnOwner.status).toBe(403);
    const crossTenant = await req('POST',
      `/identity/members/${foreignOwnerId}/sessions/revoke`, {
        cookie: ownerCookie, body: { reason: 'Thu hồi phiên' },
      });
    expect(crossTenant.status).toBe(404);
    expect(code(crossTenant)).toBe('member_not_found');
    expect(listSpy).not.toHaveBeenCalled();
    listSpy.mockRestore();
    expect(h.memberAdminStore.auditLog().filter((a) =>
      a.action === 'identity.member_sessions_revoke_requested'))
      .toHaveLength(0);
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    const cookie = cookieJar(signIn.res);
    const revoked = await req('POST',
      `/identity/members/${partId}/sessions/revoke`, {
        cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' },
      });
    expect(revoked.status).toBe(200);
    expect(Number(revoked.body.revokedSessions)).toBeGreaterThanOrEqual(1);
    expect((await req('GET', '/identity/me', { cookie })).status).toBe(401);
    const actions = h.memberAdminStore.auditLog().map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining([
      'identity.thread_grant_created', 'identity.thread_grant_revoked',
      'identity.member_role_changed', 'identity.member_locked',
      'identity.member_sessions_revoke_requested',
      'identity.member_sessions_revoked',
    ]));
    // Intent precedes completion and both carry the same intent id.
    const log = h.memberAdminStore.auditLog();
    const intentAt = log.findIndex((a) =>
      a.action === 'identity.member_sessions_revoke_requested' &&
      a.targetId === partId);
    const doneAt = log.findIndex((a) =>
      a.action === 'identity.member_sessions_revoked' &&
      a.targetId === partId);
    expect(intentAt).toBeGreaterThanOrEqual(0);
    expect(doneAt).toBeGreaterThan(intentAt);
    expect(log[doneAt].metadata?.intentId)
      .toBe(log[intentAt].metadata?.intentId);
    expect(Number(log[doneAt].metadata?.revokedCount))
      .toBe(Number(revoked.body.revokedSessions));
    expect(JSON.stringify(h.memberAdminStore.auditLog()))
      .not.toContain('PartPass123!');
  });

  it('failed intent (audit failure) revokes zero sessions', async () => {
    const signIn = await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    const cookie = cookieJar(signIn.res);
    const before = h.memberAdminStore.auditLog().filter((a) =>
      a.action.startsWith('identity.member_sessions_')).length;
    const spy = jest.spyOn(h.memberAdminStore, 'beginSessionRevoke')
      .mockRejectedValueOnce(new Error('simulated audit failure'));
    try {
      const res = await req('POST',
        `/identity/members/${partId}/sessions/revoke`, {
          cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' },
        });
      expect(res.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    // No intent => provider never touched: session still live,
    // and no intent/completion audit was recorded.
    expect((await req('GET', '/identity/me', { cookie })).status).toBe(200);
    const after = h.memberAdminStore.auditLog().filter((a) =>
      a.action.startsWith('identity.member_sessions_')).length;
    expect(after).toBe(before);
  });

  const sessionAuditsFor = (userId: string, action: string) =>
    h.memberAdminStore.auditLog().filter((a) =>
      a.action === action && a.targetId === userId);

  it('partial provider failure: retry resumes and completes once',
    async () => {
      for (let i = 0; i < 2; i += 1) {
        await req('POST', '/api/auth/sign-in/email', {
          body: { email: 'part@example.test', password: 'PartPass123!' },
        });
      }
      const total = (await h.provider.listDeviceSessions(partId, '')).length;
      expect(total).toBeGreaterThanOrEqual(2);
      const intentsBefore = sessionAuditsFor(partId,
        'identity.member_sessions_revoke_requested').length;
      const doneBefore = sessionAuditsFor(partId,
        'identity.member_sessions_revoked').length;
      // Provider revokes the first session, then dies mid-loop.
      const original = h.provider.revokeDeviceSession.bind(h.provider);
      let calls = 0;
      const spy = jest.spyOn(h.provider, 'revokeDeviceSession')
        .mockImplementation(async (userId: string, sessionId: string) => {
          calls += 1;
          if (calls === 2) throw new Error('simulated provider failure');
          return original(userId, sessionId);
        });
      try {
        const failed = await req('POST',
          `/identity/members/${partId}/sessions/revoke`, {
            cookie: ownerCookie, body: { reason: 'Thu hồi phiên cũ' },
          });
        expect(failed.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
      // One session gone, the rest remain; intent + failure recorded,
      // no completion yet — the operation is open for reconcile.
      expect((await h.provider.listDeviceSessions(partId, '')).length)
        .toBe(total - 1);
      expect(sessionAuditsFor(partId,
        'identity.member_sessions_revoke_requested'))
        .toHaveLength(intentsBefore + 1);
      expect(sessionAuditsFor(partId,
        'identity.member_sessions_revoke_failed')).toHaveLength(1);
      expect(sessionAuditsFor(partId, 'identity.member_sessions_revoked'))
        .toHaveLength(doneBefore);
      // Retry POST resumes the same operation: revokes only what
      // remains, completes once, reports the full recorded total.
      const retried = await req('POST',
        `/identity/members/${partId}/sessions/revoke`, {
          cookie: ownerCookie, body: { reason: 'Thu hồi phiên cũ' },
        });
      expect(retried.status).toBe(200);
      expect(Number(retried.body.revokedSessions)).toBe(total);
      expect((await h.provider.listDeviceSessions(partId, '')).length)
        .toBe(0);
      const intents = sessionAuditsFor(partId,
        'identity.member_sessions_revoke_requested');
      const completions = sessionAuditsFor(partId,
        'identity.member_sessions_revoked');
      expect(intents).toHaveLength(intentsBefore + 1);
      expect(completions).toHaveLength(doneBefore + 1);
      expect(completions[completions.length - 1].metadata?.intentId)
        .toBe(intents[intents.length - 1].metadata?.intentId);
      expect(Number(completions[completions.length - 1]
        .metadata?.revokedCount)).toBe(total);
    });

  it('completion audit failure: retry completes once, no duplicate',
    async () => {
      await req('POST', '/api/auth/sign-in/email', {
        body: { email: 'part@example.test', password: 'PartPass123!' },
      });
      expect((await h.provider.listDeviceSessions(partId, '')).length)
        .toBe(1);
      const intentsBefore = sessionAuditsFor(partId,
        'identity.member_sessions_revoke_requested').length;
      const doneBefore = sessionAuditsFor(partId,
        'identity.member_sessions_revoked').length;
      const spy = jest.spyOn(h.memberAdminStore, 'completeSessionRevoke')
        .mockRejectedValueOnce(new Error('simulated audit failure'));
      try {
        const failed = await req('POST',
          `/identity/members/${partId}/sessions/revoke`, {
            cookie: ownerCookie, body: { reason: 'Thu hồi phiên cũ' },
          });
        expect(failed.status).toBe(500);
      } finally {
        spy.mockRestore();
      }
      // Provider effect happened and its count was recorded on the
      // still-open operation; only the completion audit is missing.
      expect((await h.provider.listDeviceSessions(partId, '')).length)
        .toBe(0);
      expect(sessionAuditsFor(partId, 'identity.member_sessions_revoked'))
        .toHaveLength(doneBefore);
      const retried = await req('POST',
        `/identity/members/${partId}/sessions/revoke`, {
          cookie: ownerCookie, body: { reason: 'Thu hồi phiên cũ' },
        });
      expect(retried.status).toBe(200);
      // Recorded count survives even though no sessions remained.
      expect(Number(retried.body.revokedSessions)).toBe(1);
      const intents = sessionAuditsFor(partId,
        'identity.member_sessions_revoke_requested');
      const completions = sessionAuditsFor(partId,
        'identity.member_sessions_revoked');
      expect(intents).toHaveLength(intentsBefore + 1);
      expect(completions).toHaveLength(doneBefore + 1);
      expect(completions[completions.length - 1].metadata?.intentId)
        .toBe(intents[intents.length - 1].metadata?.intentId);
      expect(Number(completions[completions.length - 1]
        .metadata?.revokedCount)).toBe(1);
    });

  it('store: begin resumes open operation, complete is idempotent',
    async () => {
      const store = h.memberAdminStore;
      const actor = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: ownerId, role: 'owner' as const };
      const first = await store.beginSessionRevoke({
        actor, userId: monitorId, reason: 'Kiểm tra idempotent',
        sessionIds: ['sess-a', 'sess-b', 'sess-c'], now: new Date(),
      });
      expect(first).toMatchObject({ revokedCount: 0, resumed: false });
      const resumed = await store.beginSessionRevoke({
        actor, userId: monitorId, reason: 'Kiểm tra idempotent',
        sessionIds: ['sess-a', 'sess-b', 'sess-c'], now: new Date(),
      });
      expect(resumed).toMatchObject({ intentId: first.intentId,
        resumed: true });
      expect(sessionAuditsFor(monitorId,
        'identity.member_sessions_revoke_requested')).toHaveLength(1);
      await store.recordSessionRevokeProgress({
        actor, userId: monitorId, intentId: first.intentId,
        revokedCount: 2, now: new Date(),
      });
      const completed = await store.completeSessionRevoke({
        actor, userId: monitorId, intentId: first.intentId,
        remainingSessionIds: [], reason: 'Kiểm tra idempotent', now: new Date(),
      });
      expect(completed).toEqual({ revokedCount: 3 });
      const again = await store.completeSessionRevoke({
        actor, userId: monitorId, intentId: first.intentId,
        remainingSessionIds: [], reason: 'Kiểm tra idempotent', now: new Date(),
      });
      expect(again).toEqual({ revokedCount: 3 });
      expect(sessionAuditsFor(monitorId,
        'identity.member_sessions_revoked')).toHaveLength(1);
      // A completed operation is not resumed: next begin is fresh.
      const fresh = await store.beginSessionRevoke({
        actor, userId: monitorId, reason: 'Kiểm tra idempotent',
        sessionIds: ['sess-a', 'sess-b', 'sess-c'], now: new Date(),
      });
      expect(fresh.resumed).toBe(false);
      expect(fresh.intentId).not.toBe(first.intentId);
      await store.completeSessionRevoke({
        actor, userId: monitorId, intentId: fresh.intentId,
        remainingSessionIds: ['sess-a', 'sess-b', 'sess-c'],
        reason: 'Kiểm tra idempotent', now: new Date(),
      });
    });

  it('race: admin session-revoke vs owner promote-to-admin invariant',
    async () => {
      const signIn = await req('POST', '/api/auth/sign-in/email', {
        body: { email: 'race@example.test', password: 'RacePass123!' },
      });
      const cookie = cookieJar(signIn.res);
      const intentsBefore = h.memberAdminStore.auditLog().filter((a) =>
        a.action === 'identity.member_sessions_revoke_requested' &&
        a.targetId === raceId).length;
      const [revoke, promote] = await Promise.all([
        req('POST', `/identity/members/${raceId}/sessions/revoke`, {
          cookie: adminCookie, body: { reason: 'Thu hồi phiên đua' },
        }),
        req('POST', `/identity/members/${raceId}/role`, {
          cookie: ownerCookie, body: { role: 'admin' },
        }),
      ]);
      expect(promote.status).toBe(200);
      const log = h.memberAdminStore.auditLog();
      const intents = log.filter((a) =>
        a.action === 'identity.member_sessions_revoke_requested' &&
        a.targetId === raceId);
      const completions = log.filter((a) =>
        a.action === 'identity.member_sessions_revoked' &&
        a.targetId === raceId);
      if (revoke.status === 403) {
        // Promotion won: target no longer manageable by the admin,
        // so no intent was written and sessions stay intact.
        expect(intents).toHaveLength(intentsBefore);
        expect(completions).toHaveLength(0);
        expect((await req('GET', '/identity/me', { cookie })).status)
          .toBe(200);
      } else {
        // Intent won: revoke was authorized + audited before the
        // promotion, completion pairs with that intent.
        expect(revoke.status).toBe(200);
        expect(intents).toHaveLength(intentsBefore + 1);
        expect(completions).toHaveLength(1);
        expect(completions[0].metadata?.intentId)
          .toBe(intents[intents.length - 1].metadata?.intentId);
        expect(log.indexOf(completions[0]))
          .toBeGreaterThan(log.indexOf(intents[intents.length - 1]));
        expect((await req('GET', '/identity/me', { cookie })).status)
          .toBe(401);
      }
    });
});
