/**
 * PostgreSQL regression (Slice 2 review): mail-outbox expiry
 * must not deadlock against the outbox worker, and both sides
 * must settle + audit their row with the payload erased.
 *
 * Lock inversion before the fix: the lazy-expiry sweep cancels
 * mail invite-by-invite (invite-id order), while claimDueMail's
 * exhausted-mail update locked outbox rows in scan order with a
 * blocking UPDATE. With invite order != outbox-id order the two
 * transactions could each hold one outbox row and wait for the
 * other (40P01 -> 500 on list/create/resend or the worker).
 *
 * Deterministic barrier handshake (no fixed sleeps):
 *  - Two expired invites; invite order and outbox-id order
 *    disagree (A's mail id sorts after B's).
 *  - The test first row-locks B's mail row. The worker's
 *    exhausted phase therefore SKIP-LOCKs B and settles A,
 *    while the expiry sweep blocks trying to cancel in
 *    outbox-id order (B first). A test-only trigger registers
 *    each transaction's first outbox UPDATE on an advisory-lock
 *    barrier and holds it until both sides have arrived or the
 *    test releases it — proving the two transactions overlap
 *    with row locks held, then letting them contend.
 *  - The test polls pg_locks / pg_stat_activity with a bounded
 *    deadline (never an unbounded wait), releases B's row, and
 *    only opens the barrier once the worker is parked on it and
 *    the sweep is observed waiting on a lock. On pre-fix code
 *    the sweep instead parks on the barrier holding A's row;
 *    releasing B then lets the worker lock B and the two
 *    deadlock, which the bounded lock_timeout surfaces as a
 *    test failure instead of a hung suite.
 *  - Final state is exact, not either/or: A's mail is
 *    failed-exhausted by the worker, B's is cancelled by the
 *    sweep, both payloads erased, and audit_logs carries
 *    identity.invite_expired for both invites plus
 *    identity.invite_mail_failed for A only.
 *
 * Bounded lock/statement timeouts on both store connections
 * keep any regression a fast failure (40P01/55P03/57014).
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
// Advisory-lock barrier keys: (class, participant). 1 = expiry
// sweep, 2 = mail worker, 99 = test release signal.
const BARRIER_CLASS = 9100;

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('identity invites outbox expiry race (PostgreSQL)', () => {
  let ds: DataSource;
  let expiryDs: DataSource;
  let claimDs: DataSource;
  let expiryStore: PgInviteStore;
  let claimStore: PgInviteStore;

  const storeDs = (appName: string) =>
    new DataSource({
      type: 'postgres',
      ...testDbOptions(),
      synchronize: false,
      extra: {
        options:
          `-c application_name=${appName}` +
          ' -c lock_timeout=10000 -c statement_timeout=20000',
      },
    });

  /** Participants currently parked on the barrier. */
  const barrierParticipants = async (): Promise<number[]> => {
    const rows = (await ds.query(
      `SELECT objid::int AS participant FROM pg_locks
        WHERE locktype = 'advisory' AND classid::int = $1
          AND objid::int IN (1, 2) AND granted
        ORDER BY objid`,
      [BARRIER_CLASS],
    )) as Array<{ participant: number }>;
    return rows.map((r) => r.participant);
  };

  /** Is the expiry sweep blocked waiting for a row lock? */
  const expiryWaitingOnLock = async (): Promise<boolean> => {
    const rows = (await ds.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE application_name = 'outbox-race-expiry'
          AND wait_event_type = 'Lock'`,
    )) as Array<{ n: number }>;
    return rows[0].n > 0;
  };

  /**
   * Poll `probe` until it returns a non-null value or the
   * bounded deadline passes; on timeout fail with the last
   * observed barrier/activity state, never hang.
   */
  const waitFor = async <T>(
    label: string,
    probe: () => Promise<T | null>,
  ): Promise<T> => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const value = await probe();
      if (value !== null) return value;
      if (Date.now() > deadline) {
        const activity = await ds.query(
          `SELECT application_name, state, wait_event_type,
                  wait_event
             FROM pg_stat_activity
            WHERE application_name LIKE 'outbox-race-%'`,
        ).catch(() => []);
        throw new Error(
          `barrier handshake timed out waiting for ${label}; ` +
          `participants=${JSON.stringify(await barrierParticipants())} ` +
          `activity=${JSON.stringify(activity)}`,
        );
      }
      await sleep(25);
    }
  };

  beforeAll(async () => {
    ds = await resetTestDb();
    expiryDs = storeDs('outbox-race-expiry');
    claimDs = storeDs('outbox-race-claim');
    await expiryDs.initialize();
    await claimDs.initialize();
    expiryStore = new PgInviteStore(expiryDs);
    claimStore = new PgInviteStore(claimDs);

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
    // Barrier trigger: on each store transaction's first outbox
    // UPDATE (its row lock already taken), register an
    // advisory xact lock visible in pg_locks, then wait —
    // bounded — until both participants arrived or the test
    // takes the release lock. Other connections (seed/assert)
    // pass straight through.
    await ds.query(
      `CREATE OR REPLACE FUNCTION outbox_race_barrier()
       RETURNS trigger AS $$
       DECLARE
         participant int;
         waited int := 0;
       BEGIN
         participant := CASE current_setting('application_name')
           WHEN 'outbox-race-expiry' THEN 1
           WHEN 'outbox-race-claim' THEN 2
           ELSE 0 END;
         IF participant = 0
            OR current_setting('outbox_race.done', true) = '1' THEN
           RETURN NEW;
         END IF;
         PERFORM set_config('outbox_race.done', '1', true);
         PERFORM pg_try_advisory_xact_lock(${BARRIER_CLASS}, participant);
         LOOP
           EXIT WHEN (
             SELECT count(*) FROM pg_locks
              WHERE locktype = 'advisory'
                AND classid::int = ${BARRIER_CLASS}
                AND objid::int IN (1, 2) AND granted) >= 2
             OR EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory'
                AND classid::int = ${BARRIER_CLASS}
                AND objid::int = 99 AND granted);
           waited := waited + 1;
           IF waited > 320 THEN
             RAISE EXCEPTION 'outbox race barrier timeout';
           END IF;
           PERFORM pg_sleep(0.025);
         END LOOP;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await ds.query(
      `CREATE TRIGGER outbox_race_barrier_trigger
       BEFORE UPDATE ON identity_mail_outbox
       FOR EACH ROW EXECUTE FUNCTION outbox_race_barrier()`,
    );
  });

  afterAll(async () => {
    await ds.query(
      'DROP TRIGGER IF EXISTS outbox_race_barrier_trigger ' +
      'ON identity_mail_outbox',
    ).catch(() => undefined);
    await ds.query(
      'DROP FUNCTION IF EXISTS outbox_race_barrier()',
    ).catch(() => undefined);
    await claimDs.destroy();
    await expiryDs.destroy();
    await ds.destroy();
    await dropTestDb();
  });

  it('expiry sweep vs claimDueMail: handshake, no 40P01, ' +
     'exact settle + audit + payload erasure', async () => {
    // Hold B's mail row so the worker must SKIP-LOCK it and
    // settle A, while the sweep's id-ordered cancel blocks on
    // B first. Released mid-handshake below.
    const holder = ds.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    await holder.query(
      'SELECT id FROM identity_mail_outbox WHERE id = $1 FOR UPDATE',
      [OUT_B],
    );

    const now = new Date();
    const settled = Promise.allSettled([
      expiryStore.listInvites(ORG, null, now),
      claimStore.claimDueMail(now, 20),
    ]);
    try {
      // Handshake phase 1: one side reaches its first outbox
      // UPDATE and parks on the barrier holding its row lock
      // (worker on fixed code, sweep on pre-fix code).
      const first = await waitFor('first barrier participant', async () => {
        const participants = await barrierParticipants();
        return participants.length > 0 ? participants : null;
      });
      expect(first.length).toBeGreaterThan(0);

      // Release B's row: now the sweep can take B and contend
      // for A (fixed), or the worker can take B and contend
      // for A (pre-fix deadlock path).
      await holder.commitTransaction();

      // Handshake phase 2: open the barrier only once overlap
      // is proven — both parked, or worker parked while the
      // sweep is observed waiting on the worker's row lock.
      const overlap = await waitFor('proven overlap', async () => {
        const participants = await barrierParticipants();
        if (participants.length >= 2) return 'both-parked';
        if (participants.includes(2) && await expiryWaitingOnLock()) {
          return 'worker-parked-sweep-waiting';
        }
        return null;
      });
      expect(['both-parked', 'worker-parked-sweep-waiting'])
        .toContain(overlap);
      await ds.query('SELECT pg_advisory_lock($1, 99)', [BARRIER_CLASS]);
    } finally {
      if (holder.isTransactionActive) {
        await holder.rollbackTransaction().catch(() => undefined);
      }
      await holder.release();
    }

    const results = await settled;
    await ds.query('SELECT pg_advisory_unlock($1, 99)', [BARRIER_CLASS])
      .catch(() => undefined);
    const failures = results
      .filter((r) => r.status === 'rejected')
      .map((r) => {
        const e = (r as PromiseRejectedResult).reason as
          { code?: string; message?: string };
        return `${e.code ?? 'error'}: ${e.message ?? ''}`;
      });
    // Deadlock (40P01), lock timeout (55P03), statement
    // timeout (57014) and barrier timeout all land here.
    expect(failures).toEqual([]);
    // Exhausted rows are settled, never handed out as claims.
    const claim = results[1] as PromiseFulfilledResult<unknown[]>;
    expect(claim.value).toEqual([]);

    const invites = (await ds.query(
      `SELECT id, status FROM human_invites
        WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[INV_A, INV_B]],
    )) as Array<{ id: string; status: string }>;
    expect(invites).toEqual([
      { id: INV_A, status: 'expired' },
      { id: INV_B, status: 'expired' },
    ]);

    // Exact per-row outcome: worker failed A (exhausted),
    // sweep cancelled B; payload erased on both.
    const mail = (await ds.query(
      `SELECT id, invite_id, status, payload_ciphertext,
              last_error_code
         FROM identity_mail_outbox
        WHERE id = ANY($1::uuid[]) ORDER BY id`,
      [[OUT_A, OUT_B]],
    )) as Array<{
      id: string; invite_id: string; status: string;
      payload_ciphertext: string | null;
      last_error_code: string | null;
    }>;
    expect(mail).toEqual([
      {
        id: OUT_B, invite_id: INV_B, status: 'cancelled',
        payload_ciphertext: null, last_error_code: null,
      },
      {
        id: OUT_A, invite_id: INV_A, status: 'failed',
        payload_ciphertext: null,
        last_error_code: 'mail_attempts_exhausted',
      },
    ]);

    // Both sides audited in their own transaction: expiry for
    // both invites, mail-failed only for the worker's row.
    const audit = (await ds.query(
      `SELECT action, target_id, actor, tenant_id
         FROM audit_logs
        WHERE target_id = ANY($1::text[])
        ORDER BY action, target_id`,
      [[INV_A, INV_B]],
    )) as Array<{
      action: string; target_id: string; actor: string;
      tenant_id: string;
    }>;
    expect(audit).toEqual([
      {
        action: 'identity.invite_expired', target_id: INV_A,
        actor: 'system', tenant_id: ORG,
      },
      {
        action: 'identity.invite_expired', target_id: INV_B,
        actor: 'system', tenant_id: ORG,
      },
      {
        action: 'identity.invite_mail_failed', target_id: INV_A,
        actor: 'system', tenant_id: ORG,
      },
    ]);
  });
});
