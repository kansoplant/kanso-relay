import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { evaluatePreDeliveryHealth } from '../src/health-gate.mjs';
import {
  evaluateWatcherLiveness,
  evaluateRestartPolicy,
  restartDelayMs,
} from '../src/watcher-lifecycle.mjs';
import { evaluateFallback } from '../src/fallback.mjs';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { OrcaUnavailableError } from '../src/orca-inbox.mjs';

const NOW = 1_700_000_000_000;
const healthyTerminal = {
  handle: 'term-1',
  workspaceExact: true,
  profileKnown: true,
  adapterManaged: true,
  status: 'ready',
  quotaStatus: 'available',
};

test('healthy terminal passes pre-delivery gate', () => {
  assert.deepEqual(
    evaluatePreDeliveryHealth({ terminal: healthyTerminal, now: NOW }),
    { healthy: true, code: 'healthy', action: 'deliver' },
  );
});

test('quota-exhausted adapter terminal rotates, never absorbs wake', () => {
  const gate = evaluatePreDeliveryHealth({
    terminal: { ...healthyTerminal, quotaStatus: 'quota_exhausted' },
    now: NOW,
  });
  assert.equal(gate.code, 'terminal_quota_exhausted');
  assert.equal(gate.action, 'rotate');
});

test('unknown-profile legacy terminal fails closed for reconciliation', () => {
  const gate = evaluatePreDeliveryHealth({
    terminal: { ...healthyTerminal, profileKnown: false, adapterManaged: false },
    now: NOW,
  });
  assert.equal(gate.code, 'terminal_profile_unknown');
  assert.equal(gate.action, 'operator_reconciliation');
});

test('stale watcher PID and stale heartbeat are detected and cleaned', () => {
  const stalePid = evaluateWatcherLiveness({
    record: { pid: 63116, heartbeatAt: NOW },
    processAlive: false,
    now: NOW,
  });
  assert.equal(stalePid.code, 'watcher_stale_pid');
  assert.equal(stalePid.cleanupStalePid, true);
  const staleHeartbeat = evaluateWatcherLiveness({
    record: { pid: 123, heartbeatAt: NOW - 999_999 },
    processAlive: true,
    now: NOW,
  });
  assert.equal(staleHeartbeat.code, 'watcher_stale_heartbeat');
  const gate = evaluatePreDeliveryHealth({
    watcherAlive: false,
    terminal: healthyTerminal,
    now: NOW,
  });
  assert.equal(gate.code, 'watcher_stale');
});

test('fallback: stale watcher + empty queue never wakes a model', () => {
  const result = evaluateFallback({
    entries: [],
    now: NOW,
    watcherHealth: { alive: false, code: 'watcher_stale_pid' },
  });
  assert.equal(result.shouldWake, false);
  assert.equal(result.reason, 'watcher-stale-no-pending');
  assert.equal(result.restartRecommended, true);
});

test('fallback: stale watcher + pending entry wakes', () => {
  const result = evaluateFallback({
    entries: [{ entryId: 'e1', pendingSince: NOW - 1_000 }],
    now: NOW,
    watcherHealth: { alive: false, code: 'watcher_stale_pid' },
  });
  assert.equal(result.shouldWake, true);
  assert.equal(result.reason, 'watcher-stale');
});

test('watcher identity validation: workspace/recipient/PID-reuse mismatch', () => {
  const record = {
    pid: 4242, startedAt: NOW, heartbeatAt: NOW,
    workspacePath: '/ws/a', recipientHandle: 'codex-coordinator-ks-relay',
    processIdentity: '4242:111',
  };
  const base = { record, processAlive: true, now: NOW };
  assert.equal(evaluateWatcherLiveness({
    ...base, expectedWorkspacePath: '/ws/a',
    expectedRecipientHandle: 'codex-coordinator-ks-relay',
    observedProcessIdentity: '4242:111',
  }).alive, true);
  for (const extra of [
    { expectedWorkspacePath: '/ws/other' },
    { expectedRecipientHandle: 'someone-else' },
    { observedProcessIdentity: '4242:999' },
  ]) {
    const r = evaluateWatcherLiveness({ ...base, ...extra });
    assert.equal(r.alive, false);
    assert.equal(r.code, 'watcher_identity_mismatch');
    assert.equal(r.cleanupStalePid, true);
  }
});

test('restart policy is bounded with backoff', () => {
  assert.equal(restartDelayMs(0), 5_000);
  assert.equal(restartDelayMs(99), 120_000);
  const limited = evaluateRestartPolicy({
    liveness: { alive: false, code: 'watcher_stale_pid', cleanupStalePid: true },
    restartTimestamps: [NOW - 1, NOW - 2, NOW - 3, NOW - 4, NOW - 5],
    now: NOW,
  });
  assert.equal(limited.restart, false);
  assert.equal(limited.code, 'restart_limit_reached');
});

test('no-progress wake is unhealthy', () => {
  const gate = evaluatePreDeliveryHealth({
    terminal: { ...healthyTerminal, lastWakeAt: NOW - 600_000 },
    now: NOW,
    noProgressMs: 300_000,
  });
  assert.equal(gate.code, 'terminal_no_progress');
  assert.equal(gate.action, 'rotate');
});

function harness({ maxRotations = 3, autoLaunchEnabled = true, knownTerminals = {}, getWatcherAlive, recipientHandle = 'codex-coordinator-ks-relay', sendResult, terminalStatus = 'ready', nowFn } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-health-'));
  const sessionState = createSessionState({
    statePath: join(dir, 'session.json'),
    now: nowFn ?? (() => NOW),
  });
  const sent = [];
  let target = null;
  let profileStatus = 'available';
  let leaseCounter = 0;
  let terminalCounter = 0;
  const inbox = {
    resolveTarget: async () => {
      if (!target) {
        throw new OrcaUnavailableError('none', { code: 'no_terminal' });
      }
      return { handle: target };
    },
    wakeOnce: async ({ text }) => {
      sent.push({ handle: target, text });
      return { ok: true, handle: target };
    },
    sendWake: async ({ handle, text }) => {
      sent.push({ handle, text });
      return sendResult ?? { ok: true };
    },
  };
  const pool = {
    health: async () => ({ ok: true }),
    acquire: async () => {
      leaseCounter += 1;
      return {
        leaseId: `lease-${leaseCounter}`,
        leaseToken: `secret-${leaseCounter}`,
        profile: `tk${leaseCounter + 2}`,
        launcherProfile: leaseCounter + 2,
        renewAfterSeconds: 60,
        expiresAt: null,
      };
    },
    activate: async () => ({ ok: true }),
    renew: async () => ({ renewAfterSeconds: 60, expiresAt: null }),
    release: async () => ({ ok: true }),
    fail: async () => ({ ok: true }),
    refresh: async () => ({ ok: true }),
    profile: async (profile) => ({ profile, status: profileStatus }),
  };
  const launcher = {
    launch: async () => {
      terminalCounter += 1;
      target = `term-${terminalCounter}`;
      return { handle: target };
    },
    listHandles: async () => [target].filter(Boolean),
    terminalStatus: async () => (typeof terminalStatus === 'function' ? terminalStatus() : terminalStatus),
  };
  const supervisor = createSessionSupervisor({
    inbox,
    pool,
    launcher,
    sessionState,
    autoLaunchEnabled,
    knownTerminals,
    recipientHandle,
    workspacePath: '/ws/kanso-relay',
    ...(getWatcherAlive ? { getWatcherAlive } : {}),
    maxRotations,
    now: nowFn ?? (() => NOW),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
  });
  const rawEnsure = supervisor.ensureWakeTarget.bind(supervisor);
  supervisor.ensureWakeTarget = (args = {}) =>
    rawEnsure({ recipientHandle: recipientHandle ?? undefined, ...args });
  return {
    supervisor,
    sent,
    sessionState,
    setProfileStatus: (status) => {
      profileStatus = status;
    },
    setTarget: (handle) => {
      target = handle;
    },
  };
}

const TEXT = 'wake IDs only entry-1 message-1 idempotency-key-1';

test('quota rotation redelivers same IDs-only text to fresh terminal', async () => {
  const h = harness();
  const first = await h.supervisor.ensureWakeTarget({
    text: TEXT,
    entryId: 'entry-1',
    messageId: 'message-1',
  });
  assert.equal(first.via, 'launched');
  h.setProfileStatus('quota_exhausted');
  const second = await h.supervisor.ensureWakeTarget({
    text: TEXT,
    entryId: 'entry-1',
    messageId: 'message-1',
  });
  assert.equal(second.ok, true);
  assert.equal(second.via, 'launched');
  assert.equal(second.handle, 'term-2');
  // Idempotent redelivery: identical IDs-only text, new terminal.
  assert.deepEqual(h.sent, [
    { handle: 'term-1', text: TEXT },
    { handle: 'term-2', text: TEXT },
  ]);
});

test('rotation bound stops further launches', async () => {
  const h = harness({ maxRotations: 1 });
  await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1' });
  h.setProfileStatus('quota_exhausted');
  const result = await h.supervisor.ensureWakeTarget({
    text: TEXT,
    entryId: 'entry-1',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'rotation_limit_reached');
});

test('unknown legacy terminal is not woken and does not launch', async () => {
  const h = harness();
  h.setTarget('term-legacy');
  const result = await h.supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'terminal_profile_unknown');
  assert.equal(result.action, 'operator_reconciliation');
  assert.equal(h.sent.length, 0);
});

test('metadata forwards through public API: recipient mismatch fails closed', async () => {
  const h = harness({ recipientHandle: 'codex-coordinator-ks-relay' });
  const result = await h.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', messageId: 'message-1',
    recipientHandle: 'someone-else',
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipient_mismatch');
  assert.equal(h.sent.length, 0);
});

test('two live terminals after rotation: owned target preserved, old never re-woken', async () => {
  const h = harness();
  const first = await h.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', messageId: 'message-1',
  });
  assert.equal(first.handle, 'term-1');
  h.setProfileStatus('quota_exhausted');
  const second = await h.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', messageId: 'message-1',
  });
  assert.equal(second.handle, 'term-2');
  // Old term-1 still alive; resolver would now see it again (or be
  // ambiguous). Owned term-2 must be woken explicitly instead.
  h.setProfileStatus('available');
  h.setTarget('term-1');
  const third = await h.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-2', messageId: 'message-2',
  });
  assert.equal(third.ok, true);
  assert.equal(third.handle, 'term-2');
  assert.deepEqual(h.sent.map((s) => s.handle), ['term-1', 'term-2', 'term-2']);
});

test('health gate applies to legacy terminal with auto-launch off', async () => {
  const unknown = harness({ autoLaunchEnabled: false });
  unknown.setTarget('term-legacy');
  const r1 = await unknown.supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'terminal_profile_unknown');
  assert.equal(unknown.sent.length, 0);
  const known = harness({
    autoLaunchEnabled: false,
    knownTerminals: { 'term-legacy': 'tk3' },
  });
  known.setTarget('term-legacy');
  const r2 = await known.supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(r2.ok, true);
  assert.equal(r2.handle, 'term-legacy');
});

test('stale watcher: supervisor gate fails closed, no wake absorbed', async () => {
  const h = harness({
    autoLaunchEnabled: false,
    knownTerminals: { 'term-legacy': 'tk3' },
    getWatcherAlive: () => false,
  });
  h.setTarget('term-legacy');
  const result = await h.supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'watcher_stale');
  assert.equal(h.sent.length, 0);
});

test('omitted configured recipient handle fails closed, no bypass', async () => {
  const h = harness({ recipientHandle: null });
  h.setTarget('term-legacy');
  const result = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipient_handle_required');
  assert.equal(h.sent.length, 0);
});

test('omitted entry recipient fails closed', async () => {
  const h = harness();
  const raw = h.supervisor.ensureWakeTarget;
  const result = await raw({ text: TEXT, entryId: 'entry-1', recipientHandle: undefined });
  // harness injects configured recipient only when arg absent via spread order;
  // explicit undefined overrides, so routing must fail closed.
  assert.equal(result.ok, false);
  assert.equal(result.code, 'recipient_handle_required');
  assert.equal(h.sent.length, 0);
});

test('unknown Pool profile health is not healthy', async () => {
  const gate = evaluatePreDeliveryHealth({
    terminal: { ...healthyTerminal, quotaStatus: 'unknown' }, now: NOW,
  });
  assert.equal(gate.healthy, false);
  assert.equal(gate.code, 'terminal_health_unknown');
  const h = harness();
  const first = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1' });
  assert.equal(first.ok, true);
  h.setProfileStatus('unknown');
  const second = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-2' });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'terminal_health_unknown');
  assert.equal(h.sent.length, 1);
});

test('held delivery on existing target: no resend, no-progress tracked', async () => {
  let clock = NOW;
  let status = 'ready';
  const h = harness({
    autoLaunchEnabled: false,
    knownTerminals: { 'term-legacy': 'tk3' },
    sendResult: { ok: false, held: true, code: 'recipient_delivery_held' },
    terminalStatus: () => status,
    nowFn: () => clock,
  });
  h.setTarget('term-legacy');
  const first = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1' });
  assert.equal(first.code, 'recipient_delivery_held');
  assert.equal(h.sent.length, 1);
  status = 'blocked';
  const second = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1' });
  assert.equal(second.code, 'recipient_delivery_held');
  assert.equal(h.sent.length, 1); // held mail never resent
  clock = NOW + 600_000; // beyond no-progress bound
  const third = await h.supervisor.ensureWakeTarget({ text: TEXT, entryId: 'entry-1' });
  assert.equal(third.code, 'terminal_no_progress');
  assert.equal(third.action, 'operator_reconciliation');
  assert.equal(h.sent.length, 1);
});

test('restart ledger: identity independently validated, bound enforced from ledger', async () => {
  const h = harness();
  const record = {
    pid: 4242, startedAt: NOW - 1000, heartbeatAt: NOW - 600_000,
    workspacePath: '/ws/kanso-relay', recipientHandle: 'codex-coordinator-ks-relay',
    processIdentity: '4242:1000',
  };
  const mismatch = h.supervisor.watcherRestartDecision({
    record: { ...record, recipientHandle: 'someone-else' },
    processAlive: false, observedProcessIdentity: '4242:1000',
  });
  assert.equal(mismatch.restart, false);
  assert.equal(mismatch.code, 'watcher_identity_mismatch');
  // Valid identity: ledger records each allowed restart and enforces
  // the bound itself (default 5 per window), caller supplies no list.
  for (let i = 0; i < 5; i += 1) {
    const d = h.supervisor.watcherRestartDecision({
      record, processAlive: false, observedProcessIdentity: '4242:1000',
    });
    assert.equal(d.restart, true, `restart ${i}`);
  }
  const limited = h.supervisor.watcherRestartDecision({
    record, processAlive: false, observedProcessIdentity: '4242:1000',
  });
  assert.equal(limited.restart, false);
  assert.equal(limited.code, 'restart_limit_reached');
  assert.equal(h.sessionState.restartsInWindow(900_000, NOW).length, 5);
});
