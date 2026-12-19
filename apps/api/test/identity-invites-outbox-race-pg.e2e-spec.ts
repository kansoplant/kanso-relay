/**
 * PostgreSQL regression (Slice 2 review): mail-outbox expiry
 * must not deadlock against the outbox worker.
 *
 * Lock inversion before the fix: the lazy-expiry sweep cancels
 * mail invite-by-invite (invite-id order), while claimDueMail's
 * exhausted-mail update locked outbox rows in scan order with a
 * blocking UPDATE. With invite order != outbox-id order the two
 * transactions could each hold one outbox row and wait for the
 * other (40P01 -> 500 on list/create/resend or the worker).
 *
 * Deterministic interleaving: two expired invites whose mail
 * rows are exhausted 'sending' rows, ids chosen so invite order
 * and outbox-id order disagree, plus a test-only trigger that
 * sleeps inside every outbox UPDATE so each transaction holds
 * its first row lock while the other starts. Bounded
 * lock/statement timeouts on the store connections keep a
 * regression from hanging CI; any 40P01/timeout fails the test.
 *
 * Requires the scratch PostgreSQL (test-db.ts); simulated
 * accounts only. Run: pnpm --filter @kanso-relay/api test:e2e
 * identity-invites-outbox-race-pg (CI provides PostgreSQL 16).
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import { PgInviteStore } from '../src/identity/pg-invite-store';
import { dropTestDb, resetTestDb, testDbOptions } from './test-db';

jest.setTimeout(120000);

const ORG = DEFAULT_ORGANIZATION_ID;
// Invite A sorts before invite B; A's mail row id sorts AFTER
// B's, so invite-ordered cancel and id-ordered claim disagree.
const INV_A = '11111111-1111-4111-8111-111111111111';
const INV_B = '22222222-2222-4222-8222-222222222222';
const OUT_A = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OUT_B = '00000000-0000-4000-8000-000000000001';

describe('identity invites outbox expiry race (PostgreSQL)', () => {
  let ds: DataSource;
  let storeDs: DataSource;
  let store: PgInviteStore;

  beforeAll(async () => {
    ds = await resetTestDb();
    // Store on its own pool with bounded lock/statement
    // timeouts: a deadlock regression surfaces as a fast
    // failure (40P01/55P03/57014), never a hung suite.
    storeDs = new DataSource({
      type: 'postgres',
      ...testDbOptions(),
      synchronize: false,
      extra: {
        options: '-c lock_timeout=10000 -c statement_timeout=15000',
      },
    });
    await storeDs.initialize();
    store = new PgInviteStore(storeDs);

    for (const [inviteId, email] of [
      [INV_A, 'outbox-race-a@example.test'],
      [INV_B, 'outbox-race-b@example.test'],
    ] as const) {
      await ds.query(
        `INSERT INTO human_invites
           (id, organization_id, email, role, token_hash,
            status, expires_at)
         VALUES ($1, $2, $3, 'participant', $4, 'pending',
                 now() - interval '1 minute')`,
        [inviteId, ORG, email, `outbox-race-hash-${email}`],
      );
    }
    // Insert B's mail first with the earlier due time so a
    // scan-ordered (pre-fix) exhausted update locks OUT_B
    // before OUT_A — the opposite of invite-ordered cancel.
    for (const [outId, inviteId, email, dueMinutes] of [
      [OUT_B, INV_B, 'outbox-race-b@example.test', 2],
      [OUT_A, INV_A, 'outbox-race-a@example.test', 1],
    ] as const) {
      await ds.query(
        `INSERT INTO identity_mail_outbox
           (id, organization_id, invite_id, recipient_email,
            payload_ciphertext, status, attempts, max_attempts,
            next_attempt_at)
         VALUES ($1, $2, $3, $4, 'race-cipher', 'sending', 5, 5,
                 now() - ($5 || ' minutes')::interval)`,
        [outId, ORG, inviteId, email, dueMinutes],
      );
    }
    // Hold each transaction inside its first outbox UPDATE
    // (row lock already taken) so the two lock acquisitions
    // deterministically overlap.
    await ds.query(
      `CREATE OR REPLACE FUNCTION outbox_race_sleep()
       RETURNS trigger AS $$
       BEGIN
         PERFORM pg_sleep(0.25);
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await ds.query(
      `CREATE TRIGGER outbox_race_sleep_trigger
       BEFORE UPDATE ON identity_mail_outbox
       FOR EACH ROW EXECUTE FUNCTION outbox_race_sleep()`,
    );
  });

  afterAll(async () => {
    await ds.query(
      'DROP TRIGGER IF EXISTS outbox_race_sleep_trigger ' +
      'ON identity_mail_outbox',
    ).catch(() => undefined);
    await storeDs.destroy();
    await ds.destroy();
    await dropTestDb();
  });

  it('expiry sweep vs claimDueMail: no 40P01, both settle', async () => {
    for (let round = 0; round < 3; round++) {
      // Re-arm both invites/mail rows for this round.
      await ds.query(
        `UPDATE human_invites
            SET status = 'pending',
                expires_at = now() - interval '1 minute'
          WHERE id = ANY($1::uuid[])`,
        [[INV_A, INV_B]],
      );
      await ds.query(
        `UPDATE identity_mail_outbox
            SET status = 'sending', attempts = 5, max_attempts = 5,
                payload_ciphertext = 'race-cipher',
                next_attempt_at = CASE WHEN id = $1
                  THEN now() - interval '2 minutes'
                  ELSE now() - interval '1 minute' END
          WHERE id = ANY($2::uuid[])`,
        [OUT_B, [OUT_A, OUT_B]],
      );

      const now = new Date();
      const results = await Promise.allSettled([
        store.listInvites(ORG, null, now),
        store.claimDueMail(now, 20),
      ]);
      const failures = results
        .filter((r) => r.status === 'rejected')
        .map((r) => {
          const e = (r as PromiseRejectedResult).reason as
            { code?: string; message?: string };
          return `${e.code ?? 'error'}: ${e.message ?? ''}`;
        });
      // Deadlock (40P01), lock timeout (55P03) and statement
      // timeout (57014) all land here as failures.
      expect(failures).toEqual([]);

      const invites = await ds.query(
        `SELECT status FROM human_invites
          WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[INV_A, INV_B]],
      ) as Array<{ status: string }>;
      expect(invites.map((r) => r.status)).toEqual(['expired', 'expired']);
      const mail = await ds.query(
        `SELECT status, payload_ciphertext FROM identity_mail_outbox
          WHERE id = ANY($1::uuid[]) ORDER BY id`,
        [[OUT_A, OUT_B]],
      ) as Array<{ status: string; payload_ciphertext: string | null }>;
      // Each row was settled by exactly one side: cancelled by
      // expiry or failed-exhausted by the worker, payload wiped.
      for (const row of mail) {
        expect(['cancelled', 'failed']).toContain(row.status);
        expect(row.payload_ciphertext).toBeNull();
      }
    }
  });
});
