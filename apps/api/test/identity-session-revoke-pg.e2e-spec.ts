/**
 * PostgreSQL integration (Slice 3): durable session-revoke
 * operation — intent audit before provider effect, resume after
 * failure, idempotent completion, intent-audit failure revoking
 * zero sessions, revoke-vs-promote race invariant. Shares
 * identity-member-admin-pg-harness.ts with the member-admin suite.
 * Simulated accounts only; scratch PostgreSQL (test-db.ts).
 * Run: pnpm --filter @kanso-relay/api test:e2e identity-session-revoke-pg
 */
import type { DataSource } from 'typeorm';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import { PgMemberAdminStore } from '../src/identity/pg-member-admin-store';
import {
  setupMemberAdminPg, type MemberAdminPgContext,
} from './identity-member-admin-pg-harness';

jest.setTimeout(120000);

describe('identity session revoke (PostgreSQL)', () => {
  let ds: DataSource;
  let req: MemberAdminPgContext['req'];
  let prepare: MemberAdminPgContext['prepare'];
  let barrier: MemberAdminPgContext['barrier'];
  let signInCookie: MemberAdminPgContext['signInCookie'];
  let sessionAudits: MemberAdminPgContext['sessionAudits'];
  let close: MemberAdminPgContext['close'];
  let ownerCookie: string;
  let adminCookie: string;
  let ownerId: string;
  let owner2Id: string;
  let adminId: string;
  let partId: string;
  let raceId: string;

  beforeAll(async () => {
    const ctx = await setupMemberAdminPg();
    ({ ds, req, prepare, barrier, signInCookie, sessionAudits, close,
      ownerCookie,
      adminCookie, ownerId, owner2Id, adminId, partId, raceId } = ctx);
  });

  afterAll(async () => { await close(); });

  it('session revoke: intent audit precedes completion, paired by id',
    async () => {
      const cookie = await signInCookie('part@example.test', 'PartPass123!');
      const self = await req('POST',
        `/identity/members/${adminId}/sessions/revoke`,
        { cookie: adminCookie, body: {} });
      expect(self.status).toBe(403);
      const adminOnOwner = await req('POST',
        `/identity/members/${owner2Id}/sessions/revoke`,
        { cookie: adminCookie, body: {} });
      expect(adminOnOwner.status).toBe(403);
      expect(await sessionAudits(partId)).toHaveLength(0);

      const revoked = await req('POST',
        `/identity/members/${partId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' } });
      expect(revoked.status).toBe(200);
      expect(Number(revoked.body.revokedSessions)).toBeGreaterThanOrEqual(1);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(401);
      const audits = await sessionAudits(partId);
      expect(audits.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(audits[0].metadata.intentId).toBeTruthy();
      expect(audits[1].metadata.intentId).toBe(audits[0].metadata.intentId);
      expect(audits[1].metadata.revokedCount)
        .toBe(Number(revoked.body.revokedSessions));
    });

  it('store ordering: intent exists before completion; both race orders',
    async () => {
      const store = new PgMemberAdminStore(ds);
      const owner = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: ownerId, role: 'owner' as const };
      const admin = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: adminId, role: 'admin' as const };
      // Intent wins the race: promotion after intent cannot strand
      // the completion audit.
      const { intentId } = await store.beginSessionRevoke({
        actor: admin, userId: raceId, reason: 'Đua thu hồi',
        sessionIds: ['race-sess'], now: new Date(),
      });
      let audits = await sessionAudits(raceId);
      expect(audits.map((a) => a.action))
        .toEqual(['identity.member_sessions_revoke_requested']);
      expect(audits[0].metadata.intentId).toBe(intentId);
      await store.changeRole({ actor: owner, userId: raceId, role: 'admin',
        reason: null, now: new Date() });
      await store.completeSessionRevoke({
        actor: admin, userId: raceId, intentId, remainingSessionIds: [],
        reason: 'Đua thu hồi', now: new Date(),
      });
      audits = await sessionAudits(raceId);
      expect(audits.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(audits[1].metadata.intentId).toBe(intentId);
      // Promotion wins: admin can no longer manage the target, so
      // begin rejects and writes no intent.
      await expect(store.beginSessionRevoke({
        actor: admin, userId: raceId, reason: 'Đua thu hồi',
        sessionIds: ['race-sess'], now: new Date(),
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await sessionAudits(raceId)).toHaveLength(2);
      await store.changeRole({ actor: owner, userId: raceId,
        role: 'participant', reason: null, now: new Date() });
    });

  it('durable operation: resume, failure state, idempotent complete',
    async () => {
      const store = new PgMemberAdminStore(ds);
      const admin = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: adminId, role: 'admin' as const };
      const first = await store.beginSessionRevoke({
        actor: admin, userId: partId, reason: 'Thu hồi bền vững',
        sessionIds: ['part-a', 'part-b'], now: new Date(),
      });
      expect(first).toMatchObject({ revokedCount: 0, resumed: false });
      // Retry begin resumes the open operation, no second intent.
      const resumed = await store.beginSessionRevoke({
        actor: admin, userId: partId, reason: 'Thu hồi bền vững',
        sessionIds: ['part-a', 'part-b'], now: new Date(),
      });
      expect(resumed).toMatchObject({ intentId: first.intentId,
        resumed: true });
      await store.recordSessionRevokeProgress({
        actor: admin, userId: partId, intentId: first.intentId,
        revokedCount: 1, now: new Date(),
      });
      await store.failSessionRevoke({
        actor: admin, userId: partId, intentId: first.intentId,
        revokedCount: 0, error: 'Error: simulated provider failure',
        now: new Date(),
      });
      let rows = await ds.query(
        `SELECT status, revoked_count, attempts, last_error
           FROM identity_session_revoke_operations WHERE id = $1`,
        [first.intentId]);
      expect(rows[0]).toMatchObject({ status: 'failed', revoked_count: 1,
        attempts: 2 });
      expect(rows[0].last_error).toContain('simulated provider failure');
      // Next begin resumes the failed operation with its count.
      // A different authorized manager reconciles the stranded
      // operation (org+target scope, not actor-scoped).
      const owner = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: ownerId, role: 'owner' as const };
      const retry = await store.beginSessionRevoke({
        actor: owner, userId: partId, reason: 'Thu hồi bền vững',
        sessionIds: ['part-a', 'part-b'], now: new Date(),
      });
      expect(retry).toMatchObject({ intentId: first.intentId,
        revokedCount: 1, resumed: true });
      const completed = await store.completeSessionRevoke({
        actor: owner, userId: partId, intentId: first.intentId,
        remainingSessionIds: [], reason: 'Thu hồi bền vững', now: new Date(),
      });
      expect(completed).toEqual({ revokedCount: 2 });
      // Idempotent: no second completion audit, recorded total kept.
      const again = await store.completeSessionRevoke({
        actor: admin, userId: partId, intentId: first.intentId,
        remainingSessionIds: [], reason: 'Thu hồi bền vững', now: new Date(),
      });
      expect(again).toEqual({ revokedCount: 2 });
      const audits = (await sessionAudits(partId))
        .filter((a) => a.metadata.intentId === first.intentId);
      expect(audits.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoke_resumed',
        'identity.member_sessions_revoked',
      ]);
      expect(audits[1].metadata.originatorUserId).toBe(adminId);
      expect(audits[2].metadata.revokedCount).toBe(2);
      rows = await ds.query(
        `SELECT status, revoked_count, attempts, last_error, completed_at
           FROM identity_session_revoke_operations WHERE id = $1`,
        [first.intentId]);
      expect(rows[0]).toMatchObject({ status: 'completed',
        revoked_count: 2, attempts: 3, last_error: null });
      expect(rows[0].completed_at).toBeTruthy();
    });

  it('intent audit failure revokes zero sessions', async () => {
    const cookie = await signInCookie('part@example.test', 'PartPass123!');
    const before = await sessionAudits(partId);
    await ds.query(`
      CREATE OR REPLACE FUNCTION fail_session_intent() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'identity.member_sessions_revoke_requested' THEN
          RAISE EXCEPTION 'simulated audit failure';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await ds.query(`
      CREATE TRIGGER fail_session_intent_trigger
      BEFORE INSERT ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_session_intent()`);
    try {
      const res = await req('POST',
        `/identity/members/${partId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' } });
      expect(res.status).toBe(500);
    } finally {
      await ds.query(
        'DROP TRIGGER IF EXISTS fail_session_intent_trigger ON audit_logs');
      await ds.query('DROP FUNCTION IF EXISTS fail_session_intent()');
    }
    expect((await req('GET', '/identity/me', { cookie })).status).toBe(200);
    expect(await sessionAudits(partId)).toHaveLength(before.length);
  });

  it('concurrent revoke vs promote: audit invariant either way', async () => {
    const cookie = await signInCookie('race@example.test', 'RacePass123!');
    const before = await sessionAudits(raceId);
    const legs = [
      await prepare('POST', `/identity/members/${raceId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên đua' } }),
      await prepare('POST', `/identity/members/${raceId}/role`,
        { cookie: ownerCookie, body: { role: 'admin' } }),
    ];
    const [revoke, promote] = await barrier(legs);
    expect(promote.status).toBe(200);
    const added = (await sessionAudits(raceId)).slice(before.length);
    if (revoke.status === 403) {
      expect(added).toHaveLength(0);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(200);
    } else {
      expect(revoke.status).toBe(200);
      expect(added.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(added[1].metadata.intentId).toBe(added[0].metadata.intentId);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(401);
    }
  });
});
