import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createCoordinatorRestart } from './coordinator-restart.mjs';
import { createLaunchAdmission } from './launch-admission.mjs';
import { atomicJson, checkpointMaxAge, coordinationError, gitIdentity, pathsFor, readCoordinator, readJson, validateCheckpoint, withCoordinatorLock } from './coordinator-store.mjs';

const DEAD_PREDECESSOR_GRACE_MS = 330_000;
export function createCoordinatorHandoff({ workspace, recipient, inbox, launcher, identity = gitIdentity,
  now = Date.now, uuid = randomUUID, log = () => {},
  deadPredecessorGraceMs = DEAD_PREDECESSOR_GRACE_MS }) {
  const paths = pathsFor(workspace);
  async function reconcileAbsentPredecessor() {
    try {
      return await withCoordinatorLock(paths, async () => {
        const state = readCoordinator(paths, recipient);
        if (!state?.previous || state.retirementReady || state.phase !== 'fenced') {
          return { ok: false, code: 'retirement_required' };
        }
        let handles;
        try { handles = await launcher?.listHandles?.(); }
        catch { throw coordinationError('predecessor_liveness_unknown'); }
        if (!Array.isArray(handles) || handles.some(handle => typeof handle !== 'string')) {
          throw coordinationError('predecessor_liveness_unknown');
        }
        if (handles.includes(state.previous.handle)) {
          if (state.predecessorAbsentSince !== undefined) {
            const present = { ...state };
            delete present.predecessorAbsentSince;
            delete present.predecessorAbsenceChecks;
            atomicJson(paths.state, present);
            log({ event: 'coordinator-predecessor-reappeared', handle: state.previous.handle,
              epoch: state.epoch });
          }
          return { ok: false, code: 'retirement_required' };
        }
        const observedAt = now();
        const hasSince = state.predecessorAbsentSince !== undefined;
        const hasChecks = state.predecessorAbsenceChecks !== undefined;
        if (!Number.isFinite(observedAt) || hasSince !== hasChecks ||
            (hasSince && (!Number.isFinite(state.predecessorAbsentSince) ||
              state.predecessorAbsentSince < 0 || state.predecessorAbsentSince > observedAt ||
              !Number.isSafeInteger(state.predecessorAbsenceChecks) || state.predecessorAbsenceChecks < 1))) {
          throw coordinationError('coordinator_state_invalid');
        }
        const absentSince = hasSince ? state.predecessorAbsentSince : observedAt;
        const absenceChecks = hasChecks ? state.predecessorAbsenceChecks + 1 : 1;
        const observed = { ...state, predecessorAbsentSince: absentSince, predecessorAbsenceChecks: absenceChecks };
        atomicJson(paths.state, observed);
        if (!hasSince) {
          log({ event: 'coordinator-predecessor-absence-observed', handle: state.previous.handle,
            epoch: state.epoch, graceMs: deadPredecessorGraceMs });
        }
        if (absenceChecks < 2 || observedAt - absentSince < deadPredecessorGraceMs) {
          return { ok: false, code: 'predecessor_absence_grace' };
        }
        const confirmed = { ...observed, retirementMode: 'confirmed_absent', retirementReady: true,
          predecessorAbsentConfirmedAt: observedAt };
        const index = validateCheckpoint(paths, readJson(paths.index), { identity, now,
          maxAgeMs: checkpointMaxAge(confirmed) });
        if (index.terminal !== state.previous.handle) throw coordinationError('checkpoint_terminal_mismatch');
        atomicJson(paths.state, { ...confirmed, checkpoint: index, retiredCheckpointDigest: index.digest });
        log({ event: 'coordinator-predecessor-confirmed-absent', handle: state.previous.handle,
          epoch: state.epoch, absentSince, confirmedAt: observedAt });
        return { ok: true, reconciled: true };
      });
    } catch (e) { return { ok: false, code: e.code ?? 'predecessor_liveness_unknown' }; }
  }
  async function prepare({ previousHandle = null, owned = false, reason = 'initial_launch', expectedEpoch = null } = {}) {
    try {
      return await withCoordinatorLock(paths, () => {
        let state = readCoordinator(paths, recipient);
        if (expectedEpoch && state?.epoch !== expectedEpoch) throw coordinationError('handoff_epoch_mismatch');
        if (state?.recoveryRequired) throw coordinationError('coordinator_recovery_required');
        if (state && state.phase !== 'active') {
          // A process restart must reconcile a bound pending generation; it must
          // never attach a second launched handle to it.
          if (state.handle) throw coordinationError('handoff_reconcile_required');
        } else {
          if (state && state.handle !== previousHandle) throw coordinationError('handoff_reconcile_required');
          const previous = previousHandle ? { handle: previousHandle, owned } : null;
          state = { version: 1, workspace: paths.root, recipient, epoch: uuid(), phase: 'fenced',
            mode: previous ? 'takeover' : 'initialize', previous, handle: null, reason, createdAt: now() };
          // Fence the prior reader before selecting a Pool slot or opening a PTY.
          atomicJson(paths.state, state);
        }
        if (state.previous && !state.retirementReady) throw coordinationError('retirement_required');
        const index = readJson(paths.index);
        if (state.mode === 'takeover' || index) {
          validateCheckpoint(paths, index, { identity, now, maxAgeMs: checkpointMaxAge(state) });
          if (state.previous && index.terminal !== state.previous.handle) throw coordinationError('checkpoint_terminal_mismatch');
          if (state.previous && index.digest !== state.retiredCheckpointDigest) throw coordinationError('retirement_checkpoint_changed');
          state.checkpoint = index;
        } else {
          identity(paths.root); // Initial launch still requires canonical main.
          state.checkpoint = null;
        }
        state.identity = identity(paths.root);
        atomicJson(paths.state, state);
        return { ok: true };
      });
    } catch (e) {
      if (e.code === 'handoff_reconcile_required') {
        // A crash can occur after binding but before the Pool record is
        // persisted. Reconcile that exact bootstrap too, never a new handle.
        const state = readCoordinator(paths, recipient);
        const recovered = await recoverBootstrap(state?.handle);
        if (recovered.ok) return prepare({ previousHandle, owned, reason });
        if (recovered.code !== 'handoff_pending') return recovered;
      }
      if (e.code === 'retirement_required') {
        const reconciled = await reconcileAbsentPredecessor();
        if (reconciled.ok) return prepare({ previousHandle, owned, reason });
        if (reconciled.code !== 'retirement_required') return reconciled;
        await requestRetirement();
      }
      return { ok: false, code: e.code ?? 'handoff_prepare_failed' };
    }
  }
  async function requestRetirement() {
    const state = readCoordinator(paths, recipient);
    if (!state?.previous?.owned || state.retirementRequested) return;
    await withCoordinatorLock(paths, () => {
      const current = readCoordinator(paths, recipient);
      atomicJson(paths.state, { ...current, retirementRequested: true });
    });
    await inbox.sendWake({ handle: state.previous.handle, text: 'Coordinator retirement requested; epoch ' + state.epoch +
      '. Your mailbox access is fenced. Stop accepting work. Finish or safely settle outstanding commands/children; ' +
      'update your resumable checkpoint, publish it using node scripts/coordinator-session.mjs checkpoint --file <checkpoint.md>, ' +
      'then run node scripts/coordinator-session.mjs retire --epoch ' + state.epoch +
      ' --quiescent only when no outstanding work remains. Do not claim Relay. Missing quota or unsafe shutdown requires operator reconciliation.' });
  }
  function bindState(current, handle) {
    const bound = { ...current, handle, phase: 'bootstrapping', bootstrapSent: false };
    atomicJson(paths.state, bound);
    atomicJson(resolve(paths.base, current.epoch + '.json'), {
      version: 1, epoch: current.epoch, mode: current.mode, recipient, workspace: paths.root,
      terminal: handle, previousTerminal: current.previous?.handle ?? null, reason: current.reason,
      checkpoint: current.checkpoint ?? null, identity: current.identity,
    });
    return bound;
  }
  async function bind(handle) {
    return withCoordinatorLock(paths, () => {
      const state = readCoordinator(paths, recipient);
      if (!state || state.phase !== 'fenced' || state.handle || state.recoveryRequired) throw coordinationError('handoff_reconcile_required');
      return bindState(state, handle);
    });
  }
  async function ensure({ handle }) {
    try {
      const state = await withCoordinatorLock(paths, () => {
        const current = readCoordinator(paths, recipient);
        if (!current || current.recoveryRequired) throw coordinationError('coordinator_recovery_required');
        if (current.handle && current.handle !== handle) throw coordinationError('handoff_terminal_mismatch');
        if (current.phase === 'active') return current;
        if (!current.handle) {
          return bindState(current, handle);
        }
        if (current.phase === 'verified') {
          const observed = identity(paths.root);
          if (observed.head !== current.verifiedHead || observed.branch !== current.identity.branch) throw coordinationError('checkpoint_head_mismatch');
          if (current.checkpoint) validateCheckpoint(paths, current.checkpoint, { identity });
          if (current.checkpoint && readJson(paths.index)?.digest !== current.checkpoint.digest) throw coordinationError('checkpoint_changed');
          const promoted = { ...current, phase: 'active', activatedAt: now() };
          atomicJson(paths.state, promoted);
          return promoted;
        }
        return current;
      });
      if (state.phase === 'active') { await retireSafe(); return { ok: true }; }
      if (!state.bootstrapSent) {
        // Mark before sending: ambiguous sends require reconciliation, never an
        // automatic resend or a second launch.
        await withCoordinatorLock(paths, () => {
          const current = readCoordinator(paths, recipient);
          if (current.epoch !== state.epoch || current.handle !== handle) throw coordinationError('handoff_epoch_mismatch');
          atomicJson(paths.state, { ...current, bootstrapSent: true });
        });
        const packet = '.local/orca-coordinator/' + state.epoch + '.json';
        const text = 'Coordinator ' + state.mode + ': epoch ' + state.epoch + ', current terminal ' + handle +
          ', previous terminal ' + (state.previous?.handle ?? 'none') + '. Read ' + packet +
          ' and AGENTS.md. This is coordination only: do not claim Relay or execute work yet. ' +
          'Read the exact checkpoint named by the packet, verify main/HEAD and its evidence, then run ' +
          'node scripts/coordinator-session.mjs resume --epoch ' + state.epoch +
          ' --verified-head <independently-verified-full-HEAD>. Missing/stale/mismatched evidence requires reconciliation. ' +
          'The watcher will deliver the Relay wake only after your receipt is validated.';
        const receipt = await inbox.sendWake({ handle, text });
        if (!receipt?.ok && !receipt?.held) return { ok: false, code: 'handoff_delivery_uncertain' };
      }
      return { ok: false, code: 'handoff_pending', pending: true, handle };
    } catch (e) { return { ok: false, code: e.code ?? 'handoff_failed' }; }
  }
  async function retireSafe() {
    const state = readCoordinator(paths, recipient);
    if (state?.phase !== 'active' || !state.retirementReady || !state.previous?.owned || state.retirementClosed) return;
    const old = state.previous.handle;
    if (old === state.handle || !launcher.closeIdle) return;
    const closed = await launcher.closeIdle(old);
    if (closed) await withCoordinatorLock(paths, () => {
      const current = readCoordinator(paths, recipient);
      if (current.epoch === state.epoch && current.phase === 'active') {
        atomicJson(paths.state, { ...current, retirementClosed: true });
        log({ event: 'coordinator-retired', handle: old, epoch: state.epoch });
      }
    });
  }
  function activeGeneration(handle) {
    const state = readCoordinator(paths, recipient);
    return state?.phase === 'active' && state.handle === handle && !state.recoveryRequired ? state.epoch : null;
  }
  function deliveryGate(handle, epoch = null) {
    try {
      const current = activeGeneration(handle);
      return current && (!epoch || current === epoch) ? null
        : { ok: false, code: 'coordinator_handoff_required', action: 'operator_reconciliation' };
    } catch (e) { return { ok: false, code: e.code ?? 'handoff_failed', action: 'fail_closed' }; }
  }
  async function recoverBootstrap(handle) {
    try {
      return await withCoordinatorLock(paths, async () => {
        const state = readCoordinator(paths, recipient);
        if (!state || state.recoveryRequired || !handle || state.handle !== handle ||
            !['bootstrapping', 'verified'].includes(state.phase)) throw coordinationError('handoff_reconcile_required');
        // Only a bootstrap has received no work. A live/unknown terminal must
        // continue its original packet; never resend or elect a second reader.
        const handles = await launcher.listHandles();
        if (!Array.isArray(handles) || handles.some(h => typeof h !== 'string')) throw coordinationError('handoff_reconcile_required');
        if (handles.includes(handle)) return { ok: false, code: 'handoff_pending', pending: true, handle };
        if ((state.bootstrapRecoveries ?? 0) >= 3) throw coordinationError('bootstrap_recovery_limit');
        const current = identity(paths.root);
        if (current.head !== state.identity?.head || current.branch !== state.identity?.branch) throw coordinationError('checkpoint_head_mismatch');
        if (state.checkpoint) {
          validateCheckpoint(paths, state.checkpoint, { identity, now, maxAgeMs: checkpointMaxAge(state) });
          if (readJson(paths.index)?.digest !== state.checkpoint.digest) throw coordinationError('checkpoint_changed');
        } else if (state.mode !== 'initialize') throw coordinationError('checkpoint_missing');
        // New epoch invalidates delayed receipts from the confirmed-dead bound
        // handle. Preserve the retired predecessor and pinned checkpoint.
        atomicJson(paths.state, { ...state, epoch: uuid(), phase: 'fenced', handle: null,
          bootstrapSent: false, verifiedHead: null, verifiedAt: null, createdAt: now(),
          bootstrapRecoveries: (state.bootstrapRecoveries ?? 0) + 1 });
        return { ok: true, recovered: true };
      });
    } catch (e) { return { ok: false, code: e.code ?? 'handoff_reconcile_required' }; }
  }
  const recoverSession = createCoordinatorRestart({ paths, recipient, launcher, identity, now, prepare, recoverBootstrap });
  const admission = createLaunchAdmission({ paths, recipient, now });
  return { prepare, ensure, retireSafe, activeGeneration, deliveryGate, recoverBootstrap, recoverSession, ...admission,
    isActive: handle => Boolean(activeGeneration(handle)), bind };
}
