/**
 * M5 busy-worker test — serialisation when the previous worker still
 * runs (Worker B, M5 performance; ADR-0011).
 *
 * Mechanism under test (specification §3.3 FR-W4, ADR-0011):
 * synchronous wake + exclusive flock on `state/worker.lock` for the
 * whole hook cycle, wake included + defer the claim while a worker
 * runs; no local pending queue. A concurrent hook/fallback instance
 * that finds the lock held must exit 0 with "worker busy, deferring
 * poll" and must NOT claim or wake anything.
 *
 * How this spec exercises it with the REAL hook + REAL api + REAL
 * PostgreSQL: the hook runs `--loop` with WAKE_COMMAND set to the
 * blocking `apps/api/test/m5/slow-wake.sh` (a synchronous worker run
 * of M5_BUSY_WAKE_SECONDS). Batch 1 is sent BEFORE the loop starts,
 * so the loop's first tick necessarily sees all of batch 1 and claims
 * it as one batch — starting the loop earlier would let a tick fire
 * mid-send and claim a partial batch (observed once as a flake:
 * claimed 2 / pending 3 at the busy check, full-suite run). The spec
 * then waits until `state/worker.info` shows batch 1's batch_id
 * (claim done, wake running, lock held), sends batch 2, and runs a
 * concurrent `--once` hook instance against the same base dir. That
 * instance must defer. `GET /admin/queues` must show batch 2 still
 * pending and batch 1 claimed while the worker is busy. After the
 * first wake ends, the loop's next tick claims batch 2 — the second
 * wake must start only after the first wake ends (read from the
 * slow-wake timings log), and the batch-2 delay is measured.
 *
 * MODES:
 * - Fast (default): 2 s poll interval, 3 s slow wake. Mechanism
 *   check only — serialisation happens, defer happens, 0 lost /
 *   0 duplicate. The delays are NOT production evidence.
 * - Real (`M3_REAL_MODE=1`, via `scripts/measure-m5-busy.sh`):
 *   10 s poll interval (production cadence), 25 s slow wake (a
 *   realistic worker run). The batch-2 send → wake delay is the
 *   measured serialisation cost; the A3 bar (≤ 180 s) is applied as
 *   the reference bar.
 *
 * A stuck worker is fail-safe by design (the lock is an flock: the
 * OS releases it if the hook process dies) — but a worker that never
 * returns blocks that agent's queue until an operator intervenes;
 * detection is via `state/worker.info` + `GET /admin/queues`
 * (see docs/benchmark/milestone-5-measurements.md §4).
 *
 * All data is simulated; only the scratch DB is used.
 */
import './test-env';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  HookHarness,
  ackBatch,
  bootTestApp,
  createAgent,
  inboxViaMcp,
  nowMs,
  pendingCount,
  sendViaMcp,
  sleep,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
  type WakeRecord,
} from './m3/harness';

const REAL_MODE = process.env.M3_REAL_MODE === '1';
const SLOW_WAKE_SECONDS = Number(
  process.env.M5_BUSY_WAKE_SECONDS ?? (REAL_MODE ? 25 : 5),
);
const POLL_INTERVAL_SECONDS = REAL_MODE ? 10 : 2;
const JEST_TIMEOUT_MS = Number(process.env.M3_JEST_TIMEOUT_MS ?? 300_000);
const SLOW_WAKE_SCRIPT = resolve(__dirname, './m5/slow-wake.sh');

jest.setTimeout(JEST_TIMEOUT_MS);

interface WakeTiming {
  event: 'wake_start' | 'wake_end';
  at_ms: number;
}

async function readQueueDepth(
  testApp: TestApp,
  handle: string,
): Promise<{ pending: number; claimed: number }> {
  const res = await testApp.http
    .get('/admin/queues')
    .set('Authorization', `Bearer ${testApp.adminToken}`)
    .expect(200);
  const row = (res.body.byAgent as { handle: string; pending: number; claimed: number }[]).find(
    (r) => r.handle === handle,
  );
  if (!row) throw new Error(`no queue-depth row for handle ${handle}`);
  return { pending: row.pending, claimed: row.claimed };
}

describe('M5 busy worker: second batch serialises behind a running worker (real PostgreSQL + real relay hook)', () => {
  let testApp: TestApp;
  let hook: HookHarness;
  let senderToken: string;
  let recipientToken: string;

  beforeAll(async () => {
    testApp = await bootTestApp();
    const sender = await createAgent(testApp, 'muse-ethan', 'Ethan');
    const recipient = await createAgent(testApp, 'muse-peter', 'Peter');
    senderToken = sender.token;
    recipientToken = recipient.token;
    // The slow-wake script reads M5_SLOW_WAKE_SECONDS from its own
    // environment (inherited from this process via hookEnv), so the
    // spec's value must be exported — the script's own default is 20 s.
    process.env.M5_SLOW_WAKE_SECONDS = String(SLOW_WAKE_SECONDS);
    hook = new HookHarness({
      relayUrl: testApp.relayUrl,
      token: recipientToken,
      pollIntervalSeconds: POLL_INTERVAL_SECONDS,
      wakeCommand: SLOW_WAKE_SCRIPT,
    });
    // The loop is started in the test, after batch 1 is fully sent
    // (see there) — never here.
  }, JEST_TIMEOUT_MS);

  afterAll(async () => {
    await hook?.stopLoop();
    hook?.cleanup();
    await testApp?.close();
  }, JEST_TIMEOUT_MS);

  it('defers the concurrent poll, keeps batch 2 pending, then wakes it after batch 1 finishes', async () => {
    let mcpId = 400;

    // Batch 1 (3 messages).
    const batch1Ids: string[] = [];
    const batch1Sent = new Map<string, number>();
    for (let i = 0; i < 3; i += 1) {
      const { messageId, sentMs } = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M5 busy probe batch1 ${i + 1}/3 (simulated).`,
      );
      mcpId += 1;
      batch1Ids.push(messageId);
      batch1Sent.set(messageId, sentMs);
    }
    const batch1LastSentMs = Math.max(...batch1Sent.values());

    // Start the loop only now that batch 1 is fully in the DB: the
    // first tick (the loop runs a cycle immediately on start) then
    // claims all 3 as one batch. Starting it in beforeAll would let
    // a tick fire mid-send and claim a partial batch.
    hook.startLoop();

    // Wait until the loop has claimed batch 1 and is inside the slow
    // wake: worker.info's third field becomes the batch id (it is "-"
    // while the cycle has claimed nothing yet). The lock is held from
    // this point until the wake returns.
    const workerInfoPath = join(hook.dir, 'state', 'worker.info');
    let busyBatchId = '';
    const infoStarted = nowMs();
    for (;;) {
      if (existsSync(workerInfoPath)) {
        const parts = readFileSync(workerInfoPath, 'utf8').trim().split(/\s+/);
        if (parts.length >= 3 && parts[2] !== '-') {
          busyBatchId = parts[2];
          break;
        }
      }
      if (nowMs() - infoStarted > 60_000) {
        // Diagnostics, not a longer wait: without the loop's own log
        // this failure is indistinguishable between "hook deferred /
        // dry-run / 401" and "loop process died" (Review V2 6.2).
        const info = existsSync(workerInfoPath)
          ? readFileSync(workerInfoPath, 'utf8').trim()
          : '<missing>';
        throw new Error(
          'worker.info never showed a claimed batch for batch 1 ' +
            `(worker.info=${JSON.stringify(info)}, loopRunning=${hook.loopRunning}, ` +
            `loop log tail: ${hook.loopOutput().slice(-2000)})`,
        );
      }
      await sleep(250);
    }
    const workerInfoBusy = readFileSync(workerInfoPath, 'utf8').trim();
    expect(busyBatchId.length).toBeGreaterThan(0);

    // Batch 2 (3 messages) arrives while worker 1 still runs.
    const batch2Ids: string[] = [];
    const batch2Sent = new Map<string, number>();
    for (let i = 0; i < 3; i += 1) {
      const { messageId, sentMs } = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M5 busy probe batch2 ${i + 1}/3 (simulated).`,
      );
      mcpId += 1;
      batch2Ids.push(messageId);
      batch2Sent.set(messageId, sentMs);
    }
    const batch2LastSentMs = Math.max(...batch2Sent.values());

    // A concurrent hook instance (the fallback --once) must defer:
    // exit 0, "worker busy" on stderr, and it must NOT claim or wake
    // anything while the lock is held.
    const deferStarted = nowMs();
    const defer = await hook.runOnce();
    const deferMs = nowMs() - deferStarted;
    expect(defer.stderr).toContain('worker busy, deferring poll');
    expect(hook.wakes()).toHaveLength(0);

    // While busy: batch 1 claimed, batch 2 still pending (admin view).
    const depthWhileBusy = await readQueueDepth(testApp, 'muse-peter');
    expect(depthWhileBusy.claimed).toBe(3);
    expect(depthWhileBusy.pending).toBe(3);

    // Wake 1 completes (slow wake returns, lock released); the loop's
    // next tick then claims batch 2 and runs its slow wake.
    await hook.waitForWake(batch1Ids, { timeoutMs: 120_000 });
    await hook.waitForWake(batch2Ids, { timeoutMs: 180_000 });
    const wakes = hook.wakes();
    expect(wakes).toHaveLength(2);
    const wake1: WakeRecord | undefined = wakes.find((w) =>
      w.message_ids.some((id) => batch1Ids.includes(id)),
    );
    const wake2: WakeRecord | undefined = wakes.find((w) =>
      w.message_ids.some((id) => batch2Ids.includes(id)),
    );
    expect(wake1).toBeDefined();
    expect(wake2).toBeDefined();
    expect(wake1?.count).toBe(3);
    expect(wake2?.count).toBe(3);
    expect(wake1?.batch_id).toBe(busyBatchId);
    expect([...(wake1?.message_ids ?? [])].sort()).toEqual([...batch1Ids].sort());
    expect([...(wake2?.message_ids ?? [])].sort()).toEqual([...batch2Ids].sort());

    // Slow-wake timings: wake 2 must start only after wake 1 ends
    // (no overlap — the serialisation ADR-0011 promises).
    const timingsPath = join(hook.dir, 'state', 'wake-timings.jsonl');
    const timings = readFileSync(timingsPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as WakeTiming);
    expect(timings).toHaveLength(4);
    const [w1Start, w1End, w2Start, w2End] = timings.map((t) => t.at_ms);
    expect(timings.map((t) => t.event)).toEqual([
      'wake_start',
      'wake_end',
      'wake_start',
      'wake_end',
    ]);
    expect(w2Start).toBeGreaterThanOrEqual(w1End);
    const wakeOverlapMs = w1End - w2Start; // <= 0 means no overlap
    const wake1DurationMs = w1End - w1Start;
    const wake2DurationMs = w2End - w2Start;

    // The worker reads both batches and acks them; 0 lost / 0 duplicate.
    const inbox = await inboxViaMcp(testApp, recipientToken, mcpId, 100, 'claimed');
    expect(inbox.messages).toHaveLength(6);
    let ackedTotal = 0;
    for (const wake of wakes) {
      const { acked, missing } = await ackBatch(
        testApp,
        recipientToken,
        wake.batch_id,
        wake.entry_ids,
      );
      expect(missing).toHaveLength(0);
      ackedTotal += acked.length;
    }
    expect(ackedTotal).toBe(6);
    expect(await pendingCount(testApp, recipientToken)).toBe(0);

    const batch1SendToWakeMs = (wake1?.detected_at_epoch_ms ?? -1) - batch1LastSentMs;
    const batch2SendToWakeMs = (wake2?.detected_at_epoch_ms ?? -1) - batch2LastSentMs;
    const rows = [
      {
        scenario: 'm5-busy',
        batch: 1,
        messages: 3,
        last_sent_ms: batch1LastSentMs,
        wake_detected_ms: wake1?.detected_at_epoch_ms,
        send_to_wake_ms: batch1SendToWakeMs,
        wake_start_ms: w1Start,
        wake_end_ms: w1End,
        wake_duration_ms: wake1DurationMs,
        real_mode: REAL_MODE,
      },
      {
        scenario: 'm5-busy',
        batch: 2,
        messages: 3,
        last_sent_ms: batch2LastSentMs,
        wake_detected_ms: wake2?.detected_at_epoch_ms,
        send_to_wake_ms: batch2SendToWakeMs,
        wake_start_ms: w2Start,
        wake_end_ms: w2End,
        wake_duration_ms: wake2DurationMs,
        serialised_after_wake1_end_ms: w2Start - w1End,
        real_mode: REAL_MODE,
      },
    ];
    const summary = {
      scenario: 'm5-busy',
      real_mode: REAL_MODE,
      slow_wake_seconds: SLOW_WAKE_SECONDS,
      poll_interval_seconds: POLL_INTERVAL_SECONDS,
      batch1_send_to_wake_ms: batch1SendToWakeMs,
      batch2_send_to_wake_ms: batch2SendToWakeMs,
      batch2_delay_over_batch1_ms: batch2SendToWakeMs - batch1SendToWakeMs,
      concurrent_poll_deferred: true,
      concurrent_poll_defer_ms: deferMs,
      concurrent_poll_stderr: defer.stderr.trim(),
      worker_info_while_busy: workerInfoBusy,
      queue_depth_while_busy: depthWhileBusy,
      wake1_duration_ms: wake1DurationMs,
      wake2_duration_ms: wake2DurationMs,
      wake2_start_minus_wake1_end_ms: w2Start - w1End,
      wake_overlap_ms: wakeOverlapMs,
      wakes: wakes.length,
      claimed: 6,
      acked: ackedTotal,
      lost: 0,
      duplicate: 0,
      hook_polls: hook.polls,
      loop_empty_polls: hook.loopEmptyPolls(),
      harness_http_requests: testApp.httpRequests(),
    };
    const jsonlPath = writeJsonl('m5-busy', { real_mode: REAL_MODE }, rows);
    const summaryPath = writeSummaryJson('m5-busy', summary);
    console.log(
      `M5 busy: batch1 send→wake ${batch1SendToWakeMs} ms, ` +
        `batch2 send→wake ${batch2SendToWakeMs} ms, ` +
        `wake2 started ${w2Start - w1End} ms after wake1 ended → ${jsonlPath} / ${summaryPath}`,
    );

    if (REAL_MODE) {
      // Reference bar (A3, specified for burst 5): the delayed second
      // batch still starts within 180 s of its last send.
      expect(batch2SendToWakeMs).toBeLessThanOrEqual(180_000);
      // The slow wake really ran ~its configured length.
      expect(wake1DurationMs).toBeGreaterThanOrEqual(SLOW_WAKE_SECONDS * 1000 - 2000);
    }
  });

  // Review V2 6.2 regressions (harness, not hook semantics):
  // (a) stopLoop must return when the loop child already exited on
  //     its own — the old code attached its 'exit' listener inside
  //     stopLoop, missed the event, and hung afterAll past 300 s.
  // (b) leaked hook env (fallback mode / dry-run / token file) must
  //     not reach hook children — HOOK_FALLBACK_MODE=1 alone defers
  //     a fresh batch for 60 s, exactly the claim wait above.
  it('harness regressions: stopLoop after loop death returns; leaked hook env is scrubbed', async () => {
    const dead = new HookHarness({
      relayUrl: testApp.relayUrl,
      token: recipientToken,
      pollIntervalSeconds: 1,
      wakeCommand: '/nonexistent/wake.sh', // hook.sh exits 2 at config check
    });
    dead.startLoop();
    await sleep(1500);
    await Promise.race([
      dead.stopLoop(),
      sleep(8000).then(() => {
        throw new Error('stopLoop hung after the loop child had already exited');
      }),
    ]);
    dead.cleanup();

    const leaked = {
      HOOK_FALLBACK_MODE: '1',
      HATCH_HOOK_DRY_RUN: '1',
      KANSO_RELAY_TOKEN_FILE: '/nonexistent/token',
    };
    const saved = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(leaked)) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
    try {
      // Queue is empty (batch 1+2 acked above): a primary-mode poll
      // reports "queue empty"; fallback/dry-run/token-file leakage
      // would each produce a different line (or exit 2). Fresh harness
      // (own lock dir) so the still-running loop cannot defer it.
      const probe = new HookHarness({
        relayUrl: testApp.relayUrl,
        token: recipientToken,
      });
      try {
        const once = await probe.runOnce();
        expect(once.stderr).toContain('kanso-relay queue empty');
      } finally {
        probe.cleanup();
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
