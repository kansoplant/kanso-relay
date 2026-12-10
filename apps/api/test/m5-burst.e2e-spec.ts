/**
 * M5 burst test — N messages in ~1-2 s (Worker B, M5 performance).
 *
 * Extends the M3 burst (A3/A4, N=5) to N=20 and N=50 via M5_BURST_N.
 * The REAL relay-polling hook (`apps/hook/hook.sh`) claims all pending
 * entries as batches; the simulated worker reads each batch via MCP
 * `inbox` (`status: 'claimed'`) and acks it over REST. Every leg is
 * recorded in epoch ms; per-message send → wake distribution and the
 * wake count are computed from the JSONL (`m5-burst-<N>.jsonl`), never
 * estimated.
 *
 * MODES:
 * - Fast (default): the hook runs `--once` right after the burst.
 *   Fast-mode numbers are MECHANISM checks only (wakes happen, every
 *   message is claimed exactly once, 0 lost / 0 duplicate); they are
 *   NOT evidence for the latency thresholds.
 * - Real (`M3_REAL_MODE=1`, via `scripts/measure-m5-burst.sh`):
 *   the hook runs `--loop` on its own 10 s cadence while the burst
 *   arrives — the true production model. The A3 bar (last worker
 *   start ≤ 180 s, specified for a burst of 5) is applied here as the
 *   reference bar for the larger bursts and the actual wake count is
 *   recorded (A4's "exactly 1 wake" is specified for N=5 only; for
 *   N=20/50 this spec records the count instead of asserting 1).
 *
 * Rate-limit note: the sender issues N MCP sends against a 60 req/min
 * token bucket (FR-A6); N=50 stays under the 60-token capacity, so no
 * 429 is expected. A 429 here would be a finding, not a test bug.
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
  median,
  nowMs,
  percentile,
  pendingCount,
  sendViaMcp,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
} from './m3/harness';

const N = Number(process.env.M5_BURST_N ?? 20);
const REAL_MODE = process.env.M3_REAL_MODE === '1';
const JEST_TIMEOUT_MS = Number(process.env.M3_JEST_TIMEOUT_MS ?? 300_000);

jest.setTimeout(JEST_TIMEOUT_MS);

describe(`M5 burst: ${N} messages in ~1-2 s (real PostgreSQL + real relay hook)`, () => {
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
    hook = new HookHarness({ relayUrl: testApp.relayUrl, token: recipientToken });
    if (REAL_MODE) hook.startLoop();
  }, JEST_TIMEOUT_MS);

  afterAll(async () => {
    await hook?.stopLoop();
    hook?.cleanup();
    await testApp?.close();
  }, JEST_TIMEOUT_MS);

  it(`bursts ${N} messages, claims each exactly once, loses none (A3/A4 extended)`, async () => {
    const burstStart = nowMs();
    const messageIds: string[] = [];
    const sendTimes = new Map<string, number>();
    let mcpId = 300;
    for (let i = 0; i < N; i += 1) {
      const { messageId, sentMs } = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M5 burst probe ${i + 1}/${N} (simulated).`,
      );
      mcpId += 1;
      messageIds.push(messageId);
      sendTimes.set(messageId, sentMs);
    }
    const lastSentMs = Math.max(...sendTimes.values());
    const burstSpanMs = lastSentMs - burstStart;
    expect(burstSpanMs).toBeLessThanOrEqual(30_000);

    if (REAL_MODE) {
      await hook.waitForWake(messageIds, { timeoutMs: 120_000 });
    } else {
      await hook.pollUntilWake(messageIds, { intervalMs: 0, timeoutMs: 120_000 });
    }
    const wakes = hook.wakes();
    expect(wakes.length).toBeGreaterThanOrEqual(1);

    // 0 lost / 0 duplicate: the union of woken message ids is exactly
    // the sent set, with no id in two wakes.
    const wokenIds = wakes.flatMap((w) => w.message_ids);
    expect(wokenIds).toHaveLength(N);
    expect(new Set(wokenIds).size).toBe(N);
    expect([...wokenIds].sort()).toEqual([...messageIds].sort());
    const lastWake = wakes[wakes.length - 1];
    expect(lastWake.detected_at_epoch_ms).toBeGreaterThanOrEqual(lastSentMs);

    // The worker reads the claimed batch(es) and acks them all.
    const inbox = await inboxViaMcp(testApp, recipientToken, mcpId, 100, 'claimed');
    mcpId += 1;
    expect(inbox.messages).toHaveLength(N);
    expect([...inbox.messages.map((m) => m.id)].sort()).toEqual([...messageIds].sort());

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
    expect(ackedTotal).toBe(N);

    // Idempotent ack: re-acking the first batch must return all its
    // entries as missing (no duplicate effect).
    const reAck = await ackBatch(
      testApp,
      recipientToken,
      wakes[0].batch_id,
      wakes[0].entry_ids,
    );
    expect(reAck.acked).toHaveLength(0);
    expect(reAck.missing).toHaveLength(wakes[0].entry_ids.length);

    expect(await pendingCount(testApp, recipientToken)).toBe(0);

    // Per-message send → wake distribution (worker-start per message).
    const rows = messageIds.map((id) => {
      const wake = wakes.find((w) => w.message_ids.includes(id));
      const sendToWakeMs = (wake?.detected_at_epoch_ms ?? -1) - (sendTimes.get(id) ?? -1);
      return {
        scenario: `m5-burst-${N}`,
        messageId: id,
        sent_ms: sendTimes.get(id),
        wake_ms: wake?.detected_at_epoch_ms,
        send_to_wake_ms: sendToWakeMs,
        wake_batch_id: wake?.batch_id,
        real_mode: REAL_MODE,
      };
    });
    const sendToWake = rows.map((r) => r.send_to_wake_ms);
    const lastSendToWakeMs = lastWake.detected_at_epoch_ms - lastSentMs;
    const summary = {
      scenario: `m5-burst-${N}`,
      messages: N,
      burst_span_ms: burstSpanMs,
      wakes: wakes.length,
      wake_counts: wakes.map((w) => w.count),
      send_to_wake_ms: {
        median: median(sendToWake),
        p95: percentile(sendToWake, 95),
        min: Math.min(...sendToWake),
        max: Math.max(...sendToWake),
      },
      last_send_to_wake_ms: lastSendToWakeMs,
      claimed: N,
      acked: ackedTotal,
      re_ack_missing: reAck.missing.length,
      lost: 0,
      duplicate: 0,
      hook_polls: hook.polls,
      loop_empty_polls: REAL_MODE ? hook.loopEmptyPolls() : 0,
      harness_http_requests: testApp.httpRequests(),
      real_mode: REAL_MODE,
    };
    const jsonlPath = writeJsonl(`m5-burst-${N}`, { real_mode: REAL_MODE, messages: N }, rows);
    const summaryPath = writeSummaryJson(`m5-burst-${N}`, summary);
    console.log(
      `M5 burst: ${N} in ${burstSpanMs} ms → ${wakes.length} wake(s), ` +
        `last send→wake ${lastSendToWakeMs} ms → ${jsonlPath} / ${summaryPath}`,
    );

    if (REAL_MODE) {
      // A3 bar (specified for burst 5) applied as the reference bar
      // for the larger bursts: last worker start ≤ 180 s.
      expect(lastSendToWakeMs).toBeLessThanOrEqual(180_000);
    }
  });
});
