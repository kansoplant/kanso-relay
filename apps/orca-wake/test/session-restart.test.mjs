import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { createCoordinatorHandoff } from '../src/coordinator-handoff.mjs';
import { coordinatorCommand } from '../src/coordinator-checkpoint.mjs';
import { atomicJson, pathsFor, readJson } from '../src/coordinator-store.mjs';
import { runTick } from '../src/watcher.mjs';

const recipient = 'synthetic-coordinator', head = 'a'.repeat(40), text = 'SIMULATED_WAKE_IDS';
function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'session-restart-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const paths = pathsFor(workspace), sessionPath = join(workspace, 'session.json');
  let clock = 1000, launches = 0, acquires = 0, handles = [], listError = false;
  let profile = { status: 'available' }, poolError = null, renewError = null, releaseError = false;
  let target = null, observedHead = head, identityError = null, profileHook = async () => {};
  let acquireHook = async () => {}, status = 'ready';
  let launchError = false, activateError = false, acquireError = false;
  let trackExpiry = false, serverExpiry = 0;
  const sent = [], calls = [], logs = [];
  const now = () => clock;
  const identity = () => { if (identityError) throw Object.assign(Error(), { code: identityError });
    return { head: observedHead, branch: 'main' }; };
  const inbox = { resolveTarget: async () => {
    if (target) return { handle: target };
    throw Object.assign(Error(), { code: 'no_terminal' });
  }, sendWake: async args => { sent.push(args); return { ok: true }; } };
  const launcher = {
    launch: async () => { const handle = 'term-' + ++launches; handles.push(handle);
      if (launchError) throw Error('uncertain receipt'); return { handle }; },
    terminalStatus: async h => handles.includes(h) ? status : 'exited',
    listHandles: async () => { if (listError) throw Error('unavailable'); return handles; },
  };
  const pool = {
    health: async () => { calls.push('health'); return { ok: true }; },
    acquire: async () => { acquires++; calls.push('acquire'); await acquireHook();
      if (acquireError) throw Object.assign(Error(), { code: typeof acquireError === 'string' ? acquireError : 'pool_unreachable' });
      profile = { status: 'in_use', leaseId: 'lease-' + acquires, leasePhase: 'active' };
      serverExpiry = clock + 120000;
      return { leaseId: profile.leaseId, profile: 'tk3', launcherProfile: 3,
        leaseToken: 'simulated-in-memory', expiresAt: new Date(clock + 120000).toISOString(), renewAfterSeconds: 60 }; },
    activate: async () => { calls.push('activate'); if (activateError) throw Error('uncertain activation'); return {}; },
    refresh: async () => ({}),
    profile: async () => { calls.push('profile'); await profileHook();
      if (trackExpiry && clock > serverExpiry) profile = { status: 'available' };
      if (poolError) throw Object.assign(Error(), { code: poolError }); return profile; },
    renew: async () => { calls.push('renew'); if (renewError) throw Object.assign(Error(), { code: renewError });
      serverExpiry = clock + 120000;
      return { expiresAt: new Date(clock + 120000).toISOString() }; },
    release: async () => { calls.push('release'); if (releaseError) throw Object.assign(Error(), { code: 'pool_conflict' });
      profile = { status: 'available' }; return {}; },
    fail: async () => { profile = { status: 'available' }; return {}; },
  };
  const handoff = createCoordinatorHandoff({ workspace, recipient, inbox, launcher, identity, now });
  const make = () => createSessionSupervisor({ workspacePath: workspace, recipientHandle: recipient,
    inbox, launcher, pool, handoff, autoLaunchEnabled: true, now,
    sessionState: createSessionState({ statePath: sessionPath }), log: e => logs.push(e),
    getWatcherHealthSnapshot: () => ({ alive: true }),
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} } });
  const supervisor = make();
  const wake = (s = supervisor) => s.ensureWakeTarget({ recipientHandle: recipient, text, entryId: 'entry-1' });
  const state = () => readJson(paths.state);
  const cmd = (terminal, command, extra = {}) => coordinatorCommand({ workspace, recipient, terminal,
    command, identity, now, ...extra });
  const resume = async () => cmd(state().handle, 'resume', { epoch: state().epoch, verifiedHead: head });
  async function checkpoint() {
    const file = '.local/orca-checkpoints/task.md';
    mkdirSync(join(workspace, '.local/orca-checkpoints'), { recursive: true });
    writeFileSync(join(workspace, file), '# Simulated checkpoint\nNext: verify evidence.\n');
    await cmd(state().handle, 'checkpoint', { file });
  }
  async function activate() {
    assert.equal((await wake()).code, 'handoff_pending'); await resume();
    assert.equal((await wake()).ok, true); await checkpoint();
  }
  return { workspace, paths, sessionPath, pool, handoff, supervisor, make, wake, state, resume, activate,
    sent, calls, logs, now, checkpoint,
    counts: () => ({ acquires, launches }),
    expire: () => { clock += 160001; profile = { status: 'available' }; },
    advance: ms => { clock += ms; }, setHandles: v => { handles = v; },
    setProfile: v => { profile = v; }, setPoolError: v => { poolError = v; },
    setRenewError: v => { renewError = v; }, setReleaseError: v => { releaseError = v; },
    setListError: v => { listError = v; }, setTarget: v => { target = v; },
    setHead: v => { observedHead = v; }, setIdentityError: v => { identityError = v; },
    setProfileHook: v => { profileHook = v; }, setAcquireHook: v => { acquireHook = v; },
    setStatus: v => { status = v; },
    setLaunchError: v => { launchError = v; }, setActivateError: v => { activateError = v; },
    setAcquireError: v => { acquireError = v; },
    trackExpiry: () => { trackExpiry = true; },
  };
}

test('restart + dead active reader fences, waits 330s, pins checkpoint and requires replacement resume', async t => {
  const f = fixture(t); await f.activate();
  const oldEpoch = f.state().epoch, workSent = f.sent.filter(s => s.text === text).length;
  f.setHandles([]); f.expire(); f.setTarget('term-unrelated');
  const restarted = f.make();
  assert.equal((await f.wake(restarted)).code, 'predecessor_absence_grace');
  assert.equal(f.state().phase, 'fenced'); assert.notEqual(f.state().epoch, oldEpoch);
  assert.equal(f.state().previous.handle, 'term-1'); assert.equal(f.counts().acquires, 1);
  f.advance(329999);
  assert.equal((await f.wake(restarted)).code, 'predecessor_absence_grace');
  f.advance(1);
  assert.equal((await f.wake(restarted)).code, 'handoff_pending');
  assert.deepEqual(f.counts(), { acquires: 2, launches: 2 });
  assert.equal(f.sent.filter(s => s.text === text).length, workSent);
  assert.equal(f.state().retirementMode, 'confirmed_absent');
  await f.resume(); assert.equal((await f.wake(restarted)).ok, true);
  assert.equal(f.sent.at(-1).handle, 'term-2');
});

test('watcher-only restart preserves a live active reader instead of adopting or duplicating it', async t => {
  const f = fixture(t); await f.activate(); f.expire();
  const before = f.state(), sent = f.sent.length;
  assert.equal((await f.wake(f.make())).code, 'orphan_terminal_live');
  assert.deepEqual(f.state(), before); assert.equal(f.sent.length, sent);
  assert.deepEqual(f.counts(), { acquires: 1, launches: 1 });
});

test('unexpired orphan waits without a Pool mutation or fencing', async t => {
  const f = fixture(t); await f.activate(); f.setHandles([]);
  const before = f.state(), calls = f.calls.length;
  assert.equal((await f.wake(f.make())).code, 'reconcile_required');
  assert.deepEqual(f.state(), before); assert.equal(f.calls.length, calls);
});

for (const [profile, expected] of [
  [{ status: 'in_use', leaseId: 'lease-1', leasePhase: 'active' }, 'orphan_lease_live'],
  [{ status: 'in_use', leaseId: 'other-lease', leasePhase: 'active' }, 'orphan_lease_conflict'],
  [{ status: 'available', leaseId: 'other-lease' }, 'orphan_lease_conflict'],
  [{ status: 'unknown' }, 'orphan_lease_unknown'],
  [null, 'orphan_lease_unknown'],
]) {
  test('orphan Pool inspection blocks ' + expected + ' without trusting disk expiry', async t => {
    const f = fixture(t); await f.activate(); f.setHandles([]); f.expire(); f.setProfile(profile);
    const before = f.state();
    assert.equal((await f.wake(f.make())).code, expected);
    assert.deepEqual(f.state(), before); assert.equal(f.counts().acquires, 1);
  });
}

test('Pool outage recovers on a later tick without clearing the session', async t => {
  const f = fixture(t); await f.activate(); f.setHandles([]); f.expire();
  f.setPoolError('pool_unreachable'); const restarted = f.make();
  assert.equal((await f.wake(restarted)).code, 'pool_unreachable');
  assert.equal(readJson(f.sessionPath).session.terminalRef, 'term-1');
  f.setPoolError(null);
  assert.equal((await f.wake(restarted)).code, 'predecessor_absence_grace');
});

for (const [condition, expected] of [
  ['missing', 'checkpoint_missing'], ['stale', 'checkpoint_stale'],
  ['changed', 'checkpoint_changed'], ['head', 'checkpoint_head_mismatch'],
  ['terminal', 'checkpoint_terminal_mismatch'], ['epoch', 'checkpoint_terminal_mismatch'],
  ['dirty', 'coordinator_worktree_dirty'], ['branch', 'coordinator_branch_not_main'],
]) {
  test('dead active restart refuses ' + condition + ' evidence before fencing', async t => {
    const f = fixture(t); await f.activate(); f.setHandles([]); f.expire();
    const index = readJson(f.paths.index);
    if (condition === 'missing') rmSync(f.paths.index);
    if (condition === 'stale') f.advance(1800001);
    if (condition === 'changed') writeFileSync(join(f.workspace, index.path), 'Changed simulated evidence');
    if (condition === 'head') f.setHead('b'.repeat(40));
    if (condition === 'terminal') atomicJson(f.paths.index, { ...index, terminal: 'term-other' });
    if (condition === 'epoch') atomicJson(f.paths.index, { ...index, epoch: '22222222-2222-4222-8222-222222222222' });
    if (condition === 'dirty') f.setIdentityError('coordinator_worktree_dirty');
    if (condition === 'branch') f.setIdentityError('coordinator_branch_not_main');
    assert.equal((await f.wake(f.make())).code, expected);
    assert.equal(f.state().phase, 'active'); assert.equal(f.counts().acquires, 1);
  });
}

for (const issue of ['missing_session', 'wrong_terminal', 'uncertain_claim', 'corrupt_state', 'crashed_lock', 'unknown_liveness']) {
  test('restart fails closed for ' + issue, async t => {
    const f = fixture(t); await f.activate(); f.setHandles([]); f.expire();
    let expected;
    if (issue === 'missing_session') { rmSync(f.sessionPath); expected = 'coordinator_session_missing'; }
    if (issue === 'wrong_terminal') { const saved = readJson(f.sessionPath);
      atomicJson(f.sessionPath, { ...saved, session: { ...saved.session, terminalRef: 'term-other' } });
      expected = 'handoff_terminal_mismatch'; }
    if (issue === 'uncertain_claim') { atomicJson(f.paths.state, { ...f.state(), recoveryRequired: true });
      expected = 'coordinator_recovery_required'; }
    if (issue === 'corrupt_state') { writeFileSync(f.paths.state, '{bad'); expected = 'coordinator_state_invalid'; }
    if (issue === 'crashed_lock') { writeFileSync(f.paths.lock, '{}'); expected = 'coordinator_busy'; }
    if (issue === 'unknown_liveness') { f.setListError(true); expected = 'predecessor_liveness_unknown'; }
    assert.equal((await f.wake(f.make())).code, expected);
    assert.deepEqual(f.counts(), { acquires: 1, launches: 1 });
  });
}

test('exit detection and retirement advance even when renewal conflicts', async t => {
  const f = fixture(t); await f.activate(); f.setHandles([]); f.setRenewError('pool_conflict');
  assert.equal((await f.supervisor.renewOnce()).code, 'predecessor_absence_grace');
  assert.ok(f.calls.includes('renew')); assert.equal(f.state().phase, 'fenced');
  f.advance(330000); f.setReleaseError(true); f.setProfile({ status: 'available' });
  assert.equal((await f.supervisor.renewOnce()).code, 'terminal_exited');
  assert.equal(readJson(f.sessionPath).session, null);
  assert.equal((await f.wake()).code, 'handoff_pending');
});

test('failed release preserves session and blocks replacement until Pool confirms expiry', async t => {
  const f = fixture(t); await f.activate(); f.setHandles([]);
  await f.supervisor.renewOnce(); f.advance(330000); f.setReleaseError(true);
  assert.equal((await f.supervisor.renewOnce()).code, 'pool_release_unconfirmed');
  assert.equal(readJson(f.sessionPath).session.terminalRef, 'term-1');
  assert.equal(f.counts().acquires, 1);
  f.setReleaseError(false);
  assert.equal((await f.supervisor.renewOnce()).code, 'terminal_exited');
});

test('persistent release failure stops renewal after retirement and replacement resumes after confirmed expiry', async t => {
  const f = fixture(t); await f.activate(); f.trackExpiry(); f.setHandles([]);
  const renewCount = () => f.calls.filter(call => call === 'renew').length;
  // Renew while the 330-second retirement grace is still pending.
  for (let step = 0; step <= 5; step++) {
    if (step) f.advance(60000);
    assert.equal((await f.supervisor.renewOnce()).code, 'predecessor_absence_grace');
    assert.equal(renewCount(), step + 1);
  }
  f.advance(30000); f.setReleaseError(true);
  const expiry = readJson(f.sessionPath).session.expiresAt, renews = renewCount();
  assert.equal((await f.supervisor.renewOnce()).code, 'pool_release_unconfirmed');
  assert.equal(f.state().retirementReady, true);
  assert.equal(renewCount(), renews, 'retired dead lease must not be renewed before release');
  assert.equal(readJson(f.sessionPath).session.expiresAt, expiry);
  assert.equal(f.counts().launches, 1);

  f.setListError(true); // Later unknown liveness cannot revive a retired lease.
  f.advance(expiry + 30000 - f.now());
  assert.equal((await f.supervisor.renewOnce()).code, 'pool_release_unconfirmed');
  assert.equal(readJson(f.sessionPath).session.expiresAt, expiry);
  f.advance(1); f.setPoolError('pool_unreachable');
  assert.equal((await f.supervisor.renewOnce()).code, 'pool_release_unconfirmed');
  assert.equal(f.counts().launches, 1, 'elapsed TTL cannot substitute for Pool evidence');
  f.setPoolError(null);
  assert.equal((await f.supervisor.renewOnce()).code, 'terminal_exited');
  assert.equal(renewCount(), renews);
  assert.equal(f.calls.filter(call => call === 'release').length, 4);
  assert.equal(readJson(f.sessionPath).session, null);

  // release still fails; fake Pool settles itself by its actual last TTL.
  f.setListError(false);
  assert.equal((await f.wake()).code, 'handoff_pending');
  assert.deepEqual(f.counts(), { acquires: 2, launches: 2 });
  const workBeforeResume = f.sent.filter(s => s.text === text).length;
  await f.resume(); assert.equal((await f.wake()).ok, true);
  assert.equal(f.sent.filter(s => s.text === text).length, workBeforeResume + 1);
  assert.equal(f.sent.at(-1).handle, 'term-2');
});

test('shutdown retains nonsecret ownership evidence even when release fails', async t => {
  const f = fixture(t); await f.activate(); f.setReleaseError(true);
  assert.deepEqual(await f.supervisor.shutdown(), { released: false });
  const saved = readFileSync(f.sessionPath, 'utf8');
  assert.equal(JSON.parse(saved).session.terminalRef, 'term-1');
  assert.ok(!saved.includes('simulated-in-memory'));
  assert.equal((await f.wake()).code, 'supervisor_stopping');
});

test('renewal and delivery are serialized across asynchronous Pool observations', async t => {
  const f = fixture(t); await f.activate();
  let release, entered, observations = 0;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.setProfileHook(async () => { observations++; entered(); await wait; });
  const waking = f.wake(); await started;
  const renewing = f.supervisor.renewOnce();
  await Promise.resolve(); assert.equal(observations, 1);
  release(); assert.equal((await waking).ok, true); assert.equal((await renewing).ok, true);
  assert.equal(observations, 2);
});

test('two supervisors cannot acquire or create concurrently in one workspace', async t => {
  const f = fixture(t); let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.setAcquireHook(async () => { entered(); await wait; });
  const first = f.wake(); await started;
  assert.equal((await f.wake(f.make())).code, 'launch_reconcile_required');
  assert.deepEqual(f.counts(), { acquires: 1, launches: 0 });
  release(); assert.equal((await first).code, 'handoff_pending');
  assert.deepEqual(f.counts(), { acquires: 1, launches: 1 });
});

test('a crashed launch admission lock is retained and reported instead of starting another account', async t => {
  const f = fixture(t); mkdirSync(f.paths.base, { recursive: true });
  const lock = join(f.paths.base, 'launch.lock'); writeFileSync(lock, '{"pid":1}');
  assert.equal((await f.wake()).code, 'launch_reconcile_required');
  assert.deepEqual(f.counts(), { acquires: 0, launches: 0 }); assert.equal(readFileSync(lock, 'utf8'), '{"pid":1}');
});

for (const stage of ['acquire', 'create', 'activate']) {
  test('uncertain ' + stage + ' result blocks subsequent launch attempts and survives watcher restart', async t => {
    const f = fixture(t);
    if (stage === 'acquire') f.setAcquireError(true);
    if (stage === 'create') f.setLaunchError(true);
    if (stage === 'activate') f.setActivateError(true);
    assert.equal((await f.wake()).ok, false);
    const before = f.counts();
    assert.equal((await f.wake()).code, 'launch_reconcile_required');
    assert.equal((await f.wake(f.make())).code, 'launch_reconcile_required');
    assert.deepEqual(f.counts(), before);
    const journal = readFileSync(join(f.paths.base, 'launch-attempt.json'), 'utf8');
    const receipt = JSON.parse(journal);
    assert.equal(typeof receipt.requestId, 'string');
    assert.equal(receipt.stage, { acquire: 'acquiring', create: 'acquired', activate: 'created' }[stage]);
    if (stage !== 'acquire') assert.equal(receipt.leaseId, 'lease-1');
    assert.ok(!journal.includes('simulated-in-memory'));
  });
}

test('corrupt session is retained across restarts and cannot be mistaken for first initialization', async t => {
  const f = fixture(t); writeFileSync(f.sessionPath, '{bad');
  for (let n = 0; n < 2; n++) {
    assert.equal((await f.wake(f.make())).code, 'session_state_invalid');
    assert.equal(readFileSync(f.sessionPath, 'utf8'), '{bad');
  }
  assert.deepEqual(f.counts(), { acquires: 0, launches: 0 });
});

test('definite no-eligible rejection keeps backoff and can retry without an uncertainty stop', async t => {
  const f = fixture(t); f.setAcquireError('no_eligible_profile');
  assert.equal((await f.wake()).code, 'no_eligible_profile');
  assert.equal((await f.wake()).code, 'pool_backoff');
  f.setAcquireError(false); f.advance(5000);
  assert.equal((await f.wake()).code, 'handoff_pending');
  assert.deepEqual(f.counts(), { acquires: 2, launches: 1 });
});

test('an incomplete launch journal blocks retry even without a separate uncertainty marker', async t => {
  const f = fixture(t); mkdirSync(f.paths.base, { recursive: true });
  atomicJson(join(f.paths.base, 'launch-attempt.json'), { version: 1, stage: 'acquiring', requestId: 'simulated-request' });
  assert.equal((await f.wake()).code, 'launch_reconcile_required');
  assert.deepEqual(f.counts(), { acquires: 0, launches: 0 });
});

test('wake logs preserve bounded recovery reasons and never log arbitrary error details', async () => {
  const logs = [];
  for (const result of [{ ok: false, code: 'handoff_reconcile_required', action: 'operator_reconciliation' },
    { ok: false, code: 'arbitrary-sensitive-value', action: 'arbitrary-sensitive-value' }]) {
    await runTick({ probe: async () => ({ entries: [{ entryId: 'simulated-entry' }] }),
      inbox: {}, registry: { shouldWake: () => true, recordWake: () => assert.fail('failed wake recorded') },
      ensureTarget: async () => result, log: e => logs.push(e) });
  }
  assert.equal(logs[0].code, 'handoff_reconcile_required');
  assert.equal(logs[0].action, 'operator_reconciliation'); assert.equal(logs[1].code, 'wake_unavailable');
  assert.ok(!JSON.stringify(logs).includes('arbitrary-sensitive-value'));
});
