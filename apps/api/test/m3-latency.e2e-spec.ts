/**
 * M3 latency harness — send → hook wake → inbox → ack (Worker C, PHA 2).
 *
 * The REAL relay-polling hook (`apps/hook/hook.sh`, Worker A) is used:
 * it polls the recipient's queue over REST, claims the batch and wakes
 * once. The simulated worker then reads the content via MCP `inbox`
 * (`status: 'claimed'`) and acks over REST with the wake payload's
 * `batch_id` + `entry_ids`. Every leg is recorded in epoch ms; median
 * and p95 are computed from the JSONL (`m3-latency.jsonl`).
 *
 * MODES:
 * - Fast (default): the hook runs `--once` right after each send.
 *   Fast-mode numbers are MECHANISM checks only (wake happens, legs
 *   are ordered, latencies are sane); they are NOT evidence for NFR-1.
 * - Real (`M3_REAL_MODE=1`, via `scripts/measure-latency.sh`):
 *   the hook runs `--loop` on its own 10 s cadence while sends arrive
 *   at arbitrary times — the true production model — and the NFR-1
 *   thresholds are asserted (median send → wake ≤ 30 s, p95 ≤ 60 s).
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
  sendViaMcp,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
  type WakeRecord,
} from './m3/harness';

const N = Number(process.env.M3_LATENCY_N ?? 3);
const REAL_MODE = process.env.M3_REAL_MODE === '1';
const JEST_TIMEOUT_MS = Number(process.env.M3_JEST_TIMEOUT_MS ?? 300_000);

jest.setTimeout(JEST_TIMEOUT_MS);

describe('M3 latency: send → wake → inbox → ack (real PostgreSQL + real relay hook)', () => {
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

  it(`measures ${N} single messages end-to-end (real mode: ${REAL_MODE})`, async () => {
    const samples: Record<string, unknown>[] = [];
    let mcpId = 100;

    for (let i = 0; i < N; i += 1) {
      const { messageId, sentMs } = await sendViaMcp(
        testApp,
        senderToken,
        mcpId,
        'muse-peter',
        `M3 latency probe ${i + 1}/${N} (simulated).`,
      );
      mcpId += 1;

      let wake: WakeRecord | undefined;
      let waitedMs: number;
      if (REAL_MODE) {
        // The loop polls on its own 10 s cadence; the wake arrives on
        // the next tick after the send (uniformly 0–10 s).
        ({ waitedMs } = await hook.waitForWake([messageId], { timeoutMs: 60_000 }));
        wake = hook.wakes().find((w) => w.message_ids.includes(messageId));
      } else {
        ({ waitedMs } = await hook.pollUntilWake([messageId], {
          intervalMs: 0,
          timeoutMs: 60_000,
        }));
        wake = hook.wakes().find((w) => w.message_ids.includes(messageId));
      }
      expect(wake).toBeDefined();
      expect(wake?.count).toBe(1);
      const wakeMs = wake?.detected_at_epoch_ms ?? -1;
      expect(wakeMs).toBeGreaterThanOrEqual(sentMs);

      // The worker reads the claimed message via MCP inbox, then acks.
      const inboxMs = nowMs();
      const inbox = await inboxViaMcp(testApp, recipientToken, mcpId, 50, 'claimed');
      mcpId += 1;
      expect(inbox.messages.map((m) => m.id)).toContain(messageId);
      expect(inbox.messages.find((m) => m.id === messageId)?.text).toBe(
        `M3 latency probe ${i + 1}/${N} (simulated).`,
      );

      const claimMs = nowMs();
      const { acked, missing } = await ackBatch(
        testApp,
        recipientToken,
        wake?.batch_id ?? '',
        wake?.entry_ids ?? [],
      );
      const ackMs = nowMs();
      expect(acked).toHaveLength(1);
      expect(missing).toHaveLength(0);

      samples.push({
        scenario: 'm3-latency',
        index: i + 1,
        messageId,
        sent_ms: sentMs,
        hook_detected_ms: wakeMs,
        wake_ms: wakeMs,
        inbox_ms: inboxMs,
        claim_ms: claimMs,
        ack_ms: ackMs,
        poll_waited_ms: waitedMs,
        send_to_wake_ms: wakeMs - sentMs,
        send_to_claim_ms: claimMs - sentMs,
        send_to_ack_ms: ackMs - sentMs,
        wake_to_ack_ms: ackMs - wakeMs,
        real_mode: REAL_MODE,
      });
    }

    const sendToWake = samples.map((s) => s.send_to_wake_ms as number);
    const med = median(sendToWake);
    const p95 = percentile(sendToWake, 95);
    const summary = {
      scenario: 'm3-latency',
      n: N,
      hook_mode: REAL_MODE ? 'loop-10s' : 'once',
      real_mode: REAL_MODE,
      hook_polls: hook.polls,
      loop_empty_polls: REAL_MODE ? hook.loopEmptyPolls() : 0,
      harness_http_requests: testApp.httpRequests(),
      send_to_wake_ms: { median: med, p95, min: Math.min(...sendToWake), max: Math.max(...sendToWake) },
      send_to_ack_ms: {
        median: median(samples.map((s) => s.send_to_ack_ms as number)),
        p95: percentile(samples.map((s) => s.send_to_ack_ms as number), 95),
      },
      // Token cost is not measurable (runtime reports no per-run
      // tokens); see scripts/measure-quota.sh.
      token_measurement: 'not measurable (runtime reports no per-run tokens)',
    };
    const jsonlPath = writeJsonl('m3-latency', { real_mode: REAL_MODE, n: N }, samples);
    const summaryPath = writeSummaryJson('m3-latency', summary);
    console.log(`M3 latency: ${N} samples, median send→wake ${med} ms, p95 ${p95} ms → ${jsonlPath} / ${summaryPath}`);

    if (REAL_MODE) {
      // NFR-1 (specification §5): median ≤ 30 s, p95 ≤ 60 s.
      expect(med).toBeLessThanOrEqual(30_000);
      expect(p95).toBeLessThanOrEqual(60_000);
    } else {
      // Fast mode asserts the mechanism only — never the thresholds.
      expect(med).toBeGreaterThanOrEqual(0);
      expect(p95).toBeGreaterThanOrEqual(med);
    }
  });
});
