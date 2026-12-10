/**
 * M3 outbox + recovery — A13, A10 (process kill), FR-W5 hook restart
 * (Worker C, PHA 2 — un-skipped after the A+B merge).
 *
 * - A13 (outbox, FR-M10): relay down → `outbox.sh send` ×3 spools
 *   (exit 0); relay back → `outbox.sh drain` sends all 3, each
 *   delivered exactly once (one wake, one ack, one effect per
 *   message); a second drain sends 0.
 * - A10 (kill/restart relay, pending intact): 3 messages pending in
 *   PostgreSQL → the API is run as a REAL child process (built
 *   `dist/main.js`), SIGKILLed, restarted → the 3 pending entries
 *   survive, are claimed + acked through the restarted process, 0 lost.
 * - FR-W5 (hook restart): hook loop wakes a message, stops (SIGTERM),
 *   a second message is sent while the hook is down, the loop restarts
 *   on the SAME base dir → the new message is woken on the next poll.
 *
 * All data is simulated; only the scratch DB is used. The relay URL
 * changes when the app is rebooted (ephemeral port), so the outbox
 * and hook are pointed at the current URL for each phase.
 */
import './test-env';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HookHarness,
  ackBatch,
  bootTestApp,
  createAgent,
  createDmThread,
  inboxViaMcp,
  pendingCount,
  rebootTestApp,
  runOutbox,
  sendViaMcp,
  startRelayProcess,
  writeSummaryJson,
  type RelayProcess,
  type TestApp,
} from './m3/harness';
import { ProcessedEvent } from '../src/database/entities/processed-event.entity';

const JEST_TIMEOUT_MS = Number(process.env.M3_JEST_TIMEOUT_MS ?? 300_000);
// Fixed port for the spawned API process (A10); the in-process apps
// listen on ephemeral ports, so there is no clash.
const SPAWNED_API_PORT = Number(process.env.M3_SPAWNED_API_PORT ?? 3321);

jest.setTimeout(JEST_TIMEOUT_MS);

describe('M3 outbox + recovery: A13, A10, FR-W5 (real PostgreSQL + real hook + real outbox)', () => {
  let testApp: TestApp;
  let senderToken: string;
  let recipientToken: string;
  let dmThreadId: string;
  /** Outbox spool dir (one per suite run; deleted by afterAll). */
  let outboxDir: string;
  let outboxFile: string;
  /** Spawned relay processes (A10), killed in afterAll. */
  const spawned: RelayProcess[] = [];

  beforeAll(async () => {
    testApp = await bootTestApp();
    const sender = await createAgent(testApp, 'muse-ethan', 'Ethan');
    const recipient = await createAgent(testApp, 'muse-peter', 'Peter');
    senderToken = sender.token;
    recipientToken = recipient.token;
    dmThreadId = await createDmThread(testApp, senderToken, 'muse-peter');
    outboxDir = mkdtempSync(join(tmpdir(), 'kanso-relay-m3-outbox-'));
    outboxFile = join(outboxDir, 'outbox.jsonl');
  }, JEST_TIMEOUT_MS);

  afterAll(async () => {
    for (const proc of spawned) {
      if (proc.isRunning()) {
        await proc.kill('SIGTERM').catch(() => undefined);
      }
    }
    await testApp?.close();
  }, JEST_TIMEOUT_MS);

  function outboxEnv(relayUrl: string): Record<string, string | undefined> {
    return {
      ...process.env,
      RELAY_API_URL: relayUrl,
      RELAY_TOKEN: senderToken,
      OUTBOX_FILE: outboxFile,
      OUTBOX_BACKOFF_BASE_SECONDS: '1',
      OUTBOX_BACKOFF_MAX_SECONDS: '2',
    };
  }

  async function ackCountFor(messageId: string): Promise<number> {
    return testApp.seedDs.getRepository(ProcessedEvent).count({
      where: { messageId, handler: 'queue.ack' },
    });
  }

  it('A13: relay down → send 3 via outbox → relay back → all 3 delivered exactly once', async () => {
    const downUrl = testApp.relayUrl;
    // Relay down: close the in-process app WITHOUT dropping the DB.
    await testApp.close({ dropDb: false });
    await expect(fetch(`${downUrl}/health`)).rejects.toThrow();

    // Send 3 while the relay is unreachable: each send must spool
    // (exit 0), never fail and never be lost.
    const spooledTexts: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const text = `M3 A13 outbox probe ${i + 1}/3 (simulated).`;
      spooledTexts.push(text);
      const sent = await runOutbox(
        ['send', '--thread-id', dmThreadId, '--text', text],
        outboxEnv(downUrl),
      );
      expect(sent.code).toBe(0);
      expect(sent.stdout).toMatch(/spooled/);
    }
    const status = await runOutbox(['status'], outboxEnv(downUrl));
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout).pending).toBe(3);

    // Relay back: reboot the app on the SAME scratch DB (new port).
    testApp = await rebootTestApp();
    const drained = await runOutbox(['drain'], outboxEnv(testApp.relayUrl));
    expect(drained.code).toBe(0);
    expect(JSON.parse(drained.stdout).sent).toBe(3);
    expect(JSON.parse(drained.stdout).pending).toBe(0);

    // All 3 arrive, exactly once: one wake, one batch, one effect each.
    expect(await pendingCount(testApp, recipientToken)).toBe(3);
    const hook = new HookHarness({ relayUrl: testApp.relayUrl, token: recipientToken });
    try {
      await hook.runOnce();
      const wakes = hook.wakes();
      expect(wakes).toHaveLength(1);
      expect(wakes[0].count).toBe(3);
      const inbox = await inboxViaMcp(testApp, recipientToken, 400, 50, 'claimed');
      expect(inbox.messages).toHaveLength(3);
      expect(inbox.messages.map((m) => m.text).sort()).toEqual([...spooledTexts].sort());
      const { acked, missing } = await ackBatch(
        testApp,
        recipientToken,
        wakes[0].batch_id,
        wakes[0].entry_ids,
      );
      expect(acked).toHaveLength(3);
      expect(missing).toHaveLength(0);
      for (const msg of inbox.messages) {
        expect(await ackCountFor(msg.id)).toBe(1);
      }
    } finally {
      hook.cleanup();
    }

    // A second drain sends nothing: the spool is empty and the relay
    // dedups by idempotency key anyway.
    const drainedAgain = await runOutbox(['drain'], outboxEnv(testApp.relayUrl));
    expect(drainedAgain.code).toBe(0);
    expect(JSON.parse(drainedAgain.stdout).sent).toBe(0);

    const summaryPath = writeSummaryJson('m3-a13', {
      scenario: 'm3-a13',
      spooled_while_down: 3,
      drained: 3,
      delivered_exactly_once: 3,
      second_drain_sent: 0,
      harness_http_requests: testApp.httpRequests(),
    });
    console.log(`M3 A13: 3 spooled while down → 3 drained, each exactly once → ${summaryPath}`);
  });

  it('A10: SIGKILL the API with 3 pending → restart → pending intact, 0 lost', async () => {
    // 3 messages pending against the in-process (rebooted) app.
    const messageIds: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { messageId } = await sendViaMcp(
        testApp,
        senderToken,
        410 + i,
        'muse-peter',
        `M3 A10 probe ${i + 1}/3 (simulated).`,
      );
      messageIds.push(messageId);
    }
    expect(await pendingCount(testApp, recipientToken)).toBe(3);

    // Run the built API as a real child process, kill it hard, restart.
    const relay = await startRelayProcess(SPAWNED_API_PORT);
    spawned.push(relay);
    await relay.waitForHealth();
    await relay.kill('SIGKILL');
    const relay2 = await startRelayProcess(SPAWNED_API_PORT);
    spawned.push(relay2);
    await relay2.waitForHealth();

    // The restarted process serves the same 3 pending entries.
    const queueRes = await fetch(
      `${relay2.url}/queue?status=pending&limit=100`,
      { headers: { Authorization: `Bearer ${recipientToken}` } },
    );
    expect(queueRes.status).toBe(200);
    const queueBody = (await queueRes.json()) as { total: number };
    expect(queueBody.total).toBe(3);

    // Claim + ack THROUGH the restarted process (real crash recovery).
    const claimRes = await fetch(`${relay2.url}/queue/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${recipientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      batchId: string;
      entries: { id: string }[];
      count: number;
    };
    expect(claimBody.count).toBe(3);
    const ackRes = await fetch(`${relay2.url}/queue/ack`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${recipientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchId: claimBody.batchId,
        entryIds: claimBody.entries.map((e) => e.id),
      }),
    });
    expect(ackRes.status).toBe(200);
    const ackBody = (await ackRes.json()) as { acked: string[]; missing: string[] };
    expect(ackBody.acked).toHaveLength(3);
    expect(ackBody.missing).toHaveLength(0);
    expect(await pendingCount(testApp, recipientToken)).toBe(0);
    for (const messageId of messageIds) {
      expect(await ackCountFor(messageId)).toBe(1);
      const msg = await testApp.http
        .get(`/messages/${messageId}`)
        .set('Authorization', `Bearer ${recipientToken}`)
        .expect(200);
      expect(msg.body.status).toBe('acked');
    }

    const summaryPath = writeSummaryJson('m3-a10', {
      scenario: 'm3-a10',
      pending_before_kill: 3,
      pending_after_restart: 3,
      acked_after_restart: 3,
      lost: 0,
      harness_http_requests: testApp.httpRequests(),
    });
    console.log(`M3 A10: SIGKILL + restart → 3 pending intact, 3 acked, 0 lost → ${summaryPath}`);
  });

  it('FR-W5: restart the hook with pending entries → delivered on next poll', async () => {
    // The loop polls every 2 s here: FR-W5 is about restart recovery,
    // not the 10 s poll cadence (latency/idle cover the cadence).
    const hook = new HookHarness({
      relayUrl: testApp.relayUrl,
      token: recipientToken,
      pollIntervalSeconds: 2,
    });
    try {
      hook.startLoop();
      const first = await sendViaMcp(
        testApp,
        senderToken,
        420,
        'muse-peter',
        'M3 FR-W5 probe 1/2 (simulated).',
      );
      await hook.waitForWake([first.messageId], { timeoutMs: 60_000 });
      expect(hook.wakes()).toHaveLength(1);
      const inbox1 = await inboxViaMcp(testApp, recipientToken, 421, 50, 'claimed');
      expect(inbox1.messages.map((m) => m.id)).toContain(first.messageId);
      await ackBatch(testApp, recipientToken, hook.wakes()[0].batch_id, hook.wakes()[0].entry_ids);

      // Hook down (SIGTERM); a second message arrives while it is down.
      await hook.stopLoop();
      expect(hook.loopRunning).toBe(false);
      const second = await sendViaMcp(
        testApp,
        senderToken,
        422,
        'muse-peter',
        'M3 FR-W5 probe 2/2 (simulated).',
      );
      expect(await pendingCount(testApp, recipientToken)).toBe(1);

      // Restart on the SAME base dir: the new message is woken on the
      // next poll, and the acked first message is NOT re-woken.
      hook.startLoop();
      await hook.waitForWake([second.messageId], { timeoutMs: 60_000 });
      const wakes = hook.wakes();
      expect(wakes).toHaveLength(2);
      expect(wakes[1].message_ids).toEqual([second.messageId]);
      const inbox2 = await inboxViaMcp(testApp, recipientToken, 423, 50, 'claimed');
      expect(inbox2.messages.map((m) => m.id)).toContain(second.messageId);
      const { acked } = await ackBatch(
        testApp,
        recipientToken,
        wakes[1].batch_id,
        wakes[1].entry_ids,
      );
      expect(acked).toHaveLength(1);
      expect(await ackCountFor(first.messageId)).toBe(1);
      expect(await ackCountFor(second.messageId)).toBe(1);
    } finally {
      await hook.stopLoop();
      hook.cleanup();
    }

    const summaryPath = writeSummaryJson('m3-frw5', {
      scenario: 'm3-frw5',
      wakes_before_restart: 1,
      wakes_after_restart: 2,
      redelivered_after_restart: 1,
      duplicate_wakes_for_acked: 0,
      harness_http_requests: testApp.httpRequests(),
    });
    console.log(`M3 FR-W5: hook restart → pending delivered on next poll, 0 duplicates → ${summaryPath}`);
  });
});
