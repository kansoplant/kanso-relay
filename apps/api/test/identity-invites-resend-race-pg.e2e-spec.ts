/**
 * PostgreSQL regression (Slice 2 review): concurrent resends of
 * expired invites must not deadlock. The expired-resend path
 * locks its invite row, then createInviteTx sweeps stale
 * invites org-wide; a blocking org-wide sweep deadlocked
 * (40P01 -> 500) against concurrent resends holding other
 * invite rows. The sweep now locks in id order SKIP LOCKED.
 *
 * Requires the scratch PostgreSQL (test-db.ts); simulated
 * accounts only. Run: pnpm --filter @kanso-relay/api test:e2e
 * identity-invites-resend-race-pg (CI provides PostgreSQL 16).
 */
import 'reflect-metadata';
import type { DataSource } from 'typeorm';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import { PgInviteStore } from '../src/identity/pg-invite-store';
import { dropTestDb, resetTestDb } from './test-db';

jest.setTimeout(120000);

const ORG = DEFAULT_ORGANIZATION_ID;
const ACTOR = 'race-owner';
const COUNT = 8;

describe('identity invites expired-resend race (PostgreSQL)', () => {
  let ds: DataSource;
  let store: PgInviteStore;

  beforeAll(async () => {
    ds = await resetTestDb();
    store = new PgInviteStore(ds);
    await ds.query(
      `INSERT INTO "user" (id, name, email, "createdAt", "updatedAt")
       VALUES ($1, 'Race Owner', 'race-owner@example.test', now(), now())`,
      [ACTOR],
    );
    await ds.query(
      `INSERT INTO organization_members
         (organization_id, user_id, role, status)
       VALUES ($1, $2, 'owner', 'active')`,
      [ORG, ACTOR],
    );
  });

  afterAll(async () => {
    await ds.destroy();
    await dropTestDb();
  });

  it('concurrent expired resends + sweep: no 40P01, all recover', async () => {
    const now = new Date();
    let ids: string[] = [];
    for (let i = 0; i < COUNT; i++) {
      const created = await store.createInvite({
        organizationId: ORG,
        email: `race-${i}@example.test`,
        role: 'participant',
        tokenHash: `race-hash-${i}`,
        invitedByUserId: ACTOR,
        expiresAt: new Date(now.getTime() + 3600 * 1000),
        grantThreadIds: [],
        grantExpiresAt: null,
        outboxPayloadCiphertext: 'race-cipher',
        now,
      });
      ids.push(created.invite.id);
    }

    // Two rounds: expire every invite, then resend all of them
    // concurrently while a list (org-wide sweep) and a fresh
    // create (org-wide sweep) race alongside. Before the fix
    // this intermittently raised 40P01 deadlock_detected.
    for (let round = 0; round < 2; round++) {
      await ds.query(
        `UPDATE human_invites
            SET expires_at = now() - interval '1 minute'
          WHERE id = ANY($1::uuid[]) AND status = 'pending'`,
        [ids],
      );
      const at = new Date();
      const results = await Promise.allSettled([
        ...ids.map((inviteId, i) => store.resendInvite({
          organizationId: ORG,
          inviteId,
          newTokenHash: `race-hash-r${round}-${i}`,
          expiresAt: new Date(at.getTime() + 7 * 24 * 3600 * 1000),
          outboxPayloadCiphertext: 'race-cipher',
          actorUserId: ACTOR,
          now: at,
        })),
        store.listInvites(ORG, null, at),
        store.createInvite({
          organizationId: ORG,
          email: `race-fresh-${round}@example.test`,
          role: 'participant',
          tokenHash: `race-fresh-hash-${round}`,
          invitedByUserId: ACTOR,
          expiresAt: new Date(at.getTime() + 7 * 24 * 3600 * 1000),
          grantThreadIds: [],
          grantExpiresAt: null,
          outboxPayloadCiphertext: 'race-cipher',
          now: at,
        }),
      ]);
      const failures = results.filter((r) => r.status === 'rejected');
      expect(failures).toEqual([]);
      const resent = results.slice(0, COUNT).map(
        (r) => (r as PromiseFulfilledResult<
          Awaited<ReturnType<PgInviteStore['resendInvite']>>>).value,
      );
      // Each expired resend issued a NEW pending invite.
      expect(new Set(resent.map((r) => r.invite.id)).size).toBe(COUNT);
      for (const [i, meta] of resent.entries()) {
        expect(meta.invite.id).not.toBe(ids[i]);
        expect(meta.invite).toMatchObject({
          email: `race-${i}@example.test`, status: 'pending',
        });
      }
      const old = await ds.query(
        `SELECT status FROM human_invites WHERE id = ANY($1::uuid[])`,
        [ids],
      ) as Array<{ status: string }>;
      expect(old.every((r) => r.status === 'expired')).toBe(true);
      ids = resent.map((r) => r.invite.id);
    }
  });
});
