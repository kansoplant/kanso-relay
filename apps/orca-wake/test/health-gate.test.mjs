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

test('fallback detects stale watcher even with no pending entries', () => {
  const result = evaluateFallback({
    entries: [],
    now: NOW,
    watcherHealth: { alive: false, code: 'watcher_stale_pid' },
  });
  assert.equal(result.shouldWake, true);
  assert.equal(result.reason, 'watcher-stale');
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

function harness({ maxRotations = 3 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-health-'));
  const sessionState = createSessionState({
    statePath: join(dir, 'session.json'),
    now: () => NOW,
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
      return { ok: true };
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
    terminalStatus: async () => 'ready',
  };
  const supervisor = createSessionSupervisor({
    inbox,
    pool,
    launcher,
    sessionState,
    autoLaunchEnabled: true,
    maxRotations,
    now: () => NOW,
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
  });
  return {
    supervisor,
    sent,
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
