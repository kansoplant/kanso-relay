/**
 * M3 burst test — 5 messages in ~1 s → exactly 1 wake (Worker C, PHA 2).
 *
 * The REAL relay-polling hook (`apps/hook/hook.sh`, Worker A) claims
 * all pending entries as ONE batch, so a burst of 5 sends lands in a
 * single wake with count 5. The simulated worker then reads the batch
 * via MCP `inbox` (`status: 'claimed'`) and acks it over REST.
 *
 * Acceptance (specification §8):
 * - A4: exactly 1 wake for the 5 messages.
 * - A3 (real mode only): the last worker start is ≤ 180 s after the
 *   last send. In fast mode the hook runs `--once` immediately, so
 *   only the mechanism (1 wake, count 5, all acked) is asserted.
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
  nowMs,
  sendViaMcp,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
} from './m3/harness';

const REAL_MODE = process.env.M3_REAL_MODE === '1';
const JEST_TIMEOUT_MS = Number(process.env.M3_JEST_TIMEOUT_MS ?? 300_000);

jest.setTimeout(JEST_TIMEOUT_MS);

describe('M3 burst: 5 messages in ~1 s → exactly 1 wake (real PostgreSQL + real relay hook)', () => {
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

  it('bursts 5 messages and wakes exactly once (A3/A4)', async () => {
    const burstStart = nowMs();
    const messageIds: string[] = [];
    const sendTimes: number[] = [];
    let mcpId = 200;
    for (let i = 0; i < 5; i += 1) {
      const { messageId, sentMs } = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M3 burst probe ${i + 1}/5 (simulated).`,
      );
      mcpId += 1;
      messageIds.push(messageId);
      sendTimes.push(sentMs);
    }
    const lastSentMs = Math.max(...sendTimes);
    const burstSpanMs = lastSentMs - burstStart;
    expect(burstSpanMs).toBeLessThanOrEqual(30_000);

    let waitedMs: number;
    if (REAL_MODE) {
      ({ waitedMs } = await hook.waitForWake(messageIds, { timeoutMs: 60_000 }));
    } else {
      ({ waitedMs } = await hook.pollUntilWake(messageIds, { intervalMs: 0, timeoutMs: 60_000 }));
    }
    const wakes = hook.wakes();
    const lastWake = wakes[wakes.length - 1];

    // A4: exactly one wake for the whole burst.
    expect(wakes).toHaveLength(1);
    expect(lastWake.count).toBe(5);
    expect([...lastWake.message_ids].sort()).toEqual([...messageIds].sort());
    expect(lastWake.detected_at_epoch_ms).toBeGreaterThanOrEqual(lastSentMs);

    // The worker reads the batch and acks it in one batch.
    const inbox = await inboxViaMcp(testApp, recipientToken, mcpId, 50, 'claimed');
    expect(inbox.messages).toHaveLength(5);
    const { acked, missing } = await ackBatch(
      testApp,
      recipientToken,
      lastWake.batch_id,
      lastWake.entry_ids,
    );
    expect(acked).toHaveLength(5);
    expect(missing).toHaveLength(0);

    const lastWakeMs = lastWake.detected_at_epoch_ms - lastSentMs;
    const summary = {
      scenario: 'm3-burst',
      messages: 5,
      burst_span_ms: burstSpanMs,
      wakes: wakes.length,
      wake_count: lastWake.count,
      last_send_to_wake_ms: lastWakeMs,
      poll_waited_ms: waitedMs,
      hook_polls: hook.polls,
      loop_empty_polls: REAL_MODE ? hook.loopEmptyPolls() : 0,
      harness_http_requests: testApp.httpRequests(),
      real_mode: REAL_MODE,
    };
    writeJsonl('m3-burst', { real_mode: REAL_MODE, messages: 5 }, [
      { ...summary, scenario: 'm3-burst' },
    ]);
    const summaryPath = writeSummaryJson('m3-burst', summary);
    console.log(`M3 burst: 5 in ${burstSpanMs} ms → ${wakes.length} wake(s), last send→wake ${lastWakeMs} ms → ${summaryPath}`);

    if (REAL_MODE) {
      // A3: the last worker start is ≤ 180 s after the last send.
      expect(lastWakeMs).toBeLessThanOrEqual(180_000);
    }
  });
});
