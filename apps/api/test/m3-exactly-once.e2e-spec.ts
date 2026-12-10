/**
 * M3 exactly-once effects — A6 (12 unique) + A7 (crash before ack)
 * (Worker C, PHA 2).
 *
 * The REAL relay-polling hook (`apps/hook/hook.sh`, Worker A) claims
 * the batch and wakes once; the simulated worker then reads via MCP
 * `inbox` (`status: 'claimed'`) and acks over REST with the wake
 * payload's `batch_id` + `entry_ids`.
 *
 * - A6 (specification §8): 12 unique messages → each processed
 *   exactly once (effect), 0 lost, 0 duplicate. "Effect" here is the
 *   `processed_events` row (`ack:<message_id>:<agent_id>`, handler
 *   `queue.ack`): one row per message after ack, still one row after
 *   a second claim + second ack (which must report `missing`).
 * - A7: crash before ack → requeue after lease, re-delivered with
 *   exactly one effect. The "crash" is a worker that is woken and
 *   then dies without acking. Lease expiry is fast-forwarded the way
 *   `messaging-queue-retention.e2e-spec` does it (backdate
 *   `leased_until` in the DB, then `POST /queue/requeue-expired`,
 *   then backdate `next_retry_at` past the 10 s backoff) — UNLESS
 *   `M3_A7_REAL_WAIT=1`, which waits out the real 300 s lease
 *   instead. The fast path is mechanism evidence and is labelled as
 *   such in the results; it is NOT a measurement of the 300 s lease.
 *
 * A7 fast-path note: the hook's `seen.txt` dedup (240 s TTL) would
 * suppress a re-wake of the same message in the SAME hook dir, so
 * the re-delivery poll uses a FRESH hook dir — modelling a hook
 * restart. In the real-wait path the seen entry is 305 s old (> 240 s
 * TTL), so the same dir re-wakes it. The wait helpers
 * (`pollUntilWake`/`waitForWake`) only match wakes recorded AFTER
 * the wait starts: the first wake of the crashed message is already
 * in the file and must not satisfy the re-delivery wait (this bit
 * the first real-wait run, 2026-12-08: the wait returned instantly
 * on the stale wake and the inbox was still empty).
 *
 * All data is simulated; only the scratch DB is used.
 */
import './test-env';
import {
  HookHarness,
  ackBatch,
  bootTestApp,
  createAgent,
  inboxViaMcp,
  sendViaMcp,
  sleep,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
} from './m3/harness';
import { ProcessedEvent } from '../src/database/entities/processed-event.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';

const N = Number(process.env.M3_EXACTLY_ONCE_N ?? 12);
const A7_REAL_WAIT = process.env.M3_A7_REAL_WAIT === '1';
const JEST_TIMEOUT_MS = Number(
  process.env.M3_JEST_TIMEOUT_MS ?? (A7_REAL_WAIT ? 600_000 : 300_000),
);

jest.setTimeout(JEST_TIMEOUT_MS);

describe('M3 exactly-once effects: A6 + A7 (real PostgreSQL + real relay hook)', () => {
  let testApp: TestApp;
  let hook: HookHarness;
  let senderToken: string;
  let recipientToken: string;
  let recipientId: string;

  beforeAll(async () => {
    testApp = await bootTestApp();
    const sender = await createAgent(testApp, 'muse-ethan', 'Ethan');
    const recipient = await createAgent(testApp, 'muse-peter', 'Peter');
    senderToken = sender.token;
    recipientToken = recipient.token;
    recipientId = recipient.agentId;
    hook = new HookHarness({ relayUrl: testApp.relayUrl, token: recipientToken });
  }, JEST_TIMEOUT_MS);

  afterAll(async () => {
    hook?.cleanup();
    await testApp?.close();
  }, JEST_TIMEOUT_MS);

  async function processedAckCount(): Promise<number> {
    return testApp.seedDs.getRepository(ProcessedEvent).count({
      where: { handler: 'queue.ack' },
    });
  }

  it(`A6: ${N} unique messages → each exactly one effect, 0 lost, 0 duplicate`, async () => {
    const sent: { messageId: string; sentMs: number }[] = [];
    let mcpId = 300;
    for (let i = 0; i < N; i += 1) {
      const one = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M3 A6 probe ${i + 1}/${N} (simulated).`,
      );
      mcpId += 1;
      sent.push(one);
    }

    // One hook tick claims all 12 and wakes once.
    await hook.runOnce();
    const wakes = hook.wakes();
    expect(wakes).toHaveLength(1);
    expect(wakes[0].count).toBe(N);
    expect([...wakes[0].message_ids].sort()).toEqual(
      sent.map((s) => s.messageId).sort(),
    );

    // The worker reads the claimed batch and acks it in one batch.
    const inbox = await inboxViaMcp(testApp, recipientToken, mcpId, 50, 'claimed');
    expect(inbox.messages).toHaveLength(N);
    const { acked, missing } = await ackBatch(
      testApp,
      recipientToken,
      wakes[0].batch_id,
      wakes[0].entry_ids,
    );
    expect(acked).toHaveLength(N);
    expect(missing).toHaveLength(0);

    // Re-delivery attempt: nothing left to claim, re-ack is all missing.
    const claimAgain = await testApp.http
      .post('/queue/claim')
      .set('Authorization', `Bearer ${recipientToken}`)
      .send({})
      .expect(200);
    expect(claimAgain.body.count).toBe(0);
    const ackAgain = await ackBatch(testApp, recipientToken, wakes[0].batch_id, wakes[0].entry_ids);
    expect(ackAgain.acked).toHaveLength(0);
    expect([...ackAgain.missing].sort()).toEqual([...wakes[0].entry_ids].sort());

    // Exactly one effect per message, in the registry and in status.
    expect(await processedAckCount()).toBe(N);
    for (const s of sent) {
      const msg = await testApp.http
        .get(`/messages/${s.messageId}`)
        .set('Authorization', `Bearer ${recipientToken}`)
        .expect(200);
      expect(msg.body.status).toBe('acked');
    }

    const summary = {
      scenario: 'm3-a6',
      n: N,
      wakes: 1,
      claimed: N,
      acked: N,
      reclaimed: 0,
      reacked_missing: N,
      processed_ack_rows: await processedAckCount(),
      lost: 0,
      duplicate_effects: 0,
      hook_polls: hook.polls,
      harness_http_requests: testApp.httpRequests(),
    };
    const jsonlPath = writeJsonl(
      'm3-a6',
      { n: N },
      sent.map((s, i) => ({ scenario: 'm3-a6', index: i + 1, messageId: s.messageId, sent_ms: s.sentMs })),
    );
    const summaryPath = writeSummaryJson('m3-a6', summary);
    console.log(`M3 A6: ${N}/${N} exactly once, 0 lost, 0 duplicate → ${jsonlPath} / ${summaryPath}`);
  });

  it('A7: crash before ack → requeue after lease → re-delivered, exactly one effect', async () => {
    const { messageId } = await sendViaMcp(
      testApp,
      senderToken,
      390,
      'muse-peter',
      'M3 A7 probe (simulated).',
    );
    await hook.runOnce();
    const firstWake = hook.wakes().at(-1);
    expect(firstWake?.message_ids).toContain(messageId);
    // The worker is woken and then "crashes": no inbox read, no ack.
    const entryId = firstWake?.entry_ids[0];
    expect(entryId).toBeDefined();
    // No effect yet for this message (the A6 rows are for other messages).
    const ackRowsBefore = await testApp.seedDs.getRepository(ProcessedEvent).count({
      where: { messageId, handler: 'queue.ack' },
    });
    expect(ackRowsBefore).toBe(0);

    const leaseWaitedMs: number | string = A7_REAL_WAIT
      ? 'real 300 s lease (M3_A7_REAL_WAIT=1)'
      : 'fast-forwarded (leased_until backdated in DB)';
    let redeliveryHook = hook;
    if (A7_REAL_WAIT) {
      // Real lease: 300 s + margin, then requeue the expired lease.
      await sleep(305_000);
      const requeued = await testApp.http
        .post('/queue/requeue-expired')
        .set('Authorization', `Bearer ${recipientToken}`)
        .send({})
        .expect(200);
      expect(requeued.body.requeued).toBe(1);
      // Same hook dir: the seen.txt entry is 305 s old, past its
      // 240 s TTL, so the hook re-wakes the message.
    } else {
      // Fast-forward: expire the lease in the DB, requeue explicitly,
      // then clear the 10 s retry backoff the same way the M2 suite does.
      await testApp.seedDs
        .getRepository(QueueEntry)
        .update({ id: entryId }, { leasedUntil: new Date(Date.now() - 1000) });
      const requeued = await testApp.http
        .post('/queue/requeue-expired')
        .set('Authorization', `Bearer ${recipientToken}`)
        .send({})
        .expect(200);
      expect(requeued.body.requeued).toBe(1);
      await testApp.seedDs
        .getRepository(QueueEntry)
        .update({ id: entryId }, { nextRetryAt: new Date(Date.now() - 1000) });
      // Fresh hook dir (models a hook restart): the first hook's
      // seen.txt would suppress a re-wake within its 240 s TTL.
      redeliveryHook = new HookHarness({ relayUrl: testApp.relayUrl, token: recipientToken });
    }

    try {
      // Re-delivery: the same message, woken again, read and acked once.
      // 500 ms ticks: the requeue sets a 10 s retry backoff, so the
      // re-delivery claim only becomes eligible ~10 s after requeue.
      await redeliveryHook.pollUntilWake([messageId], { intervalMs: 500, timeoutMs: 60_000 });
      const redeliveryWake = [...redeliveryHook.wakes()]
        .reverse()
        .find((w) => w.message_ids.includes(messageId));
      expect(redeliveryWake?.message_ids).toContain(messageId);
      expect(redeliveryWake?.count).toBe(1);
      const inbox = await inboxViaMcp(testApp, recipientToken, 391, 50, 'claimed');
      expect(inbox.messages.map((m) => m.id)).toContain(messageId);
      const { acked, missing } = await ackBatch(
        testApp,
        recipientToken,
        redeliveryWake?.batch_id ?? '',
        redeliveryWake?.entry_ids ?? [],
      );
      expect(acked).toHaveLength(1);
      expect(missing).toHaveLength(0);

      // Exactly one effect for the re-delivered message.
      const rows = await testApp.seedDs.getRepository(ProcessedEvent).find({
        where: { messageId, handler: 'queue.ack' },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].eventId).toBe(`ack:${messageId}:${recipientId}`);

      const summary = {
        scenario: 'm3-a7',
        messageId,
        lease_expiry: leaseWaitedMs,
        requeued: 1,
        redelivered: 1,
        processed_ack_rows_for_message: rows.length,
        hook_polls: hook.polls + (redeliveryHook === hook ? 0 : redeliveryHook.polls),
        harness_http_requests: testApp.httpRequests(),
      };
      const summaryPath = writeSummaryJson('m3-a7', summary);
      console.log(`M3 A7: crash → requeue → re-delivered, 1 effect (lease: ${leaseWaitedMs}) → ${summaryPath}`);
    } finally {
      if (redeliveryHook !== hook) redeliveryHook.cleanup();
    }
  });
});
