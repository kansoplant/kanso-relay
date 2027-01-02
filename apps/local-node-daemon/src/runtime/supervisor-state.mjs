// Shared supervisor state helpers: durable record persistence
// and settlement identity, used by the supervisor and its
// recovery/delivery/settlement modules. State is one plain
// object owned by RuntimeSupervisor; deps are its injected
// collaborators. Nothing here activates anything.
import { LifecycleState as S, transitionRecord }
  from "./lifecycle.mjs";

export function persistRecord(deps, state, record) {
  state.record = deps.registry.saveLaunch(record, deps.now());
  return state.record;
}

export function advanceRecord(deps, state, to, patch = {}) {
  return persistRecord(deps, state,
    transitionRecord(state.record, to, patch, deps.now()));
}

export function saveMetadata(deps, state, patch) {
  return persistRecord(deps, state,
    { ...state.record, ...patch, updatedAtMs: deps.now() });
}

export function bindingKey(state) {
  return state.record?.registration?.registrationId ??
    state.record?.launchId ?? "unlaunched";
}

export function releaseLock(state) {
  state.lock?.release();
  state.lock = null;
}

/** Where an unresolved launch settles once ownership is proven. */
export function intendedTerminalFor(record) {
  if (record.state === S.CLOSED) return S.CLOSED;
  if (record.state === S.FAILED) return S.FAILED;
  return record.settlement?.intendedTerminal ??
    ([S.ACTIVE, S.REGISTERED, S.RETIRING].includes(record.state)
      ? S.CLOSED : S.FAILED);
}
