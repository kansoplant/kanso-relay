// Reconciliation barrier (plan v0.7 §9.1): an unsettled
// attempt belongs to its old launch/account and never moves
// when accounts rotate. The binding stops claiming until the
// old attempt settles with a matching receipt, or an
// Owner/Hanah-approved handoff names the exact replacement
// launch/account for new work. The old attempt is never
// replayed and inherits no thread/registration/grant.
// Pure functions over one group's registry state; the
// registry owns persistence and lock files.
const isNonEmptyString = (v) => typeof v === "string" && v !== "";

/** Raise/refresh the unresolved barrier for a reservation. */
export function raiseBarrier(state, reservation, reason, nowMs) {
  state.barriers[reservation.binding] = {
    binding: reservation.binding,
    accountId: reservation.accountId,
    launchId: reservation.launchId, epoch: reservation.epoch,
    attemptId: reservation.attemptId ?? null,
    state: "unresolved", reason,
    sinceMs: nowMs, handoff: null,
  };
  return state.barriers[reservation.binding];
}

/** Barrier blocker for new claims on a binding, or null. */
export function barrierBlockerIn(state, binding,
  { accountId = null, launchId = null } = {}) {
  const barrier = state.barriers[binding];
  if (!barrier) return null;
  if (barrier.state === "unresolved") {
    return "reconciliation_barrier";
  }
  if (barrier.state === "handoff_approved") {
    const h = barrier.handoff;
    const matches = accountId === null ||
      (h.toAccountId === accountId &&
        (launchId === null || h.toLaunchId === launchId));
    if (!matches) return "reconciliation_barrier";
  }
  return null;
}

/**
 * Settle the old attempt with a matching receipt. Returns
 * {ok, accountId} — the registry removes the reservation and
 * lock file for that account when ok.
 */
export function settleBarrierIn(state, binding,
  { launchId, attemptId = null, receipt }) {
  const barrier = state.barriers[binding];
  if (!barrier) {
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }
  if (barrier.launchId !== launchId ||
      (barrier.attemptId && attemptId &&
        barrier.attemptId !== attemptId) ||
      !isNonEmptyString(receipt)) {
    return { ok: false, code: "reconciliation_receipt_mismatch" };
  }
  const accountId = barrier.accountId;
  delete state.barriers[binding];
  return { ok: true, settled: true, accountId };
}

/** Owner/Hanah-approved route handoff; old attempt quarantined. */
export function approveHandoffIn(state, binding,
  { toAccountId, toLaunchId, toEpoch, reason, approvedBy },
  nowMs) {
  if (!isNonEmptyString(toAccountId) ||
      !isNonEmptyString(toLaunchId) ||
      !isNonEmptyString(reason) ||
      !isNonEmptyString(approvedBy)) {
    return { ok: false, code: "handoff_invalid" };
  }
  const barrier = state.barriers[binding];
  if (!barrier || barrier.state !== "unresolved") {
    return { ok: false, code: "reconciliation_barrier_unknown" };
  }
  barrier.state = "handoff_approved";
  barrier.handoff = {
    fromAccountId: barrier.accountId,
    fromLaunchId: barrier.launchId,
    fromEpoch: barrier.epoch,
    toAccountId, toLaunchId, toEpoch: toEpoch ?? null,
    reason, approvedBy, approvedAtMs: nowMs,
    oldAttemptDisposition: "quarantined_not_replayed",
  };
  return { ok: true, barrier };
}
