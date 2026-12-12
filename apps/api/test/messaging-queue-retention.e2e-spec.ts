import { randomBytes, randomUUID } from 'node:crypto';
// Test-environment isolation MUST be imported first (see test-env.ts):
// it deletes a leaked DATABASE_URL from the shell. This suite builds
// its own DataSource from testDbOptions() and never reads DATABASE_URL,
// but the import also protects any module it pulls in that does.
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CryptoModule } from '../src/crypto/crypto.module';
import { Agent } from '../src/database/entities/agent.entity';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import { Message, MessageStatus } from '../src/database/entities/message.entity';
import { ProcessedEvent } from '../src/database/entities/processed-event.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
import { MessagingService } from '../src/messaging/messaging.service';
import { MessagingModule } from '../src/messaging/messaging.module';
import { QueueService } from '../src/queue/queue.service';
import { QueueModule } from '../src/queue/queue.module';
import {
  RETENTION_LOCK_KEY,
  RetentionService,
} from '../src/retention/retention.service';
import { RetentionModule } from '../src/retention/retention.module';
import { TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions } from './test-db';
import { restoreTestEnv } from './test-env';

// Test-only master key: generated fresh per run, never a real key.
process.env.MASTER_KEY = randomBytes(32).toString('hex');

const DAY = 24 * 3600 * 1000;

describe('Messaging + Queue + Retention (integration, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let messaging: MessagingService;
  let queue: QueueService;
  let retention: RetentionService;
  let ds: DataSource;
  let hanah: Agent;
  let peter: Agent;
  let ethan: Agent;

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter, ethan] = await agentRepo.save([
      agentRepo.create({ handle: 'muse-hanah', displayName: 'Hanah' }),
      agentRepo.create({ handle: 'muse-peter', displayName: 'Peter' }),
      agentRepo.create({ handle: 'muse-ethan', displayName: 'Ethan' }),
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
        RetentionModule,
      ],
    }).compile();
    await moduleRef.init();
    messaging = moduleRef.get(MessagingService);
    queue = moduleRef.get(QueueService);
    retention = moduleRef.get(RetentionService);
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

  it('A12/DM: creates a DM thread; the same pair returns the existing thread', async () => {
    const first = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    expect(first.kind).toBe('dm');
    expect(first.members).toHaveLength(2);
    const second = await messaging.createThread(peter.id, ThreadKind.Direct, [
      hanah.handle,
    ]);
    expect(second.id).toBe(first.id);
    const count = await ds.getRepository(Thread).count();
    expect(count).toBe(1);
  });

  it('group send creates one queue entry per recipient except the sender', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Group, [
      peter.handle,
      ethan.handle,
    ]);
    const res = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'hello group',
      randomUUID(),
    );
    expect(res.duplicate).toBe(false);
    expect(res.status).toBe('queued');
    const entries = await ds
      .getRepository(QueueEntry)
      .find({ where: { messageId: res.messageId } });
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.recipientAgentId).sort()).toEqual(
      [peter.id, ethan.id].sort(),
    );
    const message = await ds
      .getRepository(Message)
      .findOne({ where: { id: res.messageId } });
    expect(message?.contentCiphertext).toBeInstanceOf(Buffer);
    expect((message as unknown as Record<string, unknown>).text).toBeUndefined();
  });

  it('A5: same idempotency key x3 -> 1 message, 2x duplicate', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      ethan.handle,
    ]);
    const key = randomUUID();
    const r1 = await messaging.sendMessage(hanah.id, thread.id, 'dedup me', key);
    const r2 = await messaging.sendMessage(hanah.id, thread.id, 'dedup me', key);
    const r3 = await messaging.sendMessage(hanah.id, thread.id, 'dedup me', key);
    expect(r1.duplicate).toBe(false);
    expect(r2.duplicate).toBe(true);
    expect(r3.duplicate).toBe(true);
    expect(r2.messageId).toBe(r1.messageId);
    expect(r3.messageId).toBe(r1.messageId);
    const messages = await ds
      .getRepository(Message)
      .find({ where: { senderAgentId: hanah.id, idempotencyKey: key } });
    expect(messages).toHaveLength(1);
    const entries = await ds
      .getRepository(QueueEntry)
      .find({ where: { messageId: r1.messageId } });
    expect(entries).toHaveLength(1);
  });

  it('claim is atomic with a 300 s lease and decrypted content; empty claim returns count 0', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    await messaging.sendMessage(hanah.id, thread.id, 'claim me', randomUUID());
    const claimed = await queue.claim(peter.id);
    expect(claimed.count).toBeGreaterThanOrEqual(1);
    expect(claimed.leaseSeconds).toBe(300);
    const target = claimed.messages.find((m) => m.text === 'claim me');
    expect(target).toBeDefined();
    const entry = claimed.entries.find((e) => e.id === target?.queueEntryId);
    expect(entry?.status).toBe('claimed');
    expect(entry?.attemptCount).toBe(1);
    expect(entry?.batchId).toBe(claimed.batchId);
    const leasedMs =
      new Date(entry?.leasedUntil as string).getTime() - Date.now();
    expect(leasedMs).toBeGreaterThan(290_000);
    expect(leasedMs).toBeLessThanOrEqual(300_000);
    // Second claim sees nothing pending (all claimed).
    const again = await queue.claim(peter.id);
    expect(again.count).toBe(0);
    expect(again.batchId).not.toBe(claimed.batchId);
    // Acknowledge so later tests start clean.
    await queue.ack(peter.id, claimed.batchId, claimed.entries.map((e) => e.id));
  });

  it('A8: ack is idempotent — second ack lands in missing, no duplicate processed row', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      ethan.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'ack me twice',
      randomUUID(),
    );
    const claimed = await queue.claim(ethan.id);
    const entry = claimed.entries.find((e) => e.messageId === sent.messageId);
    expect(entry).toBeDefined();
    const first = await queue.ack(ethan.id, claimed.batchId, [entry!.id]);
    expect(first.acked).toEqual([entry!.id]);
    expect(first.missing).toEqual([]);
    const second = await queue.ack(ethan.id, claimed.batchId, [entry!.id]);
    expect(second.acked).toEqual([]);
    expect(second.missing).toEqual([entry!.id]);
    const events = await ds
      .getRepository(ProcessedEvent)
      .find({ where: { eventId: `ack:${sent.messageId}:${ethan.id}` } });
    expect(events).toHaveLength(1);
    expect(events[0].handler).toBe('queue.ack');
    const message = await ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(message?.status).toBe('acked');
    expect(message?.ackedAt).not.toBeNull();
    const ttlMs =
      new Date(message!.expiresAt).getTime() -
      new Date(message!.ackedAt as Date).getTime();
    expect(ttlMs).toBeGreaterThan(23 * 3600 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(24 * 3600 * 1000);
  });

  it('ackByMessageIds (MCP) acks by message id and is idempotent', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      ethan.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'mcp ack',
      randomUUID(),
    );
    await queue.claim(ethan.id);
    const first = await queue.ackByMessageIds(ethan.id, [sent.messageId]);
    expect(first.batchId).toBe('');
    expect(first.acked).toEqual([sent.messageId]);
    const second = await queue.ackByMessageIds(ethan.id, [sent.messageId]);
    expect(second.acked).toEqual([]);
    expect(second.missing).toEqual([sent.messageId]);
  });

  it('A7: lease expiry requeues and re-delivers; attempt count grows', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'crash before ack',
      randomUUID(),
    );
    const first = await queue.claim(peter.id);
    const entry = first.entries.find((e) => e.messageId === sent.messageId);
    expect(entry).toBeDefined();
    await expireLease(entry!.id);
    const requeued = await queue.requeueExpired(peter.id);
    expect(requeued.requeued).toBeGreaterThanOrEqual(1);
    await clearRetryAt(entry!.id);
    const second = await queue.claim(peter.id);
    const again = second.entries.find((e) => e.messageId === sent.messageId);
    expect(again).toBeDefined();
    expect(again?.attemptCount).toBe(2);
    expect(again?.status).toBe('claimed');
    await queue.ack(peter.id, second.batchId, [again!.id]);
  });

  it('dead-letters after 5 attempts and audits queue.dead_letter', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      ethan.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'never acked',
      randomUUID(),
    );
    let last: { requeued: number; deadLettered: number } = {
      requeued: 0,
      deadLettered: 0,
    };
    for (let i = 0; i < 5; i++) {
      const claimed = await queue.claim(ethan.id);
      const entry = claimed.entries.find((e) => e.messageId === sent.messageId);
      expect(entry).toBeDefined();
      expect(entry?.attemptCount).toBe(i + 1);
      await expireLease(entry!.id);
      last = await queue.requeueExpired(ethan.id);
      if (last.deadLettered === 0) await clearRetryAt(entry!.id);
    }
    expect(last.deadLettered).toBe(1);
    const entry = await ds.getRepository(QueueEntry).findOne({
      where: { messageId: sent.messageId, recipientAgentId: ethan.id },
    });
    expect(entry?.status).toBe('dead_letter');
    const message = await ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(message?.status).toBe('dead_letter');
    const audit = await ds.getRepository(AuditLog).find({
      where: { action: 'queue.dead_letter' },
    });
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });

  it('non-members cannot see a thread or its messages (404)', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    await expect(messaging.getThread(ethan.id, thread.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      messaging.listMessages(ethan.id, thread.id, {}),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      messaging.sendMessage(ethan.id, thread.id, 'intruder', randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('addMember to a DM is 422; adding an existing member is 409', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    await expect(
      messaging.addMember(hanah.id, thread.id, ethan.handle),
    ).rejects.toMatchObject({ status: 422 });
    const group = await messaging.createThread(hanah.id, ThreadKind.Group, [
      peter.handle,
    ]);
    await expect(
      messaging.addMember(hanah.id, group.id, peter.handle),
    ).rejects.toMatchObject({ status: 409 });
    const added = await messaging.addMember(hanah.id, group.id, ethan.handle);
    expect(added.agentId).toBe(ethan.id);
    const removed = await messaging.removeMember(hanah.id, group.id, ethan.id);
    expect(removed.removed).toBe(true);
  });

  it('listMessages/getMessage return metadata only (no content)', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'metadata only please',
      randomUUID(),
    );
    const page = await messaging.listMessages(hanah.id, thread.id, {});
    const row = page.data.find((m) => m.id === sent.messageId);
    expect(row).toBeDefined();
    expect(row as unknown as Record<string, unknown>).not.toHaveProperty('text');
    const one = await messaging.getMessage(hanah.id, sent.messageId);
    expect(one as unknown as Record<string, unknown>).not.toHaveProperty('text');
    expect(one.status).toBe('queued');
  });

  it('sendToRecipient (MCP): handle finds/creates the DM; group: sends to a group', async () => {
    const res = await messaging.sendToRecipient(
      hanah.id,
      peter.handle,
      'via mcp handle',
      randomUUID(),
    );
    expect(res.threadId).toBeTruthy();
    expect(res.duplicate).toBe(false);
    const group = await messaging.createThread(hanah.id, ThreadKind.Group, [
      peter.handle,
      ethan.handle,
    ]);
    const gres = await messaging.sendToRecipient(
      hanah.id,
      `group:${group.id}`,
      'via mcp group',
      randomUUID(),
    );
    expect(gres.threadId).toBe(group.id);
    await expect(
      messaging.sendToRecipient(hanah.id, 'muse-ghost', 'x', randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('A11: retention marks un-acked messages expired, then purges them on the next run', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'will expire',
      randomUUID(),
    );
    await ds
      .getRepository(Message)
      .update({ id: sent.messageId }, { expiresAt: new Date(Date.now() - 1000) });
    const first = await retention.runOnce();
    expect(first.markedExpired).toBeGreaterThanOrEqual(1);
    const marked = await ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(marked?.status).toBe('expired');
    expect(marked?.expiredAt).not.toBeNull();
    // 6.4: an immediate second run must not purge the just-marked row
    // (the `expired` state is visible for at least one full interval).
    const immediate = await retention.runOnce();
    expect(immediate.skipped).toBe(false);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).not.toBeNull();
    // Simulate one retention interval passing since the mark.
    await ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const second = await retention.runOnce();
    expect(second.purgedExpired).toBeGreaterThanOrEqual(1);
    const gone = await ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(gone).toBeNull();
    // Queue entries cascade with the purged message.
    const entries = await ds
      .getRepository(QueueEntry)
      .find({ where: { messageId: sent.messageId } });
    expect(entries).toHaveLength(0);
  });

  it('A11: retention purges acked, dead-letter and old audit rows past their TTL', async () => {
    // Acked message past 24 h.
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      ethan.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'acked long ago',
      randomUUID(),
    );
    await queue.claim(ethan.id);
    await queue.ackByMessageIds(ethan.id, [sent.messageId]);
    await ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Dead-letter message past 14 days.
    const dead = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'dead long ago',
      randomUUID(),
    );
    await ds.getRepository(Message).update(
      { id: dead.messageId },
      {
        status: MessageStatus.DeadLetter,
        expiresAt: new Date(Date.now() - 1000),
      },
    );
    // Audit row 31 days old.
    const auditRepo = ds.getRepository(AuditLog);
    const oldRow = auditRepo.create({
      actor: 'system',
      actorAgentId: null,
      action: 'test.old',
      targetType: null,
      targetId: null,
      metadata: null,
      createdAt: new Date(Date.now() - 31 * DAY),
    });
    await auditRepo.save(oldRow);

    const res = await retention.runOnce();
    expect(res.purgedAcked).toBeGreaterThanOrEqual(1);
    expect(res.purgedDeadLetter).toBeGreaterThanOrEqual(1);
    expect(res.purgedAudit).toBeGreaterThanOrEqual(1);
    expect(
      await ds.getRepository(Message).findOne({ where: { id: sent.messageId } }),
    ).toBeNull();
    expect(
      await ds.getRepository(Message).findOne({ where: { id: dead.messageId } }),
    ).toBeNull();
    expect(await auditRepo.findOne({ where: { id: oldRow.id } })).toBeNull();
  });

  it('A11/4.5: future-expiry rows are untouched while overdue rows are processed', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    // Overdue un-acked message: marked `expired` on run N.
    const overdue = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'overdue, mark me',
      randomUUID(),
    );
    await ds
      .getRepository(Message)
      .update(
        { id: overdue.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Future-expiry un-acked message: must survive every run untouched.
    const future = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'not due yet',
      randomUUID(),
    );
    await ds
      .getRepository(Message)
      .update(
        { id: future.messageId },
        { expiresAt: new Date(Date.now() + 6 * DAY) },
      );
    // Overdue acked message: purged on the same run.
    const acked = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'acked and overdue',
      randomUUID(),
    );
    await queue.claim(peter.id);
    await queue.ackByMessageIds(peter.id, [acked.messageId]);
    await ds
      .getRepository(Message)
      .update(
        { id: acked.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Future-expiry acked message: must survive.
    const ackedFuture = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'acked, not due yet',
      randomUUID(),
    );
    await queue.claim(peter.id);
    await queue.ackByMessageIds(peter.id, [ackedFuture.messageId]);

    const first = await retention.runOnce();
    expect(first.markedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: overdue.messageId } }),
    ).toMatchObject({ status: 'expired' });
    const futureRow = await ds
      .getRepository(Message)
      .findOne({ where: { id: future.messageId } });
    // `claim` below may have moved it queued -> delivered; either way
    // retention must not have marked it expired.
    expect(['queued', 'delivered']).toContain(futureRow?.status);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: acked.messageId } }),
    ).toBeNull();
    const ackedFutureRow = await ds
      .getRepository(Message)
      .findOne({ where: { id: ackedFuture.messageId } });
    expect(ackedFutureRow?.status).toBe('acked');

    // Run N+1 (one interval after the mark — simulated by backdating
    // `expired_at`, 6.4) purges the marked row; future rows survive.
    await ds
      .getRepository(Message)
      .update(
        { id: overdue.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const second = await retention.runOnce();
    expect(second.purgedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: overdue.messageId } }),
    ).toBeNull();
    const futureRowAfter = await ds
      .getRepository(Message)
      .findOne({ where: { id: future.messageId } });
    expect(['queued', 'delivered']).toContain(futureRowAfter?.status);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: ackedFuture.messageId } }),
    ).toMatchObject({ status: 'acked' });
  });

  it('6.4: a run overlapping the lock holder skips safely and deletes nothing early', async () => {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      'overlap guard',
      randomUUID(),
    );
    await ds
      .getRepository(Message)
      .update({ id: sent.messageId }, { expiresAt: new Date(Date.now() - 1000) });

    // Hold the retention advisory lock in a separate transaction, as a
    // concurrent run (timer vs manual trigger, or a second instance)
    // would. The run under test must skip, not interleave.
    let releaseLock!: () => void;
    let signalHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalHeld = resolve;
    });
    const lockTx = ds.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`,
        [RETENTION_LOCK_KEY],
      );
      signalHeld();
      await new Promise<void>((r) => {
        releaseLock = r;
      });
    });
    await lockHeld;
    try {
      const skipped = await retention.runOnce();
      expect(skipped.skipped).toBe(true);
      expect(skipped.markedExpired).toBe(0);
      expect(skipped.purgedExpired).toBe(0);
      const row = await ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } });
      expect(row).not.toBeNull();
      expect(row?.status).not.toBe(MessageStatus.Expired);
    } finally {
      releaseLock();
      await lockTx; // lock is released only when the holder commits
    }

    // After the holder finishes, a normal run marks it expired...
    const marked = await retention.runOnce();
    expect(marked.skipped).toBe(false);
    expect(marked.markedExpired).toBeGreaterThanOrEqual(1);
    const row = await ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(row?.status).toBe(MessageStatus.Expired);
    expect(row?.expiredAt).not.toBeNull();

    // ...and five concurrent runs right after cannot purge it early:
    // at most one runs at a time (the rest skip or find nothing due),
    // and the minimum mark age protects the row regardless.
    await Promise.all(Array.from({ length: 5 }, () => retention.runOnce()));
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).not.toBeNull();

    // One interval after the mark, it purges normally.
    await ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const purged = await retention.runOnce();
    expect(purged.purgedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).toBeNull();
  }, 60_000);

  it('queueDepth reports system totals and per-agent counts', async () => {
    const depth = await queue.queueDepth();
    expect(depth.byAgent.map((a) => a.handle).sort()).toEqual([
      'muse-ethan',
      'muse-hanah',
      'muse-peter',
    ]);
    expect(depth.totalPending).toBeGreaterThanOrEqual(0);
  });
});
