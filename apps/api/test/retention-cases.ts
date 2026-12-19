import { randomUUID } from 'node:crypto';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import { Message, MessageStatus } from '../src/database/entities/message.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';
import { ThreadKind } from '../src/database/entities/thread.entity';
import { RETENTION_LOCK_KEY } from '../src/retention/retention.service';
import { RetentionContext } from './retention-context';

const DAY = 24 * 3600 * 1000;

export function registerRetentionCases(ctx: RetentionContext): void {
  it('A11: retention marks un-acked messages expired, then purges them on the next run', async () => {
    const thread = await ctx.messaging.createThread(ctx.hanah.id, ThreadKind.Direct, [
      ctx.peter.handle,
    ]);
    const sent = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'will expire',
      randomUUID(),
    );
    await ctx.ds
      .getRepository(Message)
      .update({ id: sent.messageId }, { expiresAt: new Date(Date.now() - 1000) });
    const first = await ctx.retention.runOnce();
    expect(first.markedExpired).toBeGreaterThanOrEqual(1);
    const marked = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(marked?.status).toBe('expired');
    expect(marked?.expiredAt).not.toBeNull();
    // 6.4: an immediate second run must not purge the just-marked row
    // (the `expired` state is visible for at least one full interval).
    const immediate = await ctx.retention.runOnce();
    expect(immediate.skipped).toBe(false);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).not.toBeNull();
    // Simulate one ctx.retention interval passing since the mark.
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const second = await ctx.retention.runOnce();
    expect(second.purgedExpired).toBeGreaterThanOrEqual(1);
    const gone = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(gone).toBeNull();
    // Queue entries cascade with the purged message.
    const entries = await ctx.ds
      .getRepository(QueueEntry)
      .find({ where: { messageId: sent.messageId } });
    expect(entries).toHaveLength(0);
  });

  it('A11: retention purges acked, dead-letter and old audit rows past their TTL', async () => {
    // Acked message past 24 h.
    const thread = await ctx.messaging.createThread(ctx.hanah.id, ThreadKind.Direct, [
      ctx.ethan.handle,
    ]);
    const sent = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'acked long ago',
      randomUUID(),
    );
    await ctx.queue.claim(ctx.ethan.id);
    await ctx.queue.ackByMessageIds(ctx.ethan.id, [sent.messageId]);
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Dead-letter message past 14 days.
    const dead = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'dead long ago',
      randomUUID(),
    );
    await ctx.ds.getRepository(Message).update(
      { id: dead.messageId },
      {
        status: MessageStatus.DeadLetter,
        expiresAt: new Date(Date.now() - 1000),
      },
    );
    // Audit row 31 days old.
    const auditRepo = ctx.ds.getRepository(AuditLog);
    const oldRow = auditRepo.create({
      tenantId: '00000000-0000-4000-8000-000000000001',
      actor: 'system',
      actorAgentId: null,
      action: 'test.old',
      targetType: null,
      targetId: null,
      metadata: null,
      createdAt: new Date(Date.now() - 31 * DAY),
    });
    await auditRepo.save(oldRow);

    const res = await ctx.retention.runOnce();
    expect(res.purgedAcked).toBeGreaterThanOrEqual(1);
    expect(res.purgedDeadLetter).toBeGreaterThanOrEqual(1);
    expect(res.purgedAudit).toBeGreaterThanOrEqual(1);
    expect(
      await ctx.ds.getRepository(Message).findOne({ where: { id: sent.messageId } }),
    ).toBeNull();
    expect(
      await ctx.ds.getRepository(Message).findOne({ where: { id: dead.messageId } }),
    ).toBeNull();
    expect(await auditRepo.findOne({ where: { id: oldRow.id } })).toBeNull();
  });

  it('A11/4.5: future-expiry rows are untouched while overdue rows are processed', async () => {
    const thread = await ctx.messaging.createThread(ctx.hanah.id, ThreadKind.Direct, [
      ctx.peter.handle,
    ]);
    // Overdue un-acked message: marked `expired` on run N.
    const overdue = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'overdue, mark me',
      randomUUID(),
    );
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: overdue.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Future-expiry un-acked message: must survive every run untouched.
    const future = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'not due yet',
      randomUUID(),
    );
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: future.messageId },
        { expiresAt: new Date(Date.now() + 6 * DAY) },
      );
    // Overdue acked message: purged on the same run.
    const acked = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'acked and overdue',
      randomUUID(),
    );
    await ctx.queue.claim(ctx.peter.id);
    await ctx.queue.ackByMessageIds(ctx.peter.id, [acked.messageId]);
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: acked.messageId },
        { expiresAt: new Date(Date.now() - 1000) },
      );
    // Future-expiry acked message: must survive.
    const ackedFuture = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'acked, not due yet',
      randomUUID(),
    );
    await ctx.queue.claim(ctx.peter.id);
    await ctx.queue.ackByMessageIds(ctx.peter.id, [ackedFuture.messageId]);

    const first = await ctx.retention.runOnce();
    expect(first.markedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: overdue.messageId } }),
    ).toMatchObject({ status: 'expired' });
    const futureRow = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: future.messageId } });
    // `claim` below may have moved it queued -> delivered; either way
    // ctx.retention must not have marked it expired.
    expect(['queued', 'delivered']).toContain(futureRow?.status);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: acked.messageId } }),
    ).toBeNull();
    const ackedFutureRow = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: ackedFuture.messageId } });
    expect(ackedFutureRow?.status).toBe('acked');

    // Run N+1 (one interval after the mark — simulated by backdating
    // `expired_at`, 6.4) purges the marked row; future rows survive.
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: overdue.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const second = await ctx.retention.runOnce();
    expect(second.purgedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: overdue.messageId } }),
    ).toBeNull();
    const futureRowAfter = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: future.messageId } });
    expect(['queued', 'delivered']).toContain(futureRowAfter?.status);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: ackedFuture.messageId } }),
    ).toMatchObject({ status: 'acked' });
  });

  it('6.4: a run overlapping the lock holder skips safely and deletes nothing early', async () => {
    const thread = await ctx.messaging.createThread(ctx.hanah.id, ThreadKind.Direct, [
      ctx.peter.handle,
    ]);
    const sent = await ctx.messaging.sendMessage(
      ctx.hanah.id,
      thread.id,
      'overlap guard',
      randomUUID(),
    );
    await ctx.ds
      .getRepository(Message)
      .update({ id: sent.messageId }, { expiresAt: new Date(Date.now() - 1000) });

    // Hold the ctx.retention advisory lock in a separate transaction, as a
    // concurrent run (timer vs manual trigger, or a second instance)
    // would. The run under test must skip, not interleave.
    let releaseLock!: () => void;
    let signalHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalHeld = resolve;
    });
    const lockTx = ctx.ds.transaction(async (manager) => {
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
      const skipped = await ctx.retention.runOnce();
      expect(skipped.skipped).toBe(true);
      expect(skipped.markedExpired).toBe(0);
      expect(skipped.purgedExpired).toBe(0);
      const row = await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } });
      expect(row).not.toBeNull();
      expect(row?.status).not.toBe(MessageStatus.Expired);
    } finally {
      releaseLock();
      await lockTx; // lock is released only when the holder commits
    }

    // After the holder finishes, a normal run marks it expired...
    const marked = await ctx.retention.runOnce();
    expect(marked.skipped).toBe(false);
    expect(marked.markedExpired).toBeGreaterThanOrEqual(1);
    const row = await ctx.ds
      .getRepository(Message)
      .findOne({ where: { id: sent.messageId } });
    expect(row?.status).toBe(MessageStatus.Expired);
    expect(row?.expiredAt).not.toBeNull();

    // ...and five concurrent runs right after cannot purge it early:
    // at most one runs at a time (the rest skip or find nothing due),
    // and the minimum mark age protects the row regardless.
    await Promise.all(Array.from({ length: 5 }, () => ctx.retention.runOnce()));
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).not.toBeNull();

    // One interval after the mark, it purges normally.
    await ctx.ds
      .getRepository(Message)
      .update(
        { id: sent.messageId },
        { expiredAt: new Date(Date.now() - DAY - 1000) },
      );
    const purged = await ctx.retention.runOnce();
    expect(purged.purgedExpired).toBeGreaterThanOrEqual(1);
    expect(
      await ctx.ds
        .getRepository(Message)
        .findOne({ where: { id: sent.messageId } }),
    ).toBeNull();
  }, 60_000);

  it('queueDepth reports system totals and per-agent counts', async () => {
    const depth = await ctx.queue.queueDepth('00000000-0000-4000-8000-000000000001');
    expect(depth.byAgent.map((a) => a.handle).sort()).toEqual([
      'muse-ethan',
      'muse-hanah',
      'muse-peter',
    ]);
    expect(depth.totalPending).toBeGreaterThanOrEqual(0);
  });
}
