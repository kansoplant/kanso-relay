import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinatorHandoff } from '../src/coordinator-handoff.mjs';
import { coordinatorCommand } from '../src/coordinator-checkpoint.mjs';
import { atomicJson, pathsFor, readJson, withCoordinatorLock, withCoordinatorMailbox } from '../src/coordinator-store.mjs';
const recipient = 'codex-coordinator-ks-relay';
const head = 'a'.repeat(40);
function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), 'coordinator-handoff-'));
  const paths = pathsFor(workspace);
  mkdirSync(join(workspace, '.local/orca-checkpoints'), { recursive: true });
  const file = '.local/orca-checkpoints/work.md';
  writeFileSync(join(workspace, file), '# Verified progress\nNext: review the pending diff.\n');
  const identity = () => ({ head, branch: 'main' });
  const sent = [], closed = [];
  let idle = true, listError = false, clock = Date.now(), handles = ['term-new', 'term-old', 'term-legacy'];
  const launcher = { listHandles: async () => { if (listError) throw Error('unavailable'); return handles; },
    closeIdle: async handle => { if (!idle) return false; closed.push(handle); return true; } };
  const handoff = createCoordinatorHandoff({ workspace, recipient, identity,
    inbox: { sendWake: async args => { sent.push(args); return { ok: true }; } }, launcher,
    now: () => clock, deadPredecessorGraceMs: 100 });
  const command = (terminal, op, extra = {}) => coordinatorCommand({
    workspace, recipient, terminal, command: op, identity, now: () => clock, ...extra });
  const receive = terminal => withCoordinatorMailbox({ workspace, recipient,
    env: { ORCA_TERMINAL_HANDLE: terminal } }, async () => 'received');
  return { workspace, paths, file, handoff, sent, closed, command, receive,
    advance: ms => { clock += ms; }, setHandles: value => { handles = value; },
    setIdle: v => { idle = v; }, setListError: value => { listError = value; } };
}
async function initial(f) {
  assert.equal((await f.handoff.prepare()).ok, true);
  const pending = await f.handoff.ensure({ handle: 'term-new' });
  assert.equal(pending.code, 'handoff_pending');
  const state = readJson(f.paths.state);
  await f.command('term-new', 'resume', { epoch: state.epoch, verifiedHead: head });
  assert.equal((await f.handoff.ensure({ handle: 'term-new' })).ok, true);
}
test('new coordinator cannot claim until exact terminal/epoch/HEAD receipt, then only that terminal reads', async () => {
  const f = fixture();
  assert.equal((await f.handoff.prepare()).ok, true);
  await f.handoff.ensure({ handle: 'term-new' });
  const state = readJson(f.paths.state);
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_not_active' });
  await assert.rejects(f.command('term-other', 'resume', { epoch: state.epoch, verifiedHead: head }), { code: 'handoff_terminal_mismatch' });
  await assert.rejects(f.command('term-new', 'resume', { epoch: 'old-epoch', verifiedHead: head }), { code: 'handoff_epoch_mismatch' });
  await assert.rejects(f.command('term-new', 'resume', { epoch: state.epoch, verifiedHead: 'b'.repeat(40) }), { code: 'checkpoint_head_mismatch' });
  await f.command('term-new', 'resume', { epoch: state.epoch, verifiedHead: head });
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_not_active' });
  await f.handoff.ensure({ handle: 'term-new' });
  assert.equal(await f.receive('term-new'), 'received');
  await assert.rejects(f.receive('term-old'), { code: 'coordinator_not_active' });
});
test('replacement fences old reader, requires quiescent retirement and pins checkpoint before sending bootstrap', async () => {
  const f = fixture(); await initial(f);
  const result = await f.handoff.prepare({ previousHandle: 'term-new', owned: true, reason: 'terminal_no_progress' });
  assert.equal(result.code, 'retirement_required');
  assert.equal(f.sent.length, 2); // bootstrap + retirement, no task wake
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_not_active' });
  await f.command('term-new', 'checkpoint', { file: f.file });
  const epoch = readJson(f.paths.state).epoch;
  await assert.rejects(f.command('term-new', 'retire', { epoch }), { code: 'retirement_not_quiescent' });
  await f.command('term-new', 'retire', { epoch, quiescent: true });
  assert.equal((await f.handoff.prepare()).ok, true);
  f.setIdle(false);
  await f.handoff.ensure({ handle: 'term-replacement' });
  const packet = JSON.parse(readFileSync(join(f.paths.base, epoch + '.json'), 'utf8'));
  assert.equal(packet.mode, 'takeover');
  assert.equal(packet.previousTerminal, 'term-new');
  assert.equal(packet.terminal, 'term-replacement');
  assert.equal(packet.checkpoint.path, f.file);
  await f.command('term-replacement', 'resume', { epoch, verifiedHead: head });
  assert.equal((await f.handoff.ensure({ handle: 'term-replacement' })).ok, true);
  assert.deepEqual(f.closed, []);
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_not_active' });
  assert.equal(await f.receive('term-replacement'), 'received');
  f.setIdle(true); await f.handoff.retireSafe();
  assert.deepEqual(f.closed, ['term-new']);
  await f.handoff.retireSafe();
  assert.deepEqual(f.closed, ['term-new']);
});
test('changed checkpoint and wrong HEAD block receipt; restart cannot bind a second terminal', async () => {
  const f = fixture(); await f.command('term-old', 'checkpoint', { file: f.file });
  await f.handoff.prepare(); await f.handoff.ensure({ handle: 'term-new' });
  const state = readJson(f.paths.state);
  writeFileSync(join(f.workspace, f.file), '# Changed after bootstrap');
  await assert.rejects(f.command('term-new', 'resume', { epoch: state.epoch, verifiedHead: head }), { code: 'checkpoint_changed' });
  assert.equal((await f.handoff.prepare()).code, 'handoff_reconcile_required');
  assert.equal((await f.handoff.ensure({ handle: 'term-second' })).code, 'handoff_terminal_mismatch');
  assert.equal(f.sent.length, 1);
});
test('mailbox operation holds exclusive lock against second reader and fencing until it finishes', async () => {
  const f = fixture(); await initial(f);
  let finish;
  const pending = withCoordinatorMailbox({ workspace: f.workspace, recipient,
    env: { ORCA_TERMINAL_HANDLE: 'term-new' } }, () => new Promise(r => { finish = r; }));
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_busy' });
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-new', owned: true })).code, 'coordinator_busy');
  finish('done'); await pending;
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-new', owned: true })).code, 'retirement_required');
});
test('ambiguous claim freezes generation and replacement; corrupt state and lock fail closed', async () => {
  const f = fixture(); await initial(f);
  await assert.rejects(withCoordinatorMailbox({ workspace: f.workspace, recipient,
    env: { ORCA_TERMINAL_HANDLE: 'term-new' } }, () => { throw Object.assign(new Error('network'), { code: 'relay_unavailable' }); }));
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-new', owned: true })).code, 'coordinator_recovery_required');
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_not_active' });
  writeFileSync(f.paths.state, '{bad');
  await assert.rejects(f.receive('term-new'), { code: 'coordinator_state_invalid' });
  await withCoordinatorLock(f.paths, async () => {
    await assert.rejects(f.receive('term-new'), { code: 'coordinator_busy' });
  });
});
test('unmanaged prior terminal needs explicit quiescence but is never automatically messaged or closed', async () => {
  const f = fixture();
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-legacy', owned: false })).code, 'retirement_required');
  assert.equal(f.sent.length, 0);
  await f.command('term-legacy', 'checkpoint', { file: f.file });
  const epoch = readJson(f.paths.state).epoch;
  await f.command('term-legacy', 'retire', { epoch, quiescent: true });
  assert.equal((await f.handoff.prepare()).ok, true);
  await f.handoff.ensure({ handle: 'term-new' });
  await f.command('term-new', 'resume', { epoch, verifiedHead: head });
  await f.handoff.ensure({ handle: 'term-new' });
  assert.deepEqual(f.closed, []);
});
test('confirmed-dead predecessor clears retirement after a bounded grace and pins its checkpoint', async () => {
  const f = fixture();
  await f.command('term-legacy', 'checkpoint', { file: f.file });
  f.setHandles([]);
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-legacy', owned: false })).code,
    'predecessor_absence_grace');
  f.advance(99);
  assert.equal((await f.handoff.prepare()).code, 'predecessor_absence_grace');
  f.advance(1);
  assert.equal((await f.handoff.prepare()).ok, true);
  const state = readJson(f.paths.state);
  assert.equal(state.retirementReady, true);
  assert.equal(state.retirementMode, 'confirmed_absent');
  assert.equal(state.checkpoint.terminal, 'term-legacy');
  assert.equal(state.retiredCheckpointDigest, state.checkpoint.digest);
  assert.equal(f.sent.length, 0);
});
test('predecessor reappearance resets absence proof and unknown liveness fails closed', async () => {
  const f = fixture();
  await f.command('term-legacy', 'checkpoint', { file: f.file });
  f.setHandles([]);
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-legacy', owned: false })).code,
    'predecessor_absence_grace');
  f.advance(100);
  f.setHandles(['term-legacy']);
  assert.equal((await f.handoff.prepare()).code, 'retirement_required');
  assert.equal(readJson(f.paths.state).predecessorAbsentSince, undefined);
  f.setListError(true);
  assert.equal((await f.handoff.prepare()).code, 'predecessor_liveness_unknown');
  f.setListError(false);
  f.setHandles([]);
  assert.equal((await f.handoff.prepare()).code, 'predecessor_absence_grace');
});
test('confirmed-dead takeover keeps its bounded checkpoint window through resume', async () => {
  const f = fixture();
  await f.command('term-legacy', 'checkpoint', { file: f.file });
  f.setHandles([]);
  assert.equal((await f.handoff.prepare({ previousHandle: 'term-legacy', owned: false })).code,
    'predecessor_absence_grace');
  f.advance(900_001);
  assert.equal((await f.handoff.prepare()).ok, true);
  assert.equal((await f.handoff.ensure({ handle: 'term-new' })).code, 'handoff_pending');
  const state = readJson(f.paths.state);
  await f.command('term-new', 'resume', { epoch: state.epoch, verifiedHead: head });
  assert.equal((await f.handoff.ensure({ handle: 'term-new' })).ok, true);
});
test('stale checkpoint and malformed absence evidence cannot confirm a dead predecessor', async () => {
  const stale = fixture();
  await stale.command('term-legacy', 'checkpoint', { file: stale.file });
  stale.setHandles([]);
  await stale.handoff.prepare({ previousHandle: 'term-legacy', owned: false });
  stale.advance(1_800_001);
  assert.equal((await stale.handoff.prepare()).code, 'checkpoint_stale');

  const corrupt = fixture();
  await corrupt.command('term-legacy', 'checkpoint', { file: corrupt.file });
  corrupt.setHandles([]);
  await corrupt.handoff.prepare({ previousHandle: 'term-legacy', owned: false });
  const state = readJson(corrupt.paths.state);
  atomicJson(corrupt.paths.state, { ...state, predecessorAbsenceChecks: '1' });
  assert.equal((await corrupt.handoff.prepare()).code, 'coordinator_state_invalid');

  const confirmed = fixture();
  await confirmed.command('term-legacy', 'checkpoint', { file: confirmed.file });
  confirmed.setHandles([]);
  await confirmed.handoff.prepare({ previousHandle: 'term-legacy', owned: false });
  confirmed.advance(100);
  assert.equal((await confirmed.handoff.prepare()).ok, true);
  await confirmed.handoff.ensure({ handle: 'term-new' });
  const bound = readJson(confirmed.paths.state);
  atomicJson(confirmed.paths.state, { ...bound, predecessorAbsentConfirmedAt: 'invalid' });
  await assert.rejects(confirmed.command('term-new', 'resume', {
    epoch: bound.epoch, verifiedHead: head,
  }), { code: 'coordinator_state_invalid' });
});
test('missing/stale checkpoint, path traversal and changed main fail closed without work delivery', async () => {
  const f = fixture();
  await assert.rejects(f.command('term-old', 'checkpoint', { file: '../outside.md' }), { code: 'checkpoint_missing' });
  await initial(f);
  await f.handoff.prepare({ previousHandle: 'term-new', owned: true });
  const epoch = readJson(f.paths.state).epoch;
  await assert.rejects(f.command('term-new', 'retire', { epoch, quiescent: true }), { code: 'checkpoint_missing' });
  await f.command('term-new', 'checkpoint', { file: f.file });
  await f.command('term-new', 'retire', { epoch, quiescent: true });
  const index = readJson(f.paths.index);
  atomicJson(f.paths.index, { ...index, updatedAt: 0 });
  assert.equal((await f.handoff.prepare()).code, 'checkpoint_stale');
  atomicJson(f.paths.index, { ...index, head: 'b'.repeat(40) });
  assert.equal((await f.handoff.prepare()).code, 'checkpoint_head_mismatch');
});
test('accepted or held bootstrap sends are not repeated while waiting for explicit receipt', async () => {
  const f = fixture(); await f.handoff.prepare();
  for (let i=0; i<4; i++) assert.equal((await f.handoff.ensure({ handle: 'term-new' })).code, 'handoff_pending');
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /do not claim Relay/);
  assert.doesNotMatch(f.sent[0].text, /kr_|leaseToken|password/);
});

test('legacy helper in flight is serialized before the first fencing record exists', async () => {
  const f=fixture();let finish;
  const op=withCoordinatorMailbox({workspace:f.workspace,recipient,env:{}},()=>new Promise(r=>{finish=r;}));
  assert.equal((await f.handoff.prepare()).code,'coordinator_busy');
  finish();await op;
  assert.equal((await f.handoff.prepare()).ok,true);
});

test('checkpoint published after quiescence requires a new retirement attestation', async () => {
  const f=fixture();await initial(f);
  await f.handoff.prepare({previousHandle:'term-new',owned:true});
  await f.command('term-new','checkpoint',{file:f.file});
  const epoch=readJson(f.paths.state).epoch;
  await f.command('term-new','retire',{epoch,quiescent:true});
  writeFileSync(join(f.workspace,f.file),'# Updated work after retirement');
  await f.command('term-new','checkpoint',{file:f.file});
  assert.equal((await f.handoff.prepare()).code,'retirement_checkpoint_changed');
});
