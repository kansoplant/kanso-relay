import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorHandoff } from '../src/coordinator-handoff.mjs';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { coordinatorCommand } from '../src/coordinator-checkpoint.mjs';
import { atomicJson, pathsFor, readJson } from '../src/coordinator-store.mjs';

const recipient = 'codex-coordinator-ks-relay', head = 'a'.repeat(40), text = 'RELAY_IDS_ONLY';
function fixture({ autoLaunchEnabled = true } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'coordinator-rework-')), paths = pathsFor(workspace);
  let clock = 1000, launches = 0, target = null, handles = [], held = false, status = 'ready', observedHead = head;
  let statusHook = () => {}, listError = false;
  const sent = [], failed = [];
  const identity = () => ({ head: observedHead, branch: 'main' });
  const launcher = {
    launch: async () => { const handle = 'term-' + ++launches; handles.push(handle); return { handle }; },
    terminalStatus: async () => { statusHook(); return status; },
    listHandles: async () => { if (listError) throw Error('unavailable'); return handles; },
  };
  const inbox = {
    resolveTarget: async () => { if (target) return { handle: target }; throw Object.assign(Error(), { code: 'no_terminal' }); },
    sendWake: async args => { sent.push(args); return held && args.text === text ? { held: true } : { ok: true }; },
  };
  const pool = {
    health: async () => ({ ok: true }),
    acquire: async () => ({ leaseId: 'lease-' + launches, leaseToken: 'synthetic-memory-only', profile: 'tk3',
      launcherProfile: 3, renewAfterSeconds: 60 }),
    activate: async () => ({}), renew: async () => ({}), release: async () => ({}),
    fail: async args => { failed.push(args.failureCode); },
    refresh: async () => ({}), profile: async () => ({ status: 'available' }),
  };
  const handoff = createCoordinatorHandoff({ workspace, recipient, inbox, launcher, identity, now: () => clock });
  const sessionState = createSessionState({ statePath: join(workspace, 'session.json') });
  const options = { workspacePath: workspace, recipientHandle: recipient, inbox, launcher, pool,
    handoff, sessionState, autoLaunchEnabled, now: () => clock, pendingDeliveryTimeoutMs: 100,
    knownTerminals: { 'term-legacy': 'tk3' }, getWatcherHealthSnapshot: () => ({ alive: true, code: 'alive' }),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } };
  const supervisor = createSessionSupervisor(options);
  const wake = (s = supervisor) => s.ensureWakeTarget({ text, entryId: 'entry-1', recipientHandle: recipient });
  const state = () => readJson(paths.state);
  const change = delta => atomicJson(paths.state, { ...state(), ...delta });
  const resume = (terminal = state().handle, epoch = state().epoch) => coordinatorCommand({
    workspace, recipient, terminal, command: 'resume', epoch, verifiedHead: head, identity, now: () => clock });
  async function activate() { assert.equal((await wake()).code, 'handoff_pending'); await resume(); return wake(); }
  return { workspace, paths, state, change, handoff, supervisor, options, sessionState, wake, resume, activate, sent, failed,
    launches: () => launches, advance: ms => { clock += ms; }, setHeld: v => { held = v; },
    setTarget: v => { target = v; }, setHandles: v => { handles = v; }, setStatus: v => { status = v; },
    setHead: v => { observedHead = v; }, setListError: v => { listError = v; }, setStatusHook: fn => { statusHook = fn; } };
}

for (const phase of ['fenced', 'bootstrapping', 'active']) {
  test('auto-launch off gates registered legacy target against ' + phase + ' generation', async () => {
    const f = fixture({ autoLaunchEnabled: false }); f.setTarget('term-legacy');
    atomicJson(f.paths.state, { version: 1, workspace: f.paths.root, recipient,
      epoch: '11111111-1111-4111-8111-111111111111', phase,
      handle: phase === 'active' ? 'term-other' : 'term-legacy' });
    assert.equal((await f.wake()).code, 'coordinator_handoff_required');
    assert.equal(f.sent.length, 0); assert.equal(f.launches(), 0);
  });
}
test('auto-launch off rejects missing/corrupt state and still applies legacy health gate to active handle', async () => {
  const f = fixture({ autoLaunchEnabled: false }); f.setTarget('term-legacy');
  assert.equal((await f.wake()).code, 'coordinator_handoff_required');
  atomicJson(f.paths.state, {});
  writeFileSync(f.paths.state, '{bad');
  assert.equal((await f.wake()).code, 'coordinator_state_invalid');
  atomicJson(f.paths.state, { version: 1, workspace: f.paths.root, recipient,
    epoch: '11111111-1111-4111-8111-111111111111', phase: 'active', handle: 'term-legacy' });
  assert.equal((await f.wake()).code, 'terminal_health_unknown');
  assert.equal(f.sent.length, 0); assert.equal(f.launches(), 0);
});

for (const path of ['existing', 'launched']) {
  for (const change of ['phase', 'epoch', 'handle']) {
    test(path + ' held delivery cannot confirm after generation ' + change + ' changes', async () => {
      const f = fixture();
      if (path === 'existing') assert.equal((await f.activate()).ok, true);
      else { await f.wake(); await f.resume(); }
      f.setHeld(true); assert.equal((await f.wake()).code, 'recipient_delivery_held');
      const sent = f.sent.length;
      f.change(change === 'phase' ? { phase: 'fenced' } : change === 'epoch'
        ? { epoch: '22222222-2222-4222-8222-222222222222' } : { handle: 'term-other' });
      assert.equal((await f.wake()).code, 'coordinator_handoff_required');
      assert.equal(f.sent.length, sent); assert.equal(f.launches(), 1);
    });
  }
}
test('held existing delivery rechecks generation after asynchronous terminal observation', async () => {
  const f = fixture(); await f.activate(); f.setHeld(true); await f.wake();
  f.setStatusHook(() => f.change({ phase: 'fenced' }));
  assert.equal((await f.wake()).code, 'coordinator_handoff_required');
});
test('live bootstrap can resume after pending timeout without resend or replacement', async () => {
  const f = fixture(); await f.wake(); const epoch = f.state().epoch;
  f.advance(101); assert.equal((await f.wake()).code, 'handoff_pending');
  assert.equal(f.state().epoch, epoch); assert.equal(f.failed.length, 0); assert.equal(f.sent.length, 1);
  await f.resume(); assert.equal((await f.wake()).ok, true);
  assert.equal(f.launches(), 1); assert.equal(f.sent.filter(s => s.text === text).length, 1);
});
for (const path of ['tick', 'renew', 'restart']) {
  test('confirmed-dead bootstrap recovers via ' + path + ' with new epoch and exact binding', async () => {
    const f = fixture(); await f.wake(); const epoch = f.state().epoch;
    f.setHandles([]); f.setStatus('exited');
    let supervisor = f.supervisor;
    if (path === 'restart') {
      f.advance(160_001); supervisor = createSessionSupervisor(f.options);
    } else if (path === 'renew') assert.equal((await supervisor.renewOnce()).code, 'terminal_exited');
    else assert.equal((await f.wake()).code, 'terminal_exited');
    f.setStatus('ready');
    assert.equal((await f.wake(supervisor)).code, 'handoff_pending');
    assert.notEqual(f.state().epoch, epoch); assert.equal(f.state().handle, 'term-2');
    await assert.rejects(f.resume('term-1', epoch), { code: 'handoff_epoch_mismatch' });
    await assert.rejects(f.resume('term-1'), { code: 'handoff_terminal_mismatch' });
    await f.resume(); assert.equal((await f.wake(supervisor)).ok, true);
    assert.equal(f.launches(), 2); assert.equal(f.sent.filter(s => s.text === text).length, 1);
  });
}
test('expired live bootstrap keeps original binding; unknown liveness and wrong handle fail closed', async () => {
  const f = fixture(); await f.wake(); const epoch = f.state().epoch;
  assert.equal((await f.handoff.recoverBootstrap('term-other')).code, 'handoff_reconcile_required');
  f.setListError(true); assert.equal((await f.handoff.recoverBootstrap('term-1')).ok, false);
  f.setListError(false); f.advance(160_001);
  const restarted = createSessionSupervisor(f.options);
  assert.equal((await f.wake(restarted)).code, 'handoff_pending');
  assert.equal(f.state().epoch, epoch); assert.equal(f.launches(), 1); assert.equal(f.sent.length, 1);
});
test('bootstrap recovery refuses changed HEAD, ambiguous claims, active generations and excess retries', async () => {
  const f = fixture(); await f.wake(); f.setHandles([]); f.setHead('b'.repeat(40));
  assert.equal((await f.handoff.recoverBootstrap('term-1')).code, 'checkpoint_head_mismatch');
  f.setHead(head); f.change({ recoveryRequired: true });
  assert.equal((await f.handoff.recoverBootstrap('term-1')).ok, false);
  f.change({ recoveryRequired: false, phase: 'active' });
  assert.equal((await f.handoff.recoverBootstrap('term-1')).ok, false);
  f.change({ phase: 'bootstrapping', bootstrapRecoveries: 3 });
  assert.equal((await f.handoff.recoverBootstrap('term-1')).code, 'bootstrap_recovery_limit');
});

test('crash after bootstrap binding without Pool record recovers only the confirmed-dead handle', async () => {
  const f = fixture(); await f.wake(); const epoch = f.state().epoch;
  f.sessionState.clearSession(); f.setHandles([]);
  assert.equal((await f.handoff.prepare()).ok, true);
  assert.notEqual(f.state().epoch, epoch); assert.equal(f.state().handle, null);
  assert.equal(f.state().phase, 'fenced');
});
test('dead replacement preserves retired predecessor and rejects changed or stale pinned checkpoint', async () => {
  const f = fixture(); await f.activate();
  const file = '.local/orca-checkpoints/task.md';
  mkdirSync(join(f.workspace, '.local/orca-checkpoints'), { recursive: true });
  writeFileSync(join(f.workspace, file), '# Synthetic evidence\nNext: verify.\n');
  const command = (op, extra = {}) => coordinatorCommand({ workspace: f.workspace, recipient,
    terminal: 'term-1', command: op, identity: () => ({ head, branch: 'main' }), now: () => 1000, ...extra });
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-1', owned: true })).code, 'retirement_required');
  await command('checkpoint', { file });
  await command('retire', { epoch: f.state().epoch, quiescent: true });
  await f.handoff.prepare(); await f.handoff.bind('term-2');
  const original = f.state();
  f.setHandles(['term-1']);
  writeFileSync(join(f.workspace, file), '# Changed evidence');
  assert.equal((await f.handoff.recoverBootstrap('term-2')).code, 'checkpoint_changed');
  writeFileSync(join(f.workspace, file), '# Synthetic evidence\nNext: verify.\n');
  f.advance(900001);
  assert.equal((await f.handoff.recoverBootstrap('term-2')).code, 'checkpoint_stale');
  f.advance(-900001);
  assert.equal((await f.handoff.recoverBootstrap('term-2')).ok, true);
  assert.deepEqual(f.state().previous, original.previous);
  assert.deepEqual(f.state().checkpoint, original.checkpoint);
  assert.equal(f.state().retirementReady, true);
  assert.equal(f.state().retiredCheckpointDigest, original.retiredCheckpointDigest);
});
