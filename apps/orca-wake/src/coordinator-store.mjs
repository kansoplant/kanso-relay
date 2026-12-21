// Local coordination metadata only; never credentials or Relay content.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const CHECKPOINT_MAX_AGE_MS = 900_000;
export const DEAD_PREDECESSOR_CHECKPOINT_MAX_AGE_MS = 1_800_000;

export function checkpointMaxAge(state) {
  if (state?.retirementMode !== 'confirmed_absent') return CHECKPOINT_MAX_AGE_MS;
  if (state.retirementReady !== true || typeof state.previous?.handle !== 'string' ||
      !Number.isFinite(state.predecessorAbsentSince) ||
      !Number.isSafeInteger(state.predecessorAbsenceChecks) || state.predecessorAbsenceChecks < 2 ||
      !Number.isFinite(state.predecessorAbsentConfirmedAt) ||
      state.predecessorAbsentConfirmedAt < state.predecessorAbsentSince) {
    throw coordinationError('coordinator_state_invalid');
  }
  return DEAD_PREDECESSOR_CHECKPOINT_MAX_AGE_MS;
}

export function coordinationError(code) {
  return Object.assign(new Error(code), { code });
}
export function pathsFor(workspace) {
  const root = resolve(workspace);
  const base = resolve(root, '.local/orca-coordinator');
  return { root, base, state: resolve(base, 'state.json'), lock: resolve(base, 'mailbox.lock'),
    index: resolve(root, '.local/orca-checkpoints/coordinator-current.json') };
}
export function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw coordinationError('coordinator_state_invalid'); }
}
export function atomicJson(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try { writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 }); renameSync(temporary, file); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
export async function withCoordinatorLock(paths, fn) {
  mkdirSync(paths.base, { recursive: true, mode: 0o700 });
  let fd;
  try { fd = openSync(paths.lock, 'wx', 0o600); }
  catch (e) {
    if (e.code === 'EEXIST') throw coordinationError('coordinator_busy');
    throw e;
  }
  // A crashed lock is deliberately not removed automatically: PID reuse and
  // a timed-out server claim require operator reconciliation, not a second reader.
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid })); return await fn(); }
  finally { closeSync(fd); unlinkSync(paths.lock); }
}
export function gitIdentity(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  const branch = git('branch', '--show-current');
  if (branch !== 'main') throw coordinationError('coordinator_branch_not_main');
  if (git('status', '--porcelain')) throw coordinationError('coordinator_worktree_dirty');
  return { head: git('rev-parse', 'HEAD'), branch };
}
export function checkpointFile(paths, file) {
  const base = realpathSync(resolve(paths.root, '.local/orca-checkpoints'));
  let actual;
  try { actual = realpathSync(resolve(paths.root, file)); } catch { throw coordinationError('checkpoint_missing'); }
  const rel = relative(base, actual);
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel) || !actual.endsWith('.md')) {
    throw coordinationError('checkpoint_path_invalid');
  }
  if (statSync(actual).size > 131072) throw coordinationError('checkpoint_too_large');
  return actual;
}
export function validateCheckpoint(paths, index, { identity = gitIdentity, now = Date.now, maxAgeMs = null } = {}) {
  if (!index || index.version !== 1 || typeof index.path !== 'string') throw coordinationError('checkpoint_missing');
  const file = checkpointFile(paths, index.path);
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  const current = identity(paths.root);
  if (index.digest !== digest) throw coordinationError('checkpoint_changed');
  if (index.head !== current.head || index.branch !== current.branch) throw coordinationError('checkpoint_head_mismatch');
  if (maxAgeMs !== null && (!Number.isFinite(index.updatedAt) || now() - index.updatedAt < 0 || now() - index.updatedAt > maxAgeMs)) {
    throw coordinationError('checkpoint_stale');
  }
  return index;
}
export function readCoordinator(paths, recipient) {
  const state = readJson(paths.state);
  if (!state) return null;
  if (state.version !== 1 || state.workspace !== paths.root || state.recipient !== recipient ||
      !/^[0-9a-f-]{36}$/.test(state.epoch ?? '') ||
      !['fenced', 'bootstrapping', 'verified', 'active'].includes(state.phase)) {
    throw coordinationError('coordinator_state_invalid');
  }
  return state;
}
export async function withCoordinatorMailbox({ workspace, recipient, env = process.env }, fn) {
  const paths = pathsFor(workspace);
  // Even legacy operations take the lock: first-time fencing cannot race an
  // in-flight reader that entered just before the owner record was created.
  return withCoordinatorLock(paths, async () => {
    const state = readCoordinator(paths, recipient);
    if (state && (state.phase !== 'active' || !env.ORCA_TERMINAL_HANDLE || state.handle !== env.ORCA_TERMINAL_HANDLE)) {
      throw coordinationError('coordinator_not_active');
    }
    try { return await fn(); }
    catch (e) {
      // An ambiguous claim may still hold a server lease. Freeze this generation
      // before releasing the local lock; no replacement may claim blindly.
      if (state && ['relay_unavailable', 'claim_mismatch', 'ack_incomplete'].includes(e.code)) {
        atomicJson(paths.state, { ...state, phase: 'fenced', recoveryRequired: true });
      }
      throw e;
    }
  });
}
