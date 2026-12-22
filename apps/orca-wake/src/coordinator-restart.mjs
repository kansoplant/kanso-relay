import { coordinationError, readCoordinator, readJson, validateCheckpoint,
  withCoordinatorLock, DEAD_PREDECESSOR_CHECKPOINT_MAX_AGE_MS } from './coordinator-store.mjs';

// Restart recovery is distinct from bootstrap recovery: an active reader may
// have processed work. It must enter the existing fenced retirement protocol.
export function createCoordinatorRestart({ paths, recipient, launcher, identity, now,
  prepare, recoverBootstrap }) {
  return async function recoverSession(record) {
    try {
      const next = await withCoordinatorLock(paths, async () => {
        const state = readCoordinator(paths, recipient);
        if (!state) {
          if (record) throw coordinationError('coordinator_state_missing');
          return { action: 'none' };
        }
        if (state.recoveryRequired) throw coordinationError('coordinator_recovery_required');
        if (state.phase === 'bootstrapping' || state.phase === 'verified') {
          if (record && record.terminalRef !== state.handle) throw coordinationError('handoff_terminal_mismatch');
          return { action: 'bootstrap', handle: state.handle };
        }
        if (state.phase === 'fenced') {
          if (state.handle) throw coordinationError('handoff_reconcile_required');
          if (record && record.terminalRef !== state.previous?.handle) throw coordinationError('handoff_terminal_mismatch');
          return { action: 'prepare', epoch: state.epoch, handle: state.previous?.handle ?? null,
            owned: state.previous?.owned ?? false };
        }
        if (!record) throw coordinationError('coordinator_session_missing');
        if (record.terminalRef !== state.handle) throw coordinationError('handoff_terminal_mismatch');
        let handles;
        try { handles = await launcher.listHandles(); }
        catch { throw coordinationError('predecessor_liveness_unknown'); }
        if (!Array.isArray(handles) || handles.some(h => typeof h !== 'string')) {
          throw coordinationError('predecessor_liveness_unknown');
        }
        // No supported API restores a lost lease token. Never adopt an arbitrary
        // terminal or replace a live reader just because its watcher restarted.
        if (handles.includes(state.handle)) throw coordinationError('orphan_terminal_live');
        const index = validateCheckpoint(paths, readJson(paths.index), { identity, now,
          maxAgeMs: DEAD_PREDECESSOR_CHECKPOINT_MAX_AGE_MS });
        if (index.terminal !== state.handle || index.epoch !== state.epoch) {
          throw coordinationError('checkpoint_terminal_mismatch');
        }
        return { action: 'prepare', epoch: state.epoch, handle: state.handle, owned: true };
      });
      if (next.action === 'none') return { ok: true };
      if (next.action === 'bootstrap') return recoverBootstrap(next.handle);
      // prepare revalidates under the mailbox lock, fences first, and requires
      // two absence observations over 330s + checkpoint + explicit new resume.
      return prepare({ previousHandle: next.handle, owned: next.owned, reason: 'watcher_restart', expectedEpoch: next.epoch });
    } catch (error) {
      return { ok: false, code: error.code ?? 'handoff_reconcile_required', action: 'operator_reconciliation' };
    }
  };
}
