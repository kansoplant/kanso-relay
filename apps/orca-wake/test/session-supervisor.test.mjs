import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { OrcaUnavailableError } from '../src/orca-inbox.mjs';
import { runTick } from '../src/watcher.mjs';
import { createWakeRegistry } from '../src/state.mjs';

const TEXT = 'wake text with IDs only';

function tmpState(now) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-session-'));
  const statePath = join(dir, 'session.json');
  return { statePath, sessionState: createSessionState({ statePath, now }) };
}

function noTerminalInbox(overrides = {}) {
  return {
    resolveTarget: async () => {
      throw new OrcaUnavailableError('No Orca agent found', { code: 'no_terminal' });
    },
    wakeOnce: async () => ({ ok: false }),
    sendWake: async () => ({ ok: true }),
    ...overrides,
  };
}

function fakePool(overrides = {}) {
  const calls = [];
  let leaseCounter = 0;
  const pool = {
    calls,
    health: async () => {
      calls.push(['health']);
      return { ok: true, schemaVersion: 2 };
    },
    acquire: async (args) => {
      calls.push(['acquire', args]);
      leaseCounter += 1;
      const n = leaseCounter + 2; // tk3, tk4, ...
      return {
        leaseId: `lease-${leaseCounter}`,
        leaseToken: `lease-secret-${leaseCounter}`,
        profile: `tk${n}`,
        launcherProfile: n,
        renewAfterSeconds: 60,
        expiresAt: null,
      };
    },
    activate: async (args) => {
      calls.push(['activate', args]);
      return { ok: true };
    },
    renew: async (args) => {
      calls.push(['renew', args]);
      return { renewAfterSeconds: 60, expiresAt: null };
    },
    release: async (args) => {
      calls.push(['release', args]);
      return { ok: true };
    },
    fail: async (args) => {
      calls.push(['fail', args]);
      return { ok: true };
    },
    refresh: async () => {
      calls.push(['refresh']);
      return { ok: true };
    },
    profile: async (profile) => {
      calls.push(['profile', profile]);
      return { profile, status: 'available' };
    },
    ...overrides,
  };
  return pool;
}

function fakeLauncher(overrides = {}) {
  const calls = [];
  let counter = 0;
  return {
    calls,
    launch: async (args) => {
      calls.push(['launch', args]);
      counter += 1;
      return { handle: `term-${counter}` };
    },
    listHandles: async () => ['term-1', 'term-2', 'term-3', 'term-4'],
    terminalStatus: async () => 'ready',
    ...overrides,
  };
}

function makeSupervisor(overrides = {}) {
  const logs = [];
  const { statePath, sessionState } = tmpState(overrides.now);
  const supervisor = createSessionSupervisor({
    recipientHandle: 'codex-coordinator-ks-relay',
    workspacePath: '/ws/kanso-relay',
    inbox: noTerminalInbox(),
    pool: fakePool(),
    launcher: fakeLauncher(),
    autoLaunchEnabled: true,
    getWatcherHealthSnapshot: () => ({ alive: true, code: 'alive' }),
    log: (entry) => logs.push(entry),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
    ...overrides,
    sessionState: overrides.sessionState ?? sessionState,
  });
  const rawEnsure = supervisor.ensureWakeTarget.bind(supervisor);
  supervisor.ensureWakeTarget = (args = {}) =>
    rawEnsure({ recipientHandle: 'codex-coordinator-ks-relay', ...args });
  return { supervisor, logs, statePath, sessionState };
}

test('B: unmanaged terminal is bypassed for a Pool-owned launch and is never woken', async () => {
  const pool = fakePool();
  const sent = [];
  let legacyStatusReads = 0;
  const inbox = {
    resolveTarget: async () => ({ handle: 'term-live' }),
    wakeOnce: async () => ({ ok: true, handle: 'term-live' }),
    sendWake: async (args) => {
      sent.push(args);
      return { ok: true };
    },
  };
  const { supervisor, logs } = makeSupervisor({
    inbox,
    pool,
    launcher: fakeLauncher({
      terminalStatus: async (handle) => {
        if (handle === 'term-live') legacyStatusReads += 1;
        return 'ready';
      },
    }),
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.via, 'launched');
  assert.equal(result.handle, 'term-1');
  assert.deepEqual(sent, [{ handle: 'term-1', text: TEXT }]);
  assert.equal(legacyStatusReads, 0);
  assert.equal(pool.calls.filter((call) => call[0] === 'acquire').length, 1);
  assert.ok(logs.some((entry) => entry.code === 'unmanaged_terminal_bypassed'));
});

test('B: AUTO_LAUNCH off leaves an unmanaged terminal fail-closed and untouched', async () => {
  const pool = fakePool({
    health: async () => {
      throw new Error('Pool must not be called');
    },
  });
  const launcher = fakeLauncher({ terminalStatus: async () => 'ready' });
  const inbox = {
    resolveTarget: async () => ({ handle: 'term-live' }),
    wakeOnce: async () => ({ ok: true }),
    sendWake: async () => ({ ok: true }),
  };
  const { supervisor } = makeSupervisor({
    inbox,
    pool,
    launcher,
    autoLaunchEnabled: false,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(result, {
    ok: false,
    code: 'terminal_profile_unknown',
    action: 'operator_reconciliation',
  });
  assert.equal(pool.calls.length, 0);
  assert.equal(launcher.calls.length, 0);
});

test('A: AUTO_LAUNCH off + no terminal keeps legacy wake-unavailable, Pool untouched', async () => {
  const pool = fakePool();
  const { supervisor } = makeSupervisor({ pool, autoLaunchEnabled: false });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(result, { ok: false, code: 'wake_unavailable' });
  assert.equal(pool.calls.length, 0);
});

test('ambiguous terminal fails closed without Pool call or launch', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher();
  const inbox = noTerminalInbox({
    resolveTarget: async () => {
      throw new OrcaUnavailableError('Ambiguous', { code: 'ambiguous_terminal' });
    },
  });
  const { supervisor } = makeSupervisor({ inbox, pool, launcher });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ambiguous_terminal');
  assert.equal(pool.calls.length, 0);
  assert.equal(launcher.calls.length, 0);
});

test('C: launch path acquire tk3 -> create codex-tk 3 -> activate -> wake -> renew -> release', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher();
  const sent = [];
  const inbox = noTerminalInbox({
    sendWake: async (args) => {
      sent.push(args);
      return { ok: true };
    },
  });
  const { supervisor, statePath } = makeSupervisor({ inbox, pool, launcher });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'launched');
  assert.equal(result.profile, 'tk3');
  assert.deepEqual(
    pool.calls.map((c) => c[0]),
    ['health', 'acquire', 'activate', 'refresh', 'profile'],
  );
  const acquireArgs = pool.calls[1][1];
  assert.equal(acquireArgs.purpose, 'relay-wake');
  assert.equal(acquireArgs.ttlSeconds, 120);
  assert.ok(acquireArgs.requestId);
  assert.deepEqual(launcher.calls[0][1].launcherProfile, 3);
  assert.deepEqual(sent, [{ handle: 'term-1', text: TEXT }]);
  assert.equal(pool.calls[2][1].terminalRef, 'term-1');

  const renewed = await supervisor.renewOnce();
  assert.equal(renewed.ok, true);
  const shutdown = await supervisor.shutdown();
  assert.equal(shutdown.released, true);
  assert.deepEqual(
    pool.calls.map((c) => c[0]),
    ['health', 'acquire', 'activate', 'refresh', 'profile', 'refresh', 'profile', 'renew', 'release'],
  );
  assert.equal(pool.calls[8][1].outcome, 'adapter_shutdown');

  // State file carries no secrets.
  const raw = readFileSync(statePath, 'utf8');
  assert.ok(!raw.includes('lease-secret'));
});

test('Pool in_use is healthy only for the exact adapter-held live lease', async () => {
  const leaseId = '11111111-1111-4111-8111-111111111111';
  const pool = fakePool({
    acquire: async (args) => {
      pool.calls.push(['acquire', args]);
      return {
        leaseId,
        leaseToken: 'lease-secret-live',
        profile: 'tk11',
        launcherProfile: 11,
        renewAfterSeconds: 60,
        expiresAt: null,
      };
    },
    profile: async (profile) => {
      pool.calls.push(['profile', profile]);
      return { profile, status: 'in_use', leaseId, leasePhase: 'active' };
    },
  });
  const sent = [];
  const inbox = noTerminalInbox({
    sendWake: async (args) => {
      sent.push(args);
      return { ok: true };
    },
  });
  const { supervisor } = makeSupervisor({ pool, inbox });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'launched');
  assert.deepEqual(sent, [{ handle: 'term-1', text: TEXT }]);
});

for (const profileRecord of [
  { status: 'in_use', leaseId: '22222222-2222-4222-8222-222222222222', leasePhase: 'active' },
  { status: 'in_use', leaseId: null, leasePhase: null },
]) {
  test(`Pool in_use ${profileRecord.leaseId ? 'with another lease' : 'without lease identity'} fails closed without duplicate delivery`, async () => {
    const leaseId = '11111111-1111-4111-8111-111111111111';
    let target = null;
    const pool = fakePool({
      acquire: async (args) => {
        pool.calls.push(['acquire', args]);
        return {
          leaseId,
          leaseToken: 'lease-secret-live',
          profile: 'tk11',
          launcherProfile: 11,
          renewAfterSeconds: 60,
          expiresAt: null,
        };
      },
      profile: async (profile) => {
        pool.calls.push(['profile', profile]);
        return { profile, ...profileRecord };
      },
    });
    const launcher = fakeLauncher({
      launch: async (args) => {
        launcher.calls.push(['launch', args]);
        target = 'term-1';
        return { handle: target };
      },
    });
    const sent = [];
    const inbox = {
      resolveTarget: async () => {
        if (target) return { handle: target };
        throw new OrcaUnavailableError('No Orca agent found', { code: 'no_terminal' });
      },
      sendWake: async (args) => {
        sent.push(args);
        return { ok: true };
      },
    };
    const { supervisor, sessionState } = makeSupervisor({ pool, launcher, inbox });
    const first = await supervisor.ensureWakeTarget({ text: TEXT });
    assert.equal(first.ok, false);
    assert.equal(first.code, 'terminal_health_unknown');
    assert.equal(sent.length, 0);
    assert.ok(sessionState.getSession());

    const second = await supervisor.ensureWakeTarget({ text: TEXT });
    assert.equal(second.code, 'reconcile_required');
    assert.equal(pool.calls.filter((call) => call[0] === 'acquire').length, 1);
    assert.equal(launcher.calls.filter((call) => call[0] === 'launch').length, 1);
    assert.equal(sent.length, 0);
  });
}

test('E: Pool down / no eligible -> no launch, bounded code, backoff', async () => {
  for (const code of ['pool_unreachable', 'no_eligible_profile']) {
    const pool = fakePool({
      acquire: async () => {
        throw Object.assign(new Error(code), { code });
      },
    });
    const launcher = fakeLauncher();
    const { supervisor } = makeSupervisor({ pool, launcher });
    const first = await supervisor.ensureWakeTarget({ text: TEXT });
    assert.equal(first.ok, false);
    assert.equal(first.code, code);
    assert.equal(launcher.calls.length, 0);
    const second = await supervisor.ensureWakeTarget({ text: TEXT });
    assert.equal(second.code, 'pool_backoff');
  }
});

test('operator exclusions are scoped to acquire without disabling shared profiles', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher({ terminalStatus: async () => 'ready' });
  const { supervisor } = makeSupervisor({
    pool,
    launcher,
    initialExcludedProfiles: ['tk1', 'tk7', 'tk1'],
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true);
  const acquire = pool.calls.find((call) => call[0] === 'acquire');
  assert.deepEqual(acquire[1].excludeProfiles, ['tk1', 'tk7']);
  assert.deepEqual(supervisor.status().excludedProfiles, ['tk1', 'tk7']);
});

test('E: terminal create failure fails lease, no wake success', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher({
    launch: async () => {
      throw Object.assign(new Error('nope'), { code: 'terminal_launch_failed' });
    },
  });
  const { supervisor, sessionState } = makeSupervisor({ pool, launcher });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(result, { ok: false, code: 'terminal_launch_failed' });
  assert.deepEqual(
    pool.calls.map((c) => c[0]),
    ['health', 'acquire', 'fail'],
  );
  assert.equal(pool.calls[2][1].failureCode, 'terminal_launch_failed');
  assert.equal(sessionState.getSession(), null);
});

test('E: wake delivery failure fails lease and clears session', async () => {
  const pool = fakePool();
  const inbox = noTerminalInbox({
    sendWake: async () => ({ ok: false, code: 'no_active_sender_terminal' }),
  });
  const { supervisor, sessionState, logs } = makeSupervisor({ inbox, pool });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(pool.calls.at(-1)[0], 'fail');
  assert.equal(sessionState.getSession(), null);
  assert.ok(logs.some(
    (entry) => entry.code === 'wake_delivery_failed' &&
      entry.orcaCode === 'no_active_sender_terminal',
  ));
});

test('E: renew generic failure is diagnostic, lease kept for retry', async () => {
  let renewAttempts = 0;
  const pool = fakePool({
    renew: async () => {
      renewAttempts += 1;
      throw Object.assign(new Error('down'), { code: 'pool_unreachable' });
    },
  });
  const { supervisor, logs } = makeSupervisor({ pool });
  await supervisor.ensureWakeTarget({ text: TEXT });
  const result = await supervisor.renewOnce();
  assert.equal(result.ok, false);
  assert.equal(renewAttempts, 1);
  assert.ok(logs.some((l) => l.code === 'pool_renew_failed'));
  assert.equal(supervisor.status().activeProfile, 'tk3');
});

test('F: concurrent ticks share one attempt, one lease, one terminal', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher();
  const { supervisor } = makeSupervisor({ pool, launcher });
  const [a, b] = await Promise.all([
    supervisor.ensureWakeTarget({ text: TEXT }),
    supervisor.ensureWakeTarget({ text: TEXT }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.equal(launcher.calls.length, 1);
});

test('G: confirmed exit skips a failing quota renew and next wake obtains a replacement', async () => {
  const pool = fakePool({
    renew: async () => {
      throw Object.assign(new Error('quota'), { code: 'quota_exhausted' });
    },
  });
  // Terminal term-1 has exited; replacement may open.
  const launcher = fakeLauncher({ listHandles: async () => [] });
  const { supervisor } = makeSupervisor({ pool, launcher });
  await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal((await supervisor.renewOnce()).code, 'terminal_exited');
  await supervisor.ensureWakeTarget({ text: TEXT });
  const acquires = pool.calls.filter((c) => c[0] === 'acquire');
  assert.equal(acquires.length, 2);
  assert.deepEqual(acquires[1][1].excludeProfiles, []);
  assert.ok(pool.calls.some((c) => c[0] === 'release'));
  assert.equal(supervisor.status().activeProfile, 'tk4');
});
test('G: no replacement while old terminal still alive', async () => {
  const pool = fakePool({
    renew: async () => {
      throw Object.assign(new Error('auth'), { code: 'auth_required' });
    },
  });
  const launcher = fakeLauncher({ listHandles: async () => ['term-1'] });
  const { supervisor, logs } = makeSupervisor({ pool, launcher });
  await supervisor.ensureWakeTarget({ text: TEXT });
  await supervisor.renewOnce();
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.ok(logs.some((l) => l.code === 'replacement_waiting_terminal_exit'));
});

test('G: rotation budget max 3 per window then stops with diagnostic', async () => {
  let nowMs = 1_000_000;
  const pool = fakePool();
  const launcher = fakeLauncher({
    launch: async () => {
      throw Object.assign(new Error('nope'), { code: 'terminal_launch_failed' });
    },
  });
  const { supervisor, logs } = makeSupervisor({
    pool,
    launcher,
    now: () => nowMs,
    maxRotations: 3,
    rotationWindowMs: 900_000,
  });
  for (let i = 0; i < 3; i += 1) {
    const r = await supervisor.ensureWakeTarget({ text: TEXT });
    assert.equal(r.code, 'terminal_launch_failed');
  }
  const blocked = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(blocked.code, 'rotation_limit_reached');
  assert.ok(logs.some((l) => l.code === 'rotation_limit_reached'));
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 3);
  // After the window passes, launch may be attempted again.
  nowMs += 900_001;
  const again = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(again.code, 'terminal_launch_failed');
});

test('H: restart with orphan session enters reconcile-required, no duplicate acquire', async () => {
  const nowMs = 2_000_000;
  const { sessionState } = tmpState(() => nowMs);
  sessionState.setSession({
    leaseId: 'lease-old',
    profile: 'tk3',
    terminalRef: 'term-old',
    acquiredAt: nowMs - 60_000,
    expiresAt: nowMs + 60_000,
  });
  const pool = fakePool();
  const { supervisor } = makeSupervisor({
    pool,
    sessionState,
    now: () => nowMs,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.code, 'reconcile_required');
  assert.equal(pool.calls.length, 0);
  assert.equal(supervisor.status().reconcileRequired, true);
});

test('H: expired orphan session is cleared and launch proceeds', async () => {
  const nowMs = 3_000_000;
  const { sessionState } = tmpState(() => nowMs);
  sessionState.setSession({
    leaseId: 'lease-old',
    profile: 'tk3',
    terminalRef: 'term-old',
    acquiredAt: nowMs - 600_000,
    expiresAt: nowMs - 120_000,
  });
  const { supervisor } = makeSupervisor({ sessionState, now: () => nowMs });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'launched');
});

test('terminal exit on renew releases lease and clears session', async () => {
  const pool = fakePool();
  const launcher = fakeLauncher({ listHandles: async () => [] });
  const { supervisor, sessionState } = makeSupervisor({ pool, launcher });
  await supervisor.ensureWakeTarget({ text: TEXT });
  const result = await supervisor.renewOnce();
  assert.equal(result.code, 'terminal_exited');
  assert.ok(pool.calls.some((c) => c[0] === 'release'));
  assert.equal(sessionState.getSession(), null);
});

test('D: logs and state never contain lease token', async () => {
  const { supervisor, logs, statePath } = makeSupervisor({});
  await supervisor.ensureWakeTarget({ text: TEXT });
  await supervisor.renewOnce();
  const logText = JSON.stringify(logs);
  assert.ok(!logText.includes('lease-secret'));
  assert.ok(!readFileSync(statePath, 'utf8').includes('lease-secret'));
});

test('watcher integration: failed launch is not recorded as wake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-registry-'));
  const registry = createWakeRegistry({ statePath: join(dir, 'state.json') });
  const pool = fakePool({
    acquire: async () => {
      throw Object.assign(new Error('down'), { code: 'pool_unreachable' });
    },
  });
  const { supervisor } = makeSupervisor({ pool });
  const result = await runTick({
    probe: async () => ({
      entries: [{ entryId: 'e1', messageId: 'm1', recipientHandle: 'codex-coordinator-ks-relay' }],
    }),
    inbox: noTerminalInbox(),
    registry,
    ensureTarget: (args) => supervisor.ensureWakeTarget(args),
  });
  assert.equal(result.unavailable, true);
  assert.deepEqual(result.woken, []);
  assert.equal(registry.shouldWake('e1', 300_000), true);
});

test('G: supervision refresh+inspect finds auth_required, fails auth_failed, replacement guarded', async () => {
  let profileStatus = 'available';
  const pool = fakePool({
    profile: async (profile) => {
      pool.calls.push(['profile', profile]);
      return { profile, status: profileStatus };
    },
  });
  const launcher = fakeLauncher({ listHandles: async () => ['term-1'] });
  const { supervisor } = makeSupervisor({ pool, launcher });
  const launched = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(launched.ok, true);
  profileStatus = 'auth_required';
  const result = await supervisor.renewOnce();
  assert.deepEqual(result, { ok: false, code: 'auth_required' });
  const failCall = pool.calls.find((c) => c[0] === 'fail');
  assert.equal(failCall[1].failureCode, 'auth_failed');
  // Old terminal still alive: no replacement acquire.
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.ok(pool.calls.some((c) => c[0] === 'refresh'));
});

test('readiness gate: blocked terminal is waited on, wake sent only after tui-idle', async () => {
  let nowMs = 5_000_000;
  const statuses = ['blocked', 'blocked', 'ready'];
  const order = [];
  const launcher = fakeLauncher({
    terminalStatus: async () => {
      const status = statuses.shift() ?? 'ready';
      order.push(`status:${status}`);
      return status;
    },
  });
  const inbox = noTerminalInbox({
    sendWake: async () => {
      order.push('send');
      return { ok: true };
    },
  });
  const { supervisor } = makeSupervisor({
    inbox,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 10_000,
    readinessPollMs: 1_000,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['status:blocked', 'status:blocked', 'status:ready', 'status:ready', 'send']);
});

test('readiness gate: action-required timeout sends nothing, next tick sends once when ready', async () => {
  let nowMs = 6_000_000;
  let status = 'blocked';
  let sends = 0;
  const pool = fakePool();
  const launcher = fakeLauncher({ terminalStatus: async () => status });
  const inbox = noTerminalInbox({
    sendWake: async () => {
      sends += 1;
      return { ok: true };
    },
  });
  const { supervisor } = makeSupervisor({
    inbox,
    pool,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 3_000,
    readinessPollMs: 1_000,
  });
  const first = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(first, {
    ok: false,
    code: 'terminal_not_ready',
    pending: true,
    handle: 'term-1',
  });
  assert.equal(sends, 0);
  assert.equal(pool.calls.filter((c) => c[0] === 'fail').length, 0);
  assert.equal(supervisor.status().pendingDelivery.mailSent, false);

  status = 'unknown'; // Unproven readiness must not send or launch again.
  const second = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(second.code, 'terminal_status_unknown');
  assert.equal(sends, 0);
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.equal(launcher.calls.length, 1);

  status = 'ready';
  const third = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(third.ok, true);
  assert.equal(sends, 1);
  assert.equal(supervisor.status().pendingDelivery, null);
});

test('held receipt: no wake success/cooldown, re-check delivers without duplicate mail', async () => {
  let status = 'ready';
  let sends = 0;
  const pool = fakePool();
  const launcher = fakeLauncher({ terminalStatus: async () => status });
  const inbox = noTerminalInbox({
    sendWake: async () => {
      sends += 1;
      return { ok: false, held: true, code: 'recipient_delivery_held' };
    },
  });
  const { supervisor, logs } = makeSupervisor({ inbox, pool, launcher });

  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-held-'));
  const registry = createWakeRegistry({ statePath: join(dir, 'state.json') });
  const tick = () =>
    runTick({
      probe: async () => ({
        entries: [{ entryId: 'e-held', messageId: 'm-held', recipientHandle: 'codex-coordinator-ks-relay' }],
      }),
      inbox,
      registry,
      ensureTarget: (args) => supervisor.ensureWakeTarget(args),
    });

  const first = await tick();
  assert.equal(first.unavailable, true);
  assert.deepEqual(first.woken, []);
  assert.equal(sends, 1);
  // Cooldown NOT recorded: entry remains eligible.
  assert.equal(registry.shouldWake('e-held', 300_000), true);
  assert.equal(pool.calls.filter((c) => c[0] === 'fail').length, 0);
  assert.ok(logs.some((l) => l.code === 'recipient_delivery_held'));
  assert.equal(supervisor.status().pendingDelivery.mailSent, true);

  // Unknown readiness: re-check only, no duplicate mail.
  status = 'unknown';
  const second = await tick();
  assert.deepEqual(second.woken, []);
  assert.equal(sends, 1);
  assert.equal(registry.shouldWake('e-held', 300_000), true);

  // Terminal now started a turn: delivery proven, cooldown recorded,
  // still exactly one mail ever sent.
  status = 'started';
  const third = await tick();
  assert.deepEqual(third.woken, ['e-held']);
  assert.equal(sends, 1);
  assert.equal(registry.shouldWake('e-held', 300_000), false);
  assert.equal(supervisor.status().pendingDelivery, null);
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
});

test('registration grace: handle absent from first ps calls then ready -> 1 acquire, 1 terminal, 1 wake, no rotation', async () => {
  const { createTerminalLauncher } = await import('../src/terminal-launcher.mjs');
  let nowMs = 7_000_000;
  let psCalls = 0;
  let creates = 0;
  const workspacePath = 'C:\\work\\Kanso_Relay';
  const execImpl = async (cmd, args) => {
    if (args[0] === 'terminal' && args[1] === 'create') {
      creates += 1;
      return {
        code: 0,
        stdout: JSON.stringify({ result: { terminal: { handle: 'term-new' } } }),
        stderr: '',
      };
    }
    if (args[0] === 'terminal' && args[1] === 'send') {
      return { code: 0, stdout: JSON.stringify({ accepted: true }), stderr: '' };
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      psCalls += 1;
      // First 3 ps calls omit the new handle (not yet registered);
      // the same handle then appears ready.
      const agents =
        psCalls <= 3
          ? []
          : [
              {
                address: 'term-new',
                state: 'tui-idle',
                programStatus: { state: 'idle', observedAt: nowMs },
                hasLivePty: true,
                agentWait: null,
              },
            ];
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: { worktrees: [{ path: workspacePath, agents }] },
        }),
        stderr: '',
      };
    }
    throw new Error(`unexpected exec ${args.join(' ')}`);
  };
  const launcher = createTerminalLauncher({ workspacePath, execImpl });
  const pool = fakePool({
    acquire: async (args) => {
      pool.calls.push(['acquire', args]);
      return {
        leaseId: '11111111-1111-4111-8111-111111111111',
        leaseToken: 'lease-secret-registration',
        profile: 'tk5',
        launcherProfile: 5,
        renewAfterSeconds: 60,
        expiresAt: null,
      };
    },
  });
  let sends = 0;
  const inbox = noTerminalInbox({
    sendWake: async () => {
      sends += 1;
      return { ok: true };
    },
  });
  const { supervisor, sessionState } = makeSupervisor({
    inbox,
    pool,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 60_000,
    readinessPollMs: 1_000,
    registrationGraceMs: 30_000,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.via, 'launched');
  assert.equal(result.handle, 'term-new');
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.equal(pool.calls.filter((c) => c[0] === 'fail').length, 0);
  assert.equal(creates, 1);
  assert.equal(sends, 1);
  assert.equal(psCalls, 5);
  assert.equal(sessionState.rotationsInWindow(900_000, nowMs).length, 1);
});

test('registration grace expiry: never-registered handle becomes exited only after grace bound', async () => {
  let nowMs = 8_000_000;
  const pool = fakePool();
  const launcher = fakeLauncher({
    terminalStatus: async () => 'absent',
    listHandles: async () => [],
  });
  const { supervisor, logs } = makeSupervisor({
    pool,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 60_000,
    readinessPollMs: 5_000,
    registrationGraceMs: 30_000,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(result, { ok: false, code: 'terminal_exited' });
  assert.ok(nowMs - 8_000_000 >= 30_000);
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.ok(
    pool.calls.some(
      (c) => c[0] === 'fail' && c[1].failureCode === 'terminal_exited_early',
    ),
  );
  assert.ok(logs.some((l) => l.code === 'terminal_exited_before_ready'));
});

test('registration grace expiry does not rotate while scoped terminal list proves handle is live', async () => {
  let nowMs = 8_500_000;
  let status = 'absent';
  let sends = 0;
  const pool = fakePool();
  const launcher = fakeLauncher({
    terminalStatus: async () => status,
    listHandles: async () => ['term-1'],
  });
  const inbox = noTerminalInbox({
    sendWake: async () => {
      sends += 1;
      return { ok: true };
    },
  });
  const { supervisor } = makeSupervisor({
    inbox,
    pool,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 35_000,
    readinessPollMs: 5_000,
    registrationGraceMs: 30_000,
  });

  const first = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(first, {
    ok: false,
    code: 'terminal_not_ready',
    pending: true,
    handle: 'term-1',
  });
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.equal(pool.calls.filter((c) => c[0] === 'fail').length, 0);
  assert.equal(launcher.calls.length, 1);
  assert.equal(sends, 0);

  status = 'ready';
  const second = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.equal(second.ok, true);
  assert.equal(second.handle, 'term-1');
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
  assert.equal(launcher.calls.length, 1);
  assert.equal(sends, 1);
});

test('seen-then-absent is exited immediately, no grace wait', async () => {
  let nowMs = 9_000_000;
  const statuses = ['blocked', 'absent'];
  const pool = fakePool();
  const launcher = fakeLauncher({
    terminalStatus: async () => statuses.shift() ?? 'absent',
    listHandles: async () => [],
  });
  const { supervisor } = makeSupervisor({
    pool,
    launcher,
    now: () => nowMs,
    sleep: async (ms) => {
      nowMs += ms;
    },
    readinessTimeoutMs: 60_000,
    readinessPollMs: 1_000,
    registrationGraceMs: 30_000,
  });
  const result = await supervisor.ensureWakeTarget({ text: TEXT });
  assert.deepEqual(result, { ok: false, code: 'terminal_exited' });
  assert.ok(nowMs - 9_000_000 < 30_000);
  assert.equal(pool.calls.filter((c) => c[0] === 'acquire').length, 1);
});
