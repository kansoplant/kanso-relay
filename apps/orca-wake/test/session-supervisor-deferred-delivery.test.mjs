import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { OrcaUnavailableError } from '../src/orca-inbox.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';

const TEXT = 'wake text with IDs only';

function fixture({ refresh, deliveryGate = () => null, pendingDeliveryTimeoutMs = 900_000 } = {}) {
  let nowMs = 6_500_000;
  let status = 'blocked';
  let sends = 0;
  let ensures = 0;
  const calls = [];
  const pool = {
    calls,
    health: async () => ({ ok: true, schemaVersion: 2 }),
    acquire: async () => ({
      leaseId: 'lease-1',
      leaseToken: 'opaque-test-value',
      profile: 'tk3',
      launcherProfile: 3,
      renewAfterSeconds: 60,
      expiresAt: null,
    }),
    activate: async () => ({ ok: true }),
    refresh: async () => {
      calls.push(['refresh']);
      return refresh?.(calls.filter((call) => call[0] === 'refresh').length) ?? { ok: true };
    },
    profile: async () => ({ profile: 'tk3', status: 'available' }),
    renew: async () => ({ renewAfterSeconds: 60, expiresAt: null }),
    release: async (args) => {
      calls.push(['release', args]);
      return { ok: true };
    },
    fail: async (args) => {
      calls.push(['fail', args]);
      return { ok: true };
    },
  };
  const launcher = {
    launch: async () => ({ handle: 'term-1' }),
    terminalStatus: async () => status,
    listHandles: async () => ['term-1'],
  };
  const inbox = {
    resolveTarget: async () => {
      throw new OrcaUnavailableError('No Orca agent found', { code: 'no_terminal' });
    },
    wakeOnce: async () => ({ ok: false }),
    sendWake: async () => {
      sends += 1;
      return { ok: true };
    },
  };
  const handoff = {
    prepare: async () => ({ ok: true }),
    bind: async () => ({ ok: true }),
    ensure: async () => {
      ensures += 1;
      return { ok: true };
    },
    activeGeneration: () => 'epoch-1',
    deliveryGate,
    recoverBootstrap: async () => ({ ok: false, code: 'handoff_pending' }),
  };
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-deferred-'));
  const sessionState = createSessionState({ statePath: join(dir, 'session.json'), now: () => nowMs });
  const supervisor = createSessionSupervisor({
    recipientHandle: 'codex-coordinator-ks-relay',
    workspacePath: '/ws/kanso-relay',
    inbox,
    handoff,
    pool,
    launcher,
    sessionState,
    autoLaunchEnabled: true,
    getWatcherHealthSnapshot: () => ({ alive: true, code: 'alive' }),
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 3_000,
    readinessPollMs: 1_000,
    pendingDeliveryTimeoutMs,
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
  });
  return {
    pool,
    sessionState,
    supervisor,
    ready: () => {
      status = 'ready';
    },
    advance: (ms) => {
      nowMs += ms;
    },
    sends: () => sends,
    ensures: () => ensures,
  };
}

async function launchPending(f) {
  const first = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.equal(first.code, 'terminal_not_ready');
  assert.equal(f.supervisor.status().activeProfile, 'tk3');
  assert.equal(f.supervisor.status().activeHandle, 'term-1');
  f.ready();
}

test('deferred ready delivery uses one health snapshot and retains owned lease', async () => {
  const f = fixture({
    refresh: (count) => {
      if (count > 1) throw Object.assign(new Error('transient inspection failure'), { code: 'pool_unreachable' });
      return { ok: true };
    },
  });
  await launchPending(f);

  const result = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.pool.calls.filter((call) => call[0] === 'refresh').length, 1);
  assert.equal(f.ensures(), 1);
  assert.equal(f.sends(), 1);
  assert.equal(f.pool.calls.filter((call) => call[0] === 'fail').length, 0);
  assert.equal(f.supervisor.status().activeProfile, 'tk3');
  assert.equal(f.supervisor.status().activeHandle, 'term-1');
  assert.equal(f.supervisor.status().pendingDelivery, null);
  assert.equal(f.sessionState.getSession().terminalRef, 'term-1');
});

test('transient deferred health failure keeps ownership and recovers next tick', async () => {
  const f = fixture({
    refresh: (count) => {
      if (count === 1) throw Object.assign(new Error('transient inspection failure'), { code: 'pool_unreachable' });
      return { ok: true };
    },
  });
  await launchPending(f);

  const deferred = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.equal(deferred.code, 'terminal_health_unknown');
  assert.equal(deferred.pending, true);
  assert.equal(f.supervisor.status().activeProfile, 'tk3');
  assert.equal(f.supervisor.status().activeHandle, 'term-1');
  assert.equal(f.supervisor.status().pendingDelivery.mailSent, false);
  assert.equal(f.pool.calls.filter((call) => call[0] === 'fail').length, 0);
  assert.equal(f.sends(), 0);

  const recovered = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(f.sends(), 1);
  assert.equal(f.pool.calls.filter((call) => call[0] === 'fail').length, 0);
  assert.equal(f.supervisor.status().activeProfile, 'tk3');
  assert.equal(f.supervisor.status().pendingDelivery, null);
});

test('live bootstrap resume reuses the deferred health snapshot after timeout', async () => {
  const f = fixture({
    pendingDeliveryTimeoutMs: 1,
    refresh: (count) => {
      if (count > 1) throw Object.assign(new Error('transient inspection failure'), { code: 'pool_unreachable' });
      return { ok: true };
    },
  });
  await launchPending(f);
  f.advance(2);

  const resumed = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(f.pool.calls.filter((call) => call[0] === 'refresh').length, 1);
  assert.equal(f.ensures(), 1);
  assert.equal(f.sends(), 1);
  assert.equal(f.pool.calls.filter((call) => call[0] === 'fail').length, 0);
  assert.equal(f.supervisor.status().activeProfile, 'tk3');
  assert.equal(f.supervisor.status().pendingDelivery, null);
});

test('generation change after accepted deferred send records sent state and never duplicates', async () => {
  let gates = 0;
  const changed = { ok: false, code: 'coordinator_handoff_required', action: 'operator_reconciliation' };
  const f = fixture({
    deliveryGate: () => {
      gates += 1;
      return gates >= 2 ? changed : null;
    },
  });
  await launchPending(f);

  const first = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.deepEqual(first, changed);
  assert.equal(f.sends(), 1);
  assert.equal(f.supervisor.status().pendingDelivery.mailSent, true);
  assert.equal(f.supervisor.status().activeProfile, 'tk3');

  const second = await f.supervisor.ensureWakeTarget({
    text: TEXT, entryId: 'entry-1', recipientHandle: 'codex-coordinator-ks-relay',
  });
  assert.deepEqual(second, changed);
  assert.equal(f.sends(), 1);
  assert.equal(f.pool.calls.filter((call) => call[0] === 'fail').length, 0);
});
