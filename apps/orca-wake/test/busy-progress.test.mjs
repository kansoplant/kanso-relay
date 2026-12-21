import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHealthSnapshotProvider, createHeldDeliveryStateMachine, evaluatePreDeliveryHealth } from '../src/health-gate.mjs';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';

const GRACE = 300_000;
const terminal = { handle: 'term-test', workspaceExact: true, profileKnown: true,
  adapterManaged: true, profileStatusSource: 'pool', status: 'ready', quotaStatus: 'available' };

test('busy pending work cannot time out, but quota and blocked checks still win', () => {
  const input = { watcherHealth: { alive: true }, now: GRACE * 4,
    terminal: { ...terminal, status: 'started', lastWakeAt: 0, idleSince: 0 } };
  assert.equal(evaluatePreDeliveryHealth(input).code, 'healthy');
  assert.equal(evaluatePreDeliveryHealth({ ...input,
    terminal: { ...input.terminal, quotaStatus: 'quota_exhausted' } }).code, 'terminal_quota_exhausted');
  assert.equal(evaluatePreDeliveryHealth({ ...input,
    terminal: { ...input.terminal, status: 'blocked' } }).code, 'terminal_action_required');
  assert.equal(evaluatePreDeliveryHealth({ ...input,
    terminal: { ...input.terminal, quotaStatus: 'unknown' } }).healthy, false);
  assert.equal(evaluatePreDeliveryHealth({ ...input,
    terminal: { ...input.terminal, status: 'unknown' } }).healthy, false);
});

test('idle timer requires evidence, and starts after busy rather than old mail', async () => {
  let at = 1_000_000;
  let status = 'started';
  const provider = createHealthSnapshotProvider({ now: () => at,
    getWatcherHealthSnapshot: () => ({ alive: true }), readStatus: async () => status,
    inspectQuota: async () => ({ status: 'available', source: 'pool' }) });
  const input = { ...terminal, lastWakeAt: at - GRACE * 3 };
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  at += GRACE * 4;
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  status = 'ready';
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  at += GRACE;
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  at += 1;
  assert.equal((await provider.evaluate(input)).code, 'terminal_no_progress');
  assert.equal(evaluatePreDeliveryHealth({ watcherHealth: { alive: true },
    terminal: { ...terminal, lastWakeAt: 0 }, now: at }).code, 'healthy');
});

test('unknown observations and a different handle cannot inherit an idle interval', async () => {
  let at = 1_000_000;
  let status = 'ready';
  const provider = createHealthSnapshotProvider({ now: () => at,
    getWatcherHealthSnapshot: () => ({ alive: true }), readStatus: async () => status,
    inspectQuota: async () => ({ status: 'available', source: 'pool' }) });
  const input = { ...terminal, lastWakeAt: 0 };
  await provider.evaluate(input);
  at += GRACE;
  status = 'unknown';
  assert.equal((await provider.evaluate(input)).healthy, false);
  at += GRACE;
  status = 'ready';
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  at += GRACE + 1;
  assert.equal((await provider.evaluate(input)).code, 'terminal_no_progress');
  assert.equal((await provider.evaluate({ ...input, handle: 'other-terminal' })).code, 'healthy');
  status = 'started';
  assert.equal((await provider.evaluate(input)).code, 'healthy');
  status = 'ready';
  assert.equal((await provider.evaluate(input)).code, 'healthy');
});

function supervisorFixture(t, { holdWake = false, bootstrapPending = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'watcher-busy-progress-'));
  let at = 1_000_000;
  let status = 'ready';
  let quota = 'available';
  let hold = holdWake;
  let handle = null;
  const sent = [];
  const retired = [];
  const logs = [];
  const sessionState = createSessionState({ statePath: join(dir, 'session.json'), now: () => at });
  const supervisor = createSessionSupervisor({ now: () => at, sessionState,
    autoLaunchEnabled: true, recipientHandle: 'test-agent', workspacePath: '/test-workspace',
    getWatcherHealthSnapshot: () => ({ alive: true }), log: (entry) => logs.push(entry),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout: () => {} },
    pool: {
      health: async () => ({ ok: true }), refresh: async () => ({ ok: true }),
      acquire: async () => ({ leaseId: 'simulated-lease', leaseToken: 'simulated-token',
        profile: 'tk3', launcherProfile: 3, renewAfterSeconds: 60 }),
      activate: async () => ({ ok: true }), profile: async () => ({ status: quota }),
      renew: async () => ({ renewAfterSeconds: 60 }), release: async () => ({ ok: true }),
    },
    launcher: { launch: async () => ({ handle: (handle = 'term-agent') }),
      terminalStatus: async () => status, listHandles: async () => handle ? [handle] : [] },
    handoff: {
      prepare: async ({ previousHandle, reason }) => {
        if (!previousHandle) return { ok: true };
        retired.push({ previousHandle, reason });
        return { ok: false, code: 'coordinator_handoff_required' };
      },
      bind: async () => {}, ensure: async () => bootstrapPending ? { ok: false, code: 'coordinator_bootstrap_required' } : { ok: true },
      recoverBootstrap: async () => { throw new Error('unhealthy bootstrap must reach health guard first'); },
      activeGeneration: () => 'simulated-epoch', deliveryGate: () => null,
    },
    inbox: {
      resolveTarget: async () => { throw Object.assign(new Error('none'), { code: 'no_terminal' }); },
      sendWake: async (wake) => { sent.push(wake); return hold ? { ok: false, held: true } : { ok: true }; },
    },
  });
  const wake = (entryId = 'entry-1') => supervisor.ensureWakeTarget({ recipientHandle: 'test-agent',
    text: 'simulated IDs-only wake', entryId, messageId: `message-${entryId}` });
  t.after(async () => {
    try { await supervisor.shutdown(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return { wake, sent, retired, logs, hold: (next) => { hold = next; }, quota: (next) => { quota = next; }, leaseStatus: () => supervisor.status(), advance: (ms) => { at += ms; }, status: (next) => { status = next; } };
}

test('long review or idle wait keeps its terminal and pending mail triggers a reminder', async (t) => {
  const h = supervisorFixture(t);
  assert.equal((await h.wake()).via, 'launched');
  h.status('started');
  h.advance(GRACE * 4);
  assert.equal((await h.wake()).ok, true);
  assert.equal((await h.wake('entry-2')).ok, true);
  assert.equal(h.retired.length, 0);
  assert.ok(h.sent.every((wake) => wake.handle === 'term-agent'));
  h.status('ready');
  assert.equal((await h.wake()).ok, true);
  h.advance(120_000);
  assert.equal((await h.wake()).ok, true);
  h.advance(180_001);
  assert.equal((await h.wake()).ok, true);
  assert.equal(h.retired.length, 0);
  assert.equal(h.leaseStatus().activeHandle, 'term-agent');
  assert.ok(h.logs.some((entry) => entry.code === 'terminal_no_progress' && entry.action === 'notify_existing'));
  assert.ok(h.sent.every((wake) => wake.handle === 'term-agent'));
});


test('held mail only raises attention once and is never resent or retired for age', () => {
  let at = 0;
  const held = createHeldDeliveryStateMachine({ now: () => at });
  held.record({ handle: 'term-held', key: 'entry-held' });
  at = GRACE + 1;
  assert.equal(held.check({ key: 'entry-held', status: 'unknown' }).attention, true);
  assert.equal(held.check({ key: 'entry-held', status: 'unknown' }).attention, undefined);
  assert.equal(held.current().handle, 'term-held');
  assert.equal(held.check({ key: 'entry-held', status: 'started' }).action, 'delivered');
});

test('launched held mail survives a long external wait without releasing its lease', async (t) => {
  const h = supervisorFixture(t, { holdWake: true });
  assert.equal((await h.wake()).pending, true);
  h.status('unknown');
  h.advance(1_800_000);
  assert.equal((await h.wake()).pending, true);
  assert.equal(h.leaseStatus().activeHandle, 'term-agent');
  assert.equal(h.retired.length, 0);
  assert.equal(h.sent.length, 1);
  h.status('started');
  assert.equal((await h.wake()).ok, true);
  assert.equal(h.sent.length, 1);
});

test('held-mail retention does not suppress explicit quota evidence', async (t) => {
  for (const [status, reason] of [['quota_exhausted', 'terminal_quota_exhausted']]) {
    const h = supervisorFixture(t, { holdWake: true });
    await h.wake();
    h.status(status);
    assert.equal((await h.wake()).code, 'coordinator_handoff_required');
    assert.deepEqual(h.retired, [{ previousHandle: 'term-agent', reason }]);
  }
});


for (const route of ['pending', 'held', 'pending-bootstrap']) {
  for (const failure of ['blocked', 'auth_required']) {
    test(route + ' delivery enters guarded handoff for ' + failure, async (t) => {
      const h = supervisorFixture(t, { holdWake: route === 'pending', bootstrapPending: route === 'pending-bootstrap' });
      await h.wake();
      const entry = route === 'held' ? 'entry-2' : 'entry-1';
      if (route === 'held') { h.hold(true); await h.wake(entry); }
      if (route === 'pending-bootstrap') h.advance(1_800_000);
      const sentBefore = h.sent.length;
      if (failure === 'blocked') h.status('blocked');
      else h.quota('auth_required');
      assert.equal((await h.wake(entry)).code, 'coordinator_handoff_required');
      assert.deepEqual(h.retired, [{ previousHandle: 'term-agent',
        reason: failure === 'blocked' ? 'terminal_action_required' : 'terminal_quota_exhausted' }]);
      assert.equal(h.sent.length, sentBefore);
      assert.equal(h.leaseStatus().activeHandle, 'term-agent');
    });
  }
}
