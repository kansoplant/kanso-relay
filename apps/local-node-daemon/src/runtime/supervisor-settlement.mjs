// Retirement and failed-launch settlement (plan v0.7 §4).
// Order: stop claims -> invalidate approvals -> fence
// in-flight -> close thread -> terminate tree -> verify
// exit -> quiesce reservation -> release it with the
// verified-exit proof. Any unknown step (exit unverified,
// quiesce/release refused) persists `unresolved` with the
// intended terminal and keeps lock + heartbeat; settlement
// is retried, never alreadyClosed while unproven.
import { RuntimeCode, RuntimeError } from "./errors.mjs";
import {
  LifecycleState as S, isSettledTerminalRecord,
} from "./lifecycle.mjs";
import {
  advanceRecord, bindingKey, intendedTerminalFor, releaseLock,
  saveMetadata,
} from "./supervisor-state.mjs";
import { persistDeliveryBlock }
  from "./supervisor-delivery.mjs";
import {
  deliveryBlockOf, deliveryDisposition, ensureDeliveryBarrier,
} from "./supervisor-delivery-barrier.mjs";
export {
  deliveryBlockOf, deliveryDisposition, ensureDeliveryBarrier,
};

async function terminateAndVerify(state) {
  if (!state.child) return true;
  try { await state.child.terminateTree?.(); } catch { /* verify */ }
  try {
    return typeof state.child.verifyExit === "function" &&
      await state.child.verifyExit() === true;
  } catch { return false; }
}

// Exit proof for the registry: verified only when a child
// existed and verifyExit (or explicit evidence) proved it
// gone; explicit no-child proof when none ever spawned.
const exitProofFor = (state, childExisted) => childExisted
  ? { verified: true } : { childCreated: false };

async function quiesceAndRelease(state, outcome, exitProof) {
  if (!state.lease?.lease) return { ok: true };
  try {
    await state.lease.quiesce({ outcome });
  } catch (err) {
    return { ok: false,
      code: err?.code ?? RuntimeCode.LEASE_QUIESCE_FAILED };
  }
  return state.lease.release(
    { childExited: true, outcome, exitProof });
}

function unresolvedAcquireOf(state) {
  return state.lease?.unresolvedAcquire ??
    state.record.settlement?.unresolvedAcquire ?? null;
}

// Rejected reservation whose release is unproven:
// persisted in settlement (reservation/account/epoch/
// reason/expiry, never token) so restart recovery can
// reconcile it instead of assuming release.
function rejectedLeaseOf(state) {
  return state.lease?.rejectedLease ??
    state.record.settlement?.rejectedLease ?? null;
}

function leaseFactsOf(state) {
  if (state.record.lease) return state.record.lease;
  const snap = state.lease?.snapshot?.() ?? null;
  if (!snap) return state.record.settlement?.lease ?? null;
  return { leaseId: snap.leaseId,
    reservationId: snap.reservationId ?? snap.leaseId,
    epoch: snap.epoch, accountId: snap.accountId ?? null,
    groupId: snap.groupId ?? null, codexHome: snap.home ?? null,
    expiresAtMs: snap.expiresAtMs, activated: snap.activated };
}

function settlementPatch(deps, state, reason, intended, attempts) {
  return { unresolved: true, intendedTerminal: intended, reason,
    // Ambiguous acquire without a receipt: persisted so the
    // record cannot close clean before reconciliation proves
    // no lease (or releases the materialized one).
    unresolvedAcquire: unresolvedAcquireOf(state),
    rejectedLease: rejectedLeaseOf(state),
    child: state.record.child ?? (state.child ? {
      pid: state.child.pid ?? null,
      creationIdentity: state.child.creationIdentity ?? null,
    } : null),
    lease: leaseFactsOf(state),
    deliveryBlock: deliveryBlockOf(state),
    processOwnershipReleased:
      state.record.settlement?.processOwnershipReleased === true,
    reservationReleased:
      state.record.settlement?.reservationReleased === true,
    attempts,
    sinceMs: state.record.settlement?.sinceMs ?? deps.now() };
}

export function markUnresolved(deps, state, reason, intended,
  code, extra = {}) {
  const attempts = (state.record.settlement?.attempts ?? 0) + 1;
  const settlement = { ...settlementPatch(
    deps, state, reason, intended, attempts), ...extra };
  if (state.record.state === S.UNRESOLVED) {
    saveMetadata(deps, state, { settlement });
  } else {
    advanceRecord(deps, state, S.UNRESOLVED, { settlement });
  }
  state.events.push("settlement_unresolved");
  deps.journal.append({ type: "settlement_unresolved",
    launchId: state.record.launchId, reason, code, attempts });
  return { ok: false, code, state: S.UNRESOLVED };
}

async function retrySettlement(deps, state, reason, evidence) {
  state.claimsStopped = true;
  state.broker?.invalidateAll("retired");
  const intended = intendedTerminalFor(state.record);
  if (state.record.state === S.FAILED) {
    advanceRecord(deps, state, S.UNRESOLVED, { settlement:
      settlementPatch(deps, state, reason, intended,
        state.record.settlement?.attempts ?? 0) });
  }
  // Delivery barrier before any release/close (P1-2).
  const barrierReady = ensureDeliveryBarrier(deps, state);
  // Child: live handle if we have one, else external evidence.
  let exited;
  if (state.child) exited = await terminateAndVerify(state);
  else if (state.record.child) exited = evidence.childExited === true;
  else exited = true;
  if (!exited) {
    return markUnresolved(deps, state, reason, intended,
      RuntimeCode.CHILD_EXIT_UNVERIFIED);
  }
  // Reservation: live handle, else external evidence.
  // An unresolved ambiguous acquire settles only when the
  // live reconciliation cleared it or explicit evidence says
  // so; a restart has no reconciliation running, so the
  // persisted requestId alone never proves "no lease".
  let released = { ok: true };
  if (deliveryBlockOf(state) && state.lease?.lease &&
      !barrierReady) {
    released = { ok: false, code: "delivery_barrier_unavailable" };
  } else if (state.lease?.lease) {
    released = await quiesceAndRelease(state, reason,
      exitProofFor(state, Boolean(state.child || state.record.child)));
  } else if (unresolvedAcquireOf(state) &&
      !(state.lease && !state.lease.unresolvedAcquire) &&
      evidence.unresolvedAcquireSettled !== true) {
    released = { ok: false, code: "lease_acquire_unresolved" };
  } else if (rejectedLeaseOf(state) &&
      evidence.leaseSettled !== true &&
      evidence.rejectedLeaseSettled !== true) {
    released = { ok: false, code: "lease_rejected_unresolved" };
  } else if (state.record.lease) {
    // A durable reservationReleased from the first retire
    // is itself the release proof; retrying settlement for
    // the delivery disposition must not demand it again.
    released = evidence.leaseSettled === true ||
        state.record.settlement?.reservationReleased === true
      ? { ok: true }
      : { ok: false, code: RuntimeCode.LEASE_RELEASE_REFUSED };
  }
  if (!released.ok) {
    return markUnresolved(deps, state, reason, intended,
      released.code, { processOwnershipReleased: exited,
        reservationReleased: false });
  }
  // Exit + release settle process ownership only: an
  // unresolved delivery attempt keeps the record
  // unresolved until canonical reconciliation/handoff.
  const disposition = deliveryDisposition(deps, state, evidence,
    exitProofFor(state, Boolean(state.child || state.record.child)));
  if (disposition?.kind === "pending") {
    return markUnresolved(deps, state, reason, intended,
      disposition.code, { processOwnershipReleased: true,
        reservationReleased: true });
  }
  try { state.connection?.close(); } catch { /* already closed */ }
  advanceRecord(deps, state, intended,
    { settlement: { unresolved: false, reason,
      unresolvedAcquire: null, rejectedLease: null,
      deliveryBlock: deliveryBlockOf(state),
      deliveryDisposition: disposition,
      processOwnershipReleased: true,
      reservationReleased: true } });
  deps.journal.append({ type: intended,
    launchId: state.record.launchId, reason });
  releaseLock(state);
  return { ok: true, state: intended };
}

export async function settleFailed(deps, state, err) {
  const code = err instanceof RuntimeError ? err.code
    : "launch_failed";
  state.claimsStopped = true;
  state.broker?.invalidateAll("launch_failed");
  const exited = await terminateAndVerify(state);
  // Delivery barrier before any release/close (P1-2).
  const barrierReady = ensureDeliveryBarrier(deps, state);
  let released = { ok: true };
  if (deliveryBlockOf(state) && state.lease?.lease &&
      !barrierReady) {
    released = { ok: false, code: "delivery_barrier_unavailable" };
  } else if (state.lease?.lease) {
    // Reservation held while exit is unverified: no
    // successor may overlap a possibly-live child.
    released = exited
      ? await quiesceAndRelease(state, "failed",
          exitProofFor(state, Boolean(state.child)))
      : { ok: false, code: RuntimeCode.CHILD_EXIT_UNVERIFIED };
  }
  if (!state.record || isSettledTerminalRecord(state.record)) {
    return;
  }
  if (exited && released.ok && unresolvedAcquireOf(state)) {
    // No receipt yet and reconciliation still pending: the
    // record stays unresolved, never a clean failed, until
    // the acquire is proven not to own a lease.
    const result = markUnresolved(deps, state, code, S.FAILED,
      "lease_acquire_unresolved");
    deps.journal.append({ type: "failed_unresolved",
      launchId: state.record.launchId, code, leaseReleased: false,
      state: result.state });
    return;
  }
  if (exited && released.ok && deliveryBlockOf(state)) {
    const disposition = deliveryDisposition(deps, state, {},
      exitProofFor(state, Boolean(state.child)));
    if (disposition?.kind === "pending") {
      const result = markUnresolved(deps, state, code, S.FAILED,
        disposition.code, { processOwnershipReleased: true,
          reservationReleased: true });
      deps.journal.append({ type: "failed_unresolved",
        launchId: state.record.launchId, code,
        leaseReleased: true, state: result.state });
      return;
    }
  }
  if (exited && released.ok) {
    advanceRecord(deps, state, S.FAILED, { failureCode: code,
      settlement: { unresolved: false, reason: code,
        unresolvedAcquire: null, rejectedLease: null } });
    deps.journal.append({ type: "failed",
      launchId: state.record.launchId, code, leaseReleased: true });
    releaseLock(state);
  } else {
    const result = markUnresolved(deps, state, code, S.FAILED,
      exited ? released.code : RuntimeCode.CHILD_EXIT_UNVERIFIED);
    deps.journal.append({ type: "failed_unresolved",
      launchId: state.record.launchId, code, leaseReleased: false,
      state: result.state });
  }
}

export async function retireSupervisor(deps, state, reason,
  evidence = {}) {
  if (state.settling) {
    return { ok: false, code: "retirement_in_progress",
      state: state.record?.state ?? null };
  }
  state.settling = true;
  try {
    if (!state.record) {
      releaseLock(state);
      return { ok: true, alreadyClosed: true };
    }
    if (isSettledTerminalRecord(state.record)) {
      releaseLock(state);
      return { ok: true, alreadyClosed: true };
    }
    if (state.record.state === S.UNRESOLVED ||
        state.record.state === S.FAILED ||
        state.record.state === S.CLOSED) {
      return await retrySettlement(deps, state, reason, evidence);
    }
    if (![S.ACTIVE, S.REGISTERED, S.RETIRING]
        .includes(state.record.state)) {
      await settleFailed(deps, state,
        new RuntimeError("retired_before_active"));
      return { ok: state.record.state === S.FAILED,
        state: state.record.state };
    }
    if (state.record.state !== S.RETIRING) {
      advanceRecord(deps, state, S.RETIRING);
    }
    const step = (name) => state.events.push(name);
    step("stop_claims"); state.claimsStopped = true;
    state.broker?.invalidateAll("retired");
    // In-flight delivery includes a composition submission
    // still awaiting its turnId and a forwarded attempt not
    // yet settled/ACKed (P1-R2-2): the wiring tags the exact
    // commandId on the broker submission window, and only an
    // acked/settled/proven outcome clears it. Checking the
    // turnId alone let a replacement launch ACTIVE before
    // the old submission resolved in_doubt.
    const inFlightAttemptId = state.inFlightAttemptId ??
      state.broker?.compositionCommandId ?? null;
    const inFlightTurnId = state.inFlightTurnId ??
      state.broker?.activeTurnId ?? null;
    const submissionInFlight = Boolean(inFlightTurnId ||
      inFlightAttemptId || state.broker?.submitting);
    step(submissionInFlight ? "fence_in_flight"
      : "drain_in_flight");
    if (submissionInFlight) {
      state.queue.blockBinding(bindingKey(state));
      // Retiring mid-submission is delivery uncertainty:
      // raise the durable barrier before terminate/release,
      // unless that exact attempt already settled by
      // canonical receipt (never re-raise a settled attempt).
      const settled = inFlightAttemptId
        ? state.lease?.settledDeliveryAttempt?.(
            inFlightAttemptId)
        : null;
      if (!deliveryBlockOf(state) && !settled) {
        persistDeliveryBlock(deps, state,
          "retirement_in_flight", inFlightTurnId,
          inFlightAttemptId);
      }
    }
    const barrierReady = ensureDeliveryBarrier(deps, state);
    step("close_thread");
    try {
      await state.connection?.closeThread(
        state.record.accepted?.threadId);
    } catch { /* termination below is the hard boundary */ }
    step("terminate_child");
    step("verify_exit");
    const exited = await terminateAndVerify(state);
    if (!exited) {
      return markUnresolved(deps, state, reason, S.CLOSED,
        RuntimeCode.CHILD_EXIT_UNVERIFIED);
    }
    step("quiesce_lease");
    step("release_lease");
    if (deliveryBlockOf(state) && state.lease?.lease &&
        !barrierReady) {
      return markUnresolved(deps, state, reason, S.CLOSED,
        "delivery_barrier_unavailable",
        { processOwnershipReleased: true,
          reservationReleased: false });
    }
    const released = await quiesceAndRelease(state, reason,
      exitProofFor(state, Boolean(state.child)));
    if (!released.ok) {
      return markUnresolved(deps, state, reason, S.CLOSED,
        released.code);
    }
    const disposition = deliveryDisposition(deps, state, evidence,
      exitProofFor(state, Boolean(state.child)));
    if (disposition?.kind === "pending") {
      return markUnresolved(deps, state, reason, S.CLOSED,
        disposition.code, { processOwnershipReleased: true,
          reservationReleased: true });
    }
    try { state.connection?.close(); } catch { /* already closed */ }
    advanceRecord(deps, state, S.CLOSED,
      { settlement: { unresolved: false, reason,
        unresolvedAcquire: null, rejectedLease: null,
        deliveryBlock: deliveryBlockOf(state),
        deliveryDisposition: disposition,
        processOwnershipReleased: true,
        reservationReleased: true } });
    deps.journal.append({ type: "closed",
      launchId: state.record.launchId, reason });
    releaseLock(state);
    return { ok: true, state: S.CLOSED };
  } finally {
    state.settling = false;
  }
}
