import { randomBytes, randomUUID } from 'node:crypto';
// Test-environment isolation MUST be imported first (see test-env.ts):
// it deletes a leaked DATABASE_URL from the shell.
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CryptoModule } from '../src/crypto/crypto.module';
import { Agent } from '../src/database/entities/agent.entity';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../src/database/entities/queue-entry.entity';
import { ThreadKind } from '../src/database/entities/thread.entity';
import { MessagingService } from '../src/messaging/messaging.service';
import { MessagingModule } from '../src/messaging/messaging.module';
import { QueueService } from '../src/queue/queue.service';
import { QueueModule } from '../src/queue/queue.module';
import { TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions } from './test-db';
import { restoreTestEnv } from './test-env';

// Test-only master key: generated fresh per run, never a real key.
process.env.MASTER_KEY = randomBytes(32).toString('hex');

/**
 * CODE-REVIEW-REMEDIATION-2026-12-08, findings 4.1 + 4.2:
 * - 4.1: ack must be bound to the claiming batch and a live lease.
 *   Acking an entry from a foreign (stale) batch, or after its lease
 *   expired, must land in `missing` — never ack the entry.
 * - 4.2: requeue of an expired lease must be atomic: concurrent
 *   requeueExpired() calls (or a claim racing a requeue) must act on
 *   an entry at most once.
 *
 * Repro-first: these tests were written against the unfixed service
 * and fail there (see the remediation report for the pre-fix runs).
 */
describe('Queue ack binding + atomic requeue (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let messaging: MessagingService;
  let queue: QueueService;
  let ds: DataSource;
  let hanah: Agent;
  let peter: Agent;

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter] = await agentRepo.save([
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-hanah', displayName: 'Hanah' }),
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', displayName: 'Peter' }),
    ]);

    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...testDbOptions(),
          entities: TEST_ENTITIES,
          synchronize: false,
        } as never),
        CryptoModule,
        MessagingModule,
        QueueModule,
      ],
    }).compile();
    await moduleRef.init();
    messaging = moduleRef.get(MessagingService);
    queue = moduleRef.get(QueueService);
    ds = moduleRef.get(DataSource);
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  async function expireLease(entryId: string): Promise<void> {
    await ds
      .getRepository(QueueEntry)
      .update({ id: entryId }, { leasedUntil: new Date(Date.now() - 1000) });
  }

  /**
   * Simulate time passing past the requeue backoff: a requeued entry is
   * only claimable once `nextRetryAt` is reached. Fast-forward it here
   * instead of waiting out the real backoff (10 s, 20 s, ...).
   */
  async function clearRetryAt(entryId: string): Promise<void> {
    await ds
      .getRepository(QueueEntry)
      .update({ id: entryId }, { nextRetryAt: new Date(Date.now() - 1000) });
  }

  /** Send one DM from Hanah to Peter and claim it; returns the entry. */
  async function sendAndClaim(
    text: string,
  ): Promise<{ messageId: string; batchId: string; entryId: string }> {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(hanah.id, thread.id, text, randomUUID());
    const claimed = await queue.claim(peter.id);
    const entry = claimed.entries.find((e) => e.messageId === sent.messageId);
    expect(entry).toBeDefined();
    return { messageId: sent.messageId, batchId: claimed.batchId, entryId: entry!.id };
  }

  /** Bring an entry to `acked` whatever state the test left it in. */
  async function settleEntry(entryId: string): Promise<void> {
    const repo = ds.getRepository(QueueEntry);
    const row = await repo.findOne({ where: { id: entryId } });
    if (!row) return;
    if (row.status === QueueEntryStatus.Acked) return;
    if (row.status === QueueEntryStatus.DeadLetter) return;
    if (
      row.status === QueueEntryStatus.Claimed &&
      row.batchId &&
      row.leasedUntil &&
      row.leasedUntil > new Date()
    ) {
      await queue.ack(peter.id, row.batchId, [entryId]);
      return;
    }
    // Expired lease or pending: requeue (no-op if pending), then
    // claim past the backoff and ack under the fresh batch.
    if (row.status === QueueEntryStatus.Claimed) {
      await queue.requeueExpired(peter.id);
    }
    await clearRetryAt(entryId);
    const claimed = await queue.claim(peter.id);
    const entry = claimed.entries.find((e) => e.id === entryId);
    if (entry) await queue.ack(peter.id, claimed.batchId, [entry.id]);
  }

  // ---- 4.1: ack bound to batch + live lease -------------------------------

  it('4.1a: ack with a stale batchId lands in missing; entry stays claimed under the new batch', async () => {
    const { messageId, batchId: batch1, entryId } =
      await sendAndClaim('stale batch ack');
    await expireLease(entryId);
    await queue.requeueExpired(peter.id);
    await clearRetryAt(entryId);
    const second = await queue.claim(peter.id);
    const again = second.entries.find((e) => e.messageId === messageId);
    expect(again).toBeDefined();
    expect(again?.attemptCount).toBe(2);
    expect(second.batchId).not.toBe(batch1);

    const res = await queue.ack(peter.id, batch1, [entryId]);
    expect(res.acked).toEqual([]);
    expect(res.missing).toEqual([entryId]);

    const row = await ds
      .getRepository(QueueEntry)
      .findOne({ where: { id: entryId } });
    expect(row?.status).toBe(QueueEntryStatus.Claimed);
    expect(row?.batchId).toBe(second.batchId);

    await settleEntry(entryId);
  });

  it('4.1b: late ack after lease expiry (no requeue) lands in missing', async () => {
    const { batchId, entryId } = await sendAndClaim('late ack');
    await expireLease(entryId);
    const res = await queue.ack(peter.id, batchId, [entryId]);
    expect(res.acked).toEqual([]);
    expect(res.missing).toEqual([entryId]);

    const row = await ds
      .getRepository(QueueEntry)
      .findOne({ where: { id: entryId } });
    expect(row?.status).toBe(QueueEntryStatus.Claimed);

    await settleEntry(entryId);
  });

  it('4.1c: MCP ackByMessageIds after lease expiry lands in missing', async () => {
    const { messageId, entryId } = await sendAndClaim('mcp late ack');
    await expireLease(entryId);
    const res = await queue.ackByMessageIds(peter.id, [messageId]);
    expect(res.acked).toEqual([]);
    expect(res.missing).toEqual([messageId]);

    const row = await ds
      .getRepository(QueueEntry)
      .findOne({ where: { id: entryId } });
    expect(row?.status).toBe(QueueEntryStatus.Claimed);

    await settleEntry(entryId);
  });

  // ---- 4.2: atomic requeue of expired leases ------------------------------

  it('4.2a: 10 concurrent requeueExpired() calls requeue one expired entry exactly once', async () => {
    const { entryId } = await sendAndClaim('concurrent requeue');
    await expireLease(entryId);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => queue.requeueExpired(peter.id)),
    );
    const requeued = results.reduce((sum, r) => sum + r.requeued, 0);
    const deadLettered = results.reduce((sum, r) => sum + r.deadLettered, 0);
    expect(requeued).toBe(1);
    expect(deadLettered).toBe(0);

    await settleEntry(entryId);
  });

  it('4.2a-dead: 10 concurrent requeueExpired() calls dead-letter an entry at 5 attempts exactly once', async () => {
    const { entryId } = await sendAndClaim('concurrent dead-letter');
    await ds
      .getRepository(QueueEntry)
      .update({ id: entryId }, { attemptCount: 5 });
    await expireLease(entryId);
    const auditBefore = await ds.getRepository(AuditLog).count({
      where: { action: 'queue.dead_letter' },
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => queue.requeueExpired(peter.id)),
    );
    const requeued = results.reduce((sum, r) => sum + r.requeued, 0);
    const deadLettered = results.reduce((sum, r) => sum + r.deadLettered, 0);
    expect(requeued).toBe(0);
    expect(deadLettered).toBe(1);
    const auditAfter = await ds.getRepository(AuditLog).count({
      where: { action: 'queue.dead_letter' },
    });
    expect(auditAfter - auditBefore).toBe(1);

    const row = await ds
      .getRepository(QueueEntry)
      .findOne({ where: { id: entryId } });
    expect(row?.status).toBe(QueueEntryStatus.DeadLetter);
  });

  it('4.2b: claim racing requeueExpired() never puts an entry in two batches', async () => {
    for (let i = 0; i < 50; i++) {
      const { entryId } = await sendAndClaim(`race ${i}`);
      await expireLease(entryId);
      const [claimRes] = await Promise.all([
        queue.claim(peter.id),
        queue.requeueExpired(peter.id),
      ]);
      const inClaim = claimRes.entries.some((e) => e.id === entryId);
      const row = await ds
        .getRepository(QueueEntry)
        .findOne({ where: { id: entryId } });
      if (inClaim) {
        // The claim won: the row must still be claimed under that batch.
        expect(row?.status).toBe(QueueEntryStatus.Claimed);
        expect(row?.batchId).toBe(claimRes.batchId);
      } else {
        // The requeue won (or the claim skipped the locked row): the
        // entry must be pending, not claimed under any batch.
        expect(row?.status).toBe(QueueEntryStatus.Pending);
        expect(row?.batchId).toBeNull();
      }
      await settleEntry(entryId);
    }
  }, 120_000);
});
