/**
 * M3 idle test — empty inbox → 0 wakes (Worker C, PHA 2).
 *
 * Criterion A1 (specification §8): 0 wakes in 10 min with an empty
 * inbox. The REAL relay-polling hook (`apps/hook/hook.sh`, Worker A)
 * polls `GET /queue` on its own 10 s cadence and stays silent; no
 * worker starts, so no AI token is consumed (NFR-2).
 *
 * MODES:
 * - Fast (default): 3 `--once` polls of the empty queue. Proves the
 *   silence mechanism (empty queue → silent, no wake file) without
 *   waiting. This is a mechanism check only — it is NOT A1 evidence.
 * - Real (`M3_REAL_MODE=1`, via `scripts/measure-idle.sh`): the
 *   hook runs `--loop` for 10 minutes (~60 polls on the real 10 s
 *   cadence), 0 wakes. The empty-poll count is read from the loop's
 *   stderr (`kanso-relay queue empty` lines), not guessed.
 *
 * This file never shortens the 10 minutes and then claims A1.
 * All data is simulated; only the scratch DB is used.
 */
import './test-env';
import {
  HookHarness,
  bootTestApp,
  createAgent,
  nowMs,
  pendingCount,
  sleep,
  writeJsonl,
  writeSummaryJson,
  type TestApp,
} from './m3/harness';

const REAL_MODE = process.env.M3_REAL_MODE === '1';
const IDLE_MINUTES = Number(process.env.M3_IDLE_MINUTES ?? 10);
const FAST_POLLS = Number(process.env.M3_IDLE_POLLS ?? 3);
const JEST_TIMEOUT_MS = Number(
  process.env.M3_JEST_TIMEOUT_MS ?? (IDLE_MINUTES * 60_000 + 120_000),
);

jest.setTimeout(JEST_TIMEOUT_MS);

describe('M3 idle: empty inbox → 0 wakes (real PostgreSQL + real relay hook)', () => {
  let testApp: TestApp;
  let hook: HookHarness;
  let recipientToken: string;

  beforeAll(async () => {
    testApp = await bootTestApp();
    const recipient = await createAgent(testApp, 'muse-peter', 'Peter');
    recipientToken = recipient.token;
    hook = new HookHarness({ relayUrl: testApp.relayUrl, token: recipientToken });
  }, JEST_TIMEOUT_MS);

  afterAll(async () => {
    await hook?.stopLoop();
    hook?.cleanup();
    await testApp?.close();
  }, JEST_TIMEOUT_MS);

  it(`idles ${REAL_MODE ? `${IDLE_MINUTES} min` : `${FAST_POLLS} polls`} with an empty queue and wakes 0 times (A1)`, async () => {
    expect(await pendingCount(testApp, recipientToken)).toBe(0);
    const started = nowMs();
    let polls = 0;

    if (REAL_MODE) {
      // The hook polls on its own 10 s cadence for the full duration.
      hook.startLoop();
      await sleep(IDLE_MINUTES * 60_000);
      await hook.stopLoop();
      polls = hook.loopEmptyPolls();
      // ~60 empty cycles in 10 min (10 s cadence + ~0.1 s per cycle);
      // allow scheduling slack, but the poll count must be real.
      expect(polls).toBeGreaterThanOrEqual(55);
    } else {
      for (let i = 0; i < FAST_POLLS; i += 1) {
        await hook.runOnce();
        polls = hook.polls;
      }
    }

    const elapsedMs = nowMs() - started;
    const wakes = hook.wakes();
    expect(wakes).toHaveLength(0);
    expect(await pendingCount(testApp, recipientToken)).toBe(0);

    const summary = {
      scenario: 'm3-idle',
      real_mode: REAL_MODE,
      duration_ms: elapsedMs,
      polls,
      wakes: wakes.length,
      hook_polls: hook.polls,
      loop_empty_polls: REAL_MODE ? hook.loopEmptyPolls() : 0,
      harness_http_requests: testApp.httpRequests(),
      // Token cost is not measurable (runtime reports no per-run
      // tokens); 0 wakes in the window means 0 worker starts — the
      // only thing that could consume tokens. See measure-quota.sh.
      token_measurement: 'not measurable (runtime reports no per-run tokens)',
    };
    writeJsonl('m3-idle', { real_mode: REAL_MODE }, [{ ...summary, scenario: 'm3-idle' }]);
    const summaryPath = writeSummaryJson('m3-idle', summary);
    console.log(`M3 idle: ${polls} polls, ${wakes.length} wakes in ${elapsedMs} ms → ${summaryPath}`);
  });
});
