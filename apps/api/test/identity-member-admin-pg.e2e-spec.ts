/**
 * PostgreSQL integration (Slice 3): migration down/up, grant
 * create/revoke concurrency, role/lock last-Owner protection,
 * cross-tenant IDOR, picker tenant isolation, audit rows.
 * Session-revoke cases live in
 * identity-session-revoke-pg.e2e-spec.ts; both suites share
 * identity-member-admin-pg-harness.ts. Simulated accounts only;
 * scratch PostgreSQL (test-db.ts).
 * Run: pnpm --filter @kanso-relay/api test:e2e identity-member-admin-pg
 */
import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import {
  setupMemberAdminPg, type MemberAdminPgContext,
} from './identity-member-admin-pg-harness';

jest.setTimeout(120000);

describe('identity member admin (PostgreSQL)', () => {
  let ds: DataSource;
  let req: MemberAdminPgContext['req'];
  let prepare: MemberAdminPgContext['prepare'];
  let barrier: MemberAdminPgContext['barrier'];
  let secondSession: MemberAdminPgContext['secondSession'];
  let code: MemberAdminPgContext['code'];
  let expiry: MemberAdminPgContext['expiry'];
  let close: MemberAdminPgContext['close'];
  let ownerCookie: string;
  let adminCookie: string;
  let ownerId: string;
  let owner2Id: string;
  let ownerBId: string;
  let monitorId: string;
  let partId: string;
  let threadA: string;
  let foreignThread: string;

  beforeAll(async () => {
    const ctx = await setupMemberAdminPg({ checkMigrations: true });
    ({ ds, req, prepare, barrier, secondSession, code, expiry, close,
      ownerCookie, adminCookie, ownerId,
      owner2Id, ownerBId, monitorId, partId, threadA,
      foreignThread } = ctx);
  });

  afterAll(async () => { await close(); });

  it('picker is tenant-isolated and searchable', async () => {
    const all = await req('GET', '/identity/threads', { cookie: ownerCookie });
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    const search = await req('GET', '/identity/threads?query=komorebi',
      { cookie: ownerCookie });
    expect(search.body.total).toBe(1);
    const foreign = await req('GET', '/identity/threads?query=foreign',
      { cookie: ownerCookie });
    expect(foreign.body.total).toBe(0);
    expect((await req('GET', '/identity/threads',
      { cookie: adminCookie })).status).toBe(403);
  });

  it('concurrent grant creates: one 201, one 409, one row + audit', async () => {
    const body = {
      threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry(),
    };
    const second = await secondSession(
      'owner@example.test', 'OwnerPass123!');
    const legs = [
      await prepare('POST', `/identity/members/${monitorId}/grants`,
        { cookie: ownerCookie, body }),
      await prepare('POST', `/identity/members/${monitorId}/grants`,
        { cookie: second, body }),
    ];
    const [a, b] = await barrier(legs);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const rows = await ds.query(
      `SELECT * FROM human_thread_grants
        WHERE user_id = $1 AND revoked_at IS NULL`, [monitorId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe('Quan sát vận hành');
    const audit = await ds.query(
      `SELECT * FROM audit_logs
        WHERE action = 'identity.thread_grant_created' AND target_id = $1`,
      [threadA]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('mon@example.test');
  });

  it('cross-tenant IDOR looks like missing; admin grant forbidden', async () => {
    const foreignMember = await req('GET',
      `/identity/members/${ownerBId}/grants`, { cookie: ownerCookie });
    expect(foreignMember.status).toBe(404);
    const foreignGrant = await req('POST',
      `/identity/members/${monitorId}/grants`, {
        cookie: ownerCookie,
        body: { threadId: foreignThread, reason: 'Quan sát vận hành', expiresAt: expiry() },
      });
    expect(foreignGrant.status).toBe(404);
    const byAdmin = await req('POST', `/identity/members/${partId}/grants`, {
      cookie: adminCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(byAdmin.status).toBe(403);
    expect(code(byAdmin)).toBe('grant_forbidden');
    const viewersForeign = await req('GET',
      `/identity/threads/${foreignThread}/viewers`, { cookie: ownerCookie });
    expect(viewersForeign.status).toBe(404);
  });

  it('last grant revoke acknowledgement + revoked_by recorded', async () => {
    const grants = await req('GET', `/identity/members/${monitorId}/grants`,
      { cookie: ownerCookie });
    const grantId = (grants.body.grants as Array<{ id: string }>)[0].id;
    const blocked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`,
      { cookie: ownerCookie, body: { reason: 'Hết nhu cầu quan sát' } });
    expect(blocked.status).toBe(409);
    expect(code(blocked)).toBe('last_grant_confirmation_required');
    const revoked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`, {
        cookie: ownerCookie,
        body: { reason: 'Hết nhu cầu quan sát', acknowledgeLastGrant: true },
      });
    expect(revoked.status).toBe(200);
    const rows = await ds.query(
      `SELECT revoked_at, revoked_by_user_id FROM human_thread_grants
        WHERE id = $1`, [grantId]);
    expect(rows[0].revoked_at).not.toBeNull();
    expect(rows[0].revoked_by_user_id).not.toBeNull();
  });

  it('explicit grant to another Owner allowed; self-grant forbidden',
    async () => {
      const created = await req('POST', `/identity/members/${owner2Id}/grants`, {
        cookie: ownerCookie,
        body: { threadId: threadA,
          reason: 'Chủ sở hữu theo dõi luồng người', expiresAt: expiry() },
      });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        userId: owner2Id, threadId: threadA, active: true,
      });
      const rows = await ds.query(
        `SELECT * FROM human_thread_grants
          WHERE user_id = $1 AND revoked_at IS NULL`, [owner2Id]);
      expect(rows).toHaveLength(1);
      const duplicate = await req('POST',
        `/identity/members/${owner2Id}/grants`, {
          cookie: ownerCookie,
          body: { threadId: threadA,
            reason: 'Chủ sở hữu theo dõi luồng người', expiresAt: expiry() },
        });
      expect(duplicate.status).toBe(409);
      expect(code(duplicate)).toBe('grant_already_active');
      const self = await req('POST', `/identity/members/${ownerId}/grants`, {
        cookie: ownerCookie,
        body: { threadId: threadA, reason: 'Tự cấp quyền xem',
          expiresAt: expiry() },
      });
      expect(self.status).toBe(403);
      expect(code(self)).toBe('grant_self_forbidden');
    });

  it('role/lock: monitor invariant, lock cascade, last owner safe', async () => {
    const toMonitor = await req('POST', `/identity/members/${partId}/role`, {
      cookie: ownerCookie, body: { role: 'monitor' },
    });
    expect(toMonitor.status).toBe(422);
    expect(code(toMonitor)).toBe('monitor_grant_required');

    const grant = await req('POST', `/identity/members/${partId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Theo dõi vận hành', expiresAt: expiry() },
    });
    expect(grant.status).toBe(201);
    const legs = [
      await prepare('POST', `/identity/members/${partId}/role`,
        { cookie: ownerCookie, body: { role: 'monitor' } }),
      await prepare('POST', `/identity/members/${partId}/lock`,
        { cookie: ownerCookie, body: {} }),
    ];
    const [roleChange, lock] = await barrier(legs);
    // Serialized: no 500/deadlock; lock always lands.
    expect([roleChange.status, lock.status]).not.toContain(500);
    expect(lock.status).toBe(200);
    const member = await ds.query(
      `SELECT role, status FROM organization_members WHERE user_id = $1`,
      [partId]);
    expect(member[0].status).toBe('locked');
    const active = await ds.query(
      `SELECT id FROM human_thread_grants
        WHERE user_id = $1 AND revoked_at IS NULL`, [partId]);
    expect(active).toHaveLength(0);

    const owners = await ds.query(
      `SELECT user_id FROM organization_members
        WHERE organization_id = $1 AND role = 'owner'`,
      [DEFAULT_ORGANIZATION_ID]);
    const lockOwner = await req('POST',
      `/identity/members/${owners[0].user_id}/lock`,
      { cookie: adminCookie, body: {} });
    expect(lockOwner.status).toBe(403);
    const audit = await ds.query(
      `SELECT action FROM audit_logs WHERE target_id = $1 ORDER BY created_at`,
      [partId]);
    expect(audit.map((r: { action: string }) => r.action))
      .toContain('identity.member_locked');
  });

  it('monitor invite without thread rejected on PG too', async () => {
    const res = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: `mon-${randomUUID()}@example.test`, role: 'monitor' },
    });
    expect(res.status).toBe(422);
    expect(code(res)).toBe('monitor_grant_required');
  });
});
