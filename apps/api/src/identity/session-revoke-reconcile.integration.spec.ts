/**
 * Integration (Slice 3 review round 3): session-revoke reconcile
 * hardening — an operation stranded by an originator who lost
 * authority is resumed by another authorized manager, and the
 * completion audit count survives a progress/fail write outage
 * via the durable hashed session snapshot. Simulated only.
 */
import {
  HEADERS, createIdentityHarness, type IdentityHarness,
} from '../../test/identity-harness';
import { DEFAULT_ORGANIZATION_ID } from './identity.types';

type Json = Record<string, never>;

describe('session revoke reconcile integration', () => {
  let h: IdentityHarness;
  let ownerCookie: string;
  let ownerId: string;
  let adminId: string;
  let partId: string;

  const req = async (method: string, path: string,
    options: { cookie?: string; body?: unknown } = {}) => {
    const res = await fetch(`${h.base}${path}`, {
      method,
      headers: { ...HEADERS,
        ...(options.cookie ? { cookie: options.cookie } : {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json;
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
  const sessionAuditsFor = (userId: string, action: string) =>
    h.memberAdminStore.auditLog().filter((a) =>
      a.action === action && a.targetId === userId);

  beforeAll(async () => {
    h = await createIdentityHarness();
    ownerId = await h.seedUser({ email: 'owner@example.test',
      password: 'OwnerPass123!', role: 'owner' });
    adminId = await h.seedUser({ email: 'admin@example.test',
      password: 'AdminPass123!', role: 'admin' });
    partId = await h.seedUser({ email: 'part@example.test',
      password: 'PartPass123!', role: 'participant' });
    ownerCookie = await h.managerCookie('owner@example.test', 'OwnerPass123!');
    expect(ownerId).toBeTruthy();
  });

  afterAll(async () => { await h.close(); });

  it('stranded operation: another manager reconciles it', async () => {
    await req('POST', '/api/auth/sign-in/email', {
      body: { email: 'part@example.test', password: 'PartPass123!' },
    });
    const sessions = await h.provider.listDeviceSessions(partId, '');
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    // Admin originates, then loses authority (demoted) before the
    // provider effect: the open operation must not strand.
    const begun = await h.memberAdminStore.beginSessionRevoke({
      actor: { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: adminId, role: 'admin' },
      userId: partId, reason: 'Thu hồi bị kẹt',
      sessionIds: sessions.map((s) => s.sessionId), now: new Date(),
    });
    const done = await req('POST',
      `/identity/members/${partId}/sessions/revoke`,
      { cookie: ownerCookie, body: { reason: 'Đối soát thay' } });
    expect(done.status).toBe(200);
    expect(Number(done.body.revokedSessions)).toBe(sessions.length);
    const resumed = sessionAuditsFor(partId,
      'identity.member_sessions_revoke_resumed');
    expect(resumed).toHaveLength(1);
    expect(resumed[0].metadata?.intentId).toBe(begun.intentId);
    expect(resumed[0].metadata?.originatorUserId).toBe(adminId);
    const completions = sessionAuditsFor(partId,
      'identity.member_sessions_revoked')
      .filter((a) => a.metadata?.intentId === begun.intentId);
    expect(completions).toHaveLength(1);
    expect(Number(completions[0].metadata?.revokedCount))
      .toBe(sessions.length);
  });

  it('progress+fail write outage: audit count survives via snapshot',
    async () => {
      for (let i = 0; i < 2; i += 1) {
        await req('POST', '/api/auth/sign-in/email', {
          body: { email: 'part@example.test', password: 'PartPass123!' },
        });
      }
      const total = (await h.provider.listDeviceSessions(partId, '')).length;
      expect(total).toBeGreaterThanOrEqual(2);
      const progress = jest.spyOn(h.memberAdminStore,
        'recordSessionRevokeProgress')
        .mockRejectedValue(new Error('simulated DB outage'));
      const fail = jest.spyOn(h.memberAdminStore, 'failSessionRevoke')
        .mockRejectedValue(new Error('simulated DB outage'));
      const complete = jest.spyOn(h.memberAdminStore,
        'completeSessionRevoke')
        .mockRejectedValueOnce(new Error('simulated DB outage'));
      try {
        const failed = await req('POST',
          `/identity/members/${partId}/sessions/revoke`,
          { cookie: ownerCookie, body: { reason: 'Mất ghi tiến trình' } });
        expect(failed.status).toBe(500);
      } finally {
        progress.mockRestore(); fail.mockRestore(); complete.mockRestore();
      }
      // Every session was revoked but no progress/fail/completion
      // write landed; retry derives the count from the snapshot.
      expect((await h.provider.listDeviceSessions(partId, '')).length)
        .toBe(0);
      const retried = await req('POST',
        `/identity/members/${partId}/sessions/revoke`,
        { cookie: ownerCookie, body: { reason: 'Mất ghi tiến trình' } });
      expect(retried.status).toBe(200);
      expect(Number(retried.body.revokedSessions)).toBe(total);
      const completions = sessionAuditsFor(partId,
        'identity.member_sessions_revoked');
      expect(Number(completions[completions.length - 1]
        .metadata?.revokedCount)).toBe(total);
    });

});
