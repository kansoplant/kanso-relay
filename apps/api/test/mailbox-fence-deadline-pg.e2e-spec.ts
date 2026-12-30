/**
 * Mailbox fence deadline on real PostgreSQL (simulated data only).
 *
 * Regression for the PR122 R2 deadline defect: a send transaction
 * that starts before expiry but waits on the recipient advisory lock
 * until after expiry must still be refused. PostgreSQL now() is the
 * transaction-start timestamp, so the gate must evaluate the
 * deadline against the database wall clock after the lock is held.
 */
import './test-env';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import {
  MailboxFenceOps,
  assertEnqueueAllowed,
} from '../src/queue/mailbox-fence';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

const TENANT = '00000000-0000-4000-8000-0000000000f1';
const RECIPIENT = '11111111-1111-4111-8111-1111111111f1';
const SENDER = '22222222-2222-4222-8222-2222222222f1';
const KEY = 'deadline-lock-key';

describe('Mailbox fence deadline (integration, real PostgreSQL)', () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = await resetTestDb();
    await ds.query(
      `INSERT INTO organizations (id, name, slug)
       VALUES ($1, 'Fence Org', 'fence-org')`,
      [TENANT],
    );
    await ds.query(
      `INSERT INTO agents (id, tenant_id, handle, display_name)
       VALUES ($1, $3, 'fence-recipient', 'Recipient'),
              ($2, $3, 'fence-sender', 'Sender')`,
      [RECIPIENT, SENDER, TENANT],
    );
  });

  afterAll(async () => {
    await ds?.destroy();
    await dropTestDb();
    restoreTestEnv();
  });

  it('refuses the exact allowed send that waited on the lock past expiry', async () => {
    const ops = new MailboxFenceOps(ds);
    await ops.acquire(RECIPIENT, TENANT, {
      allowedSenderAgentId: SENDER,
      allowedIdempotencyKey: KEY,
      ttlSeconds: 60,
    });
    // Disposable scratch fence: shorten expiry so the lock wait
    // crosses it (test speed only, never a production reset).
    await ds.query(
      `UPDATE mailbox_fences
          SET expires_at = clock_timestamp() + interval '700 milliseconds'
        WHERE tenant_id = $1 AND recipient_agent_id = $2`,
      [TENANT, RECIPIENT],
    );

    const blocker = ds.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    await blocker.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`mailbox-fence:${RECIPIENT}`],
    );

    // Gate transaction starts before the deadline and blocks on the
    // same advisory lock until after expiry.
    const gate = ds.transaction((manager) =>
      assertEnqueueAllowed(manager, {
        tenantId: TENANT,
        recipientAgentIds: [RECIPIENT],
        senderAgentId: SENDER,
        idempotencyKey: KEY,
        messageId: randomUUID(),
      }),
    );
    const gateAssertion = expect(gate).rejects.toMatchObject({
      code: 'mailbox_fenced',
      status: 409,
    });

    await blocker.query(`SELECT pg_sleep(1.2)`);
    await blocker.commitTransaction();
    await blocker.release();
    await gateAssertion;

    const rows = await ds.query(
      `SELECT state, consumed_message_id FROM mailbox_fences
        WHERE tenant_id = $1 AND recipient_agent_id = $2`,
      [TENANT, RECIPIENT],
    );
    expect(rows[0].state).toBe('open');
    expect(rows[0].consumed_message_id).toBeNull();
    const queued = await ds.query(
      `SELECT COUNT(*)::int AS n FROM queue_entries
        WHERE tenant_id = $1 AND recipient_agent_id = $2`,
      [TENANT, RECIPIENT],
    );
    expect(queued[0].n).toBe(0);
  });
});
