// Restart recovery/reconciliation (finding: single supervisor).
// A new supervisor never mints, acquires or spawns past a prior
// launch whose ownership is unproven: blocking priors are
// persisted `unresolved` first, and settle only on explicit
// external evidence that the child exited and the lease is
// settled. The lifetime lock is taken over only on proven
// prior-owner death (registry.recoverLock).
import { RuntimeCode, fail } from "./errors.mjs";
import {
  LifecycleState as S, transitionRecord, isBlockingPriorRecord,
} from "./lifecycle.mjs";
import { intendedTerminalFor } from "./supervisor-state.mjs";

export function markPriorUnresolved(deps, prior) {
  const settlement = { unresolved: true,
    intendedTerminal: intendedTerminalFor(prior),
    reason: prior.settlement?.reason ??
      "prior_launch_unreconciled",
    child: prior.child ?? null, lease: prior.lease ?? null,
    unresolvedAcquire:
      prior.settlement?.unresolvedAcquire ?? null,
    attempts: prior.settlement?.attempts ?? 0,
    sinceMs: prior.settlement?.sinceMs ?? deps.now() };
  const updated = prior.state === S.UNRESOLVED
    ? { ...prior, settlement, updatedAtMs: deps.now() }
    : transitionRecord(prior, S.UNRESOLVED, { settlement },
        deps.now());
  deps.registry.saveLaunch(updated, deps.now());
  return updated;
}

/** Blocking priors, marked unresolved; empty means safe to mint. */
export function reconcilePriorLaunches(deps) {
  const priors = deps.registry.listLaunches()
    .filter(isBlockingPriorRecord);
  for (const prior of priors) markPriorUnresolved(deps, prior);
  return priors;
}

export async function recoverSupervisor(deps, state,
  { priorSupervisorDead = false, reconcile = null } = {}) {
  if (state.record) {
    return { ok: false, code: RuntimeCode.INVALID_REQUESTED,
      blocking: [state.record.launchId] };
  }
  if (!state.lock) {
    state.lock = deps.registry.recoverLock(
      { priorOwnerDead: priorSupervisorDead });
  }
  const blocking = [];
  const reconciled = [];
  for (const prior of deps.registry.listLaunches()) {
    if (!isBlockingPriorRecord(prior)) continue;
    const unresolved = markPriorUnresolved(deps, prior);
    let settled = false;
    if (reconcile) {
      try {
        const verdict = await reconcile(structuredClone(unresolved));
        settled = verdict?.childExited === true &&
          verdict?.leaseSettled === true &&
          (!unresolved.settlement?.unresolvedAcquire ||
            verdict?.unresolvedAcquireSettled === true);
      } catch { settled = false; }
    }
    if (settled) {
      const terminal = intendedTerminalFor(unresolved);
      deps.registry.saveLaunch(transitionRecord(unresolved,
        terminal, { settlement: { unresolved: false,
          reconciled: true, intendedTerminal: terminal,
          unresolvedAcquire: null,
          reason: "recovered" } }, deps.now()), deps.now());
      reconciled.push(prior.launchId);
    } else {
      blocking.push(prior.launchId);
    }
  }
  deps.journal.append({ type: "recovery", blocking, reconciled });
  return { ok: blocking.length === 0, blocking, reconciled };
}

export function assertNoBlockingPriors(deps) {
  const priors = reconcilePriorLaunches(deps);
  if (priors.length > 0) {
    // Lock stays held so recover() can reconcile on this object.
    fail(RuntimeCode.PRIOR_LAUNCH_UNRESOLVED,
      priors.map((p) => p.launchId).join(","));
  }
}
