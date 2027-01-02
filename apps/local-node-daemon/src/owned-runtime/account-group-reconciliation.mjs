// Canonical reconciliation + conditional handoff over the
// account-group registry state (plan v0.7 §9.1, split from
// account-group-registry.mjs for ES-21). The registry owns
// groups/state/persistence/lock files and passes them as a
// context; this module owns the settlement verdicts:
//
// - Settlement: exact attempt/launch/epoch/account plus a
//   structured canonical receipt verified by the injected
//   authority, and exit proof before any reservation/lock
//   is deleted. A bare receipt never deletes ownership
//   while a child may live; verified exit alone releases
//   only process ownership, the attempt stays unresolved.
// - Handoff: exact old attempt set, exact replacement
//   account/next-epoch, old process ownership already
//   released, approval verified by the injected authority.
// - Authority facts: current enabled/quarantined/barrier
//   verdict for one reservation, rechecked at claim and
//   final-frame gates (P1-5).
import { reservationLockPath }
  from "./account-group-state.mjs";
import { restoreAccountStatus }
  from "./account-group-status.mjs";
import {
  approveHandoffIn, barrierBlockerIn, normalizeBarrier,
  removeBarrierAttempt, validateBarrierSettlement,
} from "./account-group-barrier.mjs";
import { holdAttemptsFromBarrier }
  from "./account-machine-delivery-hold.mjs";

export function barrierBlockerFor(ctx, binding, opts = {}) {
  ctx.refresh();
  for (const group of ctx.groups()) {
    const blocker = barrierBlockerIn(
      ctx.states.get(group.groupId), binding, opts);
    if (blocker) return blocker;
  }
  return null;
}

export function barrierFor(ctx, binding) {
  ctx.refresh();
  for (const group of ctx.groups()) {
    const barrier = normalizeBarrier(
      ctx.states.get(group.groupId), binding);
    if (barrier) return structuredClone(barrier);
  }
  return null;
}

export function settledAttemptFor(ctx, binding, attemptId) {
  ctx.refresh();
  for (const group of ctx.groups()) {
    const settled = ctx.states.get(group.groupId)
      .settledAttempts?.[attemptId];
    if (settled?.binding === binding) {
      return structuredClone(settled);
    }
  }
  return null;
}

export function accountAuthorityFacts(ctx, reservationId) {
  const found = ctx.findReservation(reservationId);
  if (!found) return null;
  const { group, state, reservation } = found;
  const account = group.accounts.find(
    (a) => a.accountId === reservation.accountId);
  return {
    groupId: group.groupId, accountId: reservation.accountId,
    launchId: reservation.launchId, epoch: reservation.epoch,
    groupEnabled: group.enabled === true,
    accountEnabled: account?.enabled === true,
    status: state.accounts[reservation.accountId]?.status ??
      "login_required",
    reservationState: reservation.state,
    barrierBlocker: barrierBlockerIn(
      state, reservation.binding, {
        accountId: reservation.accountId,
        launchId: reservation.launchId,
        epoch: reservation.epoch }),
  };
}

export function settleBarrier(ctx, binding, args = {}) {
  ctx.refresh();
  for (const group of ctx.groups()) {
    const state = ctx.states.get(group.groupId);
    const tombstone = state.settledAttempts?.[args.attemptId];
    if (tombstone?.binding === binding &&
        tombstone.launchId === args.launchId &&
        tombstone.accountId === args.accountId &&
        tombstone.epoch === args.epoch &&
        args.receipt?.receiptId === tombstone.receiptId) {
      return { ok: true, settled: true, alreadySettled: true,
        accountId: args.accountId };
    }
    const barrier = normalizeBarrier(state, binding);
    if (!barrier) continue;
    // Process-only attempt (crash/unverified exit, no
    // delivery uncertainty): verified exit proof alone
    // settles it; no canonical receipt is invented.
    const processAttempt = barrier.attempts.find((a) =>
      a.kind === "process" &&
      a.attemptId === args.attemptId &&
      a.launchId === args.launchId &&
      a.accountId === args.accountId &&
      a.epoch === args.epoch);
    if (processAttempt) {
      const reservation = state.reservations[args.accountId];
      const same = reservation &&
        reservation.launchId === args.launchId &&
        reservation.epoch === args.epoch;
      const proven = args.exitProof?.verified === true ||
        ((same ? reservation.childCreated
          : processAttempt.childCreated) !== true &&
          args.exitProof?.childCreated === false);
      if (!proven) {
        return { ok: false,
          code: "reconciliation_exit_unproven" };
      }
      if (same) {
        delete state.reservations[args.accountId];
        ctx.unlinkLockIf(
          reservationLockPath(group, args.accountId),
          reservation.reservationId ??
            processAttempt.reservationId);
      }
      removeBarrierAttempt(state, binding, processAttempt);
      restoreAccountStatus(state, args.accountId, ctx.now());
      ctx.markDirty(group);
      return { ok: true, settled: true,
        accountId: args.accountId,
        barrier: barrierFor(ctx, binding) };
    }
    const result = validateBarrierSettlement(
      state, binding, args, ctx.verifyReceipt);
    if (!result.ok) return result;
    const { attempt } = result;
    const reservation = state.reservations[attempt.accountId];
    const sameReservation = reservation &&
      reservation.launchId === attempt.launchId &&
      reservation.epoch === attempt.epoch;
    const exitProof = args.exitProof ?? null;
    const exitProven = exitProof?.verified === true ||
      (attempt.childCreated === false &&
        exitProof?.childCreated === false) ||
      (sameReservation &&
        reservation.childCreated !== true &&
        exitProof?.childCreated === false);
    if ((sameReservation ||
        attempt.processOwnership !== "released") &&
        !exitProven) {
      return { ok: false, code: "reconciliation_exit_unproven" };
    }
    if (sameReservation) {
      delete state.reservations[attempt.accountId];
      ctx.unlinkLockIf(
        reservationLockPath(group, attempt.accountId),
        reservation.reservationId ?? attempt.reservationId);
    }
    removeBarrierAttempt(state, binding, attempt);
    state.settledAttempts ??= {};
    state.settledAttempts[attempt.attemptId] = {
      binding, attemptId: attempt.attemptId,
      launchId: attempt.launchId,
      accountId: attempt.accountId, epoch: attempt.epoch,
      receiptId: result.receipt.receiptId,
      outcome: result.receipt.outcome,
      settledAtMs: ctx.now(),
    };
    restoreAccountStatus(state, attempt.accountId, ctx.now());
    ctx.markDirty(group);
    return { ok: true, settled: true,
      accountId: attempt.accountId,
      barrier: barrierFor(ctx, binding) };
  }
  return { ok: false, code: "reconciliation_barrier_unknown" };
}

export function approveHandoff(ctx, binding, args = {}) {
  ctx.refresh();
  for (const group of ctx.groups()) {
    const state = ctx.states.get(group.groupId);
    if (!normalizeBarrier(state, binding)) continue;
    const to = group.accounts.find(
      (a) => a.accountId === args.toAccountId);
    if (!group.enabled || !to?.enabled ||
        args.toEpoch !== ctx.nextEpoch(
          group.groupId, args.toAccountId)) {
      return { ok: false, code: "handoff_invalid" };
    }
    const result = approveHandoffIn(state, binding, args,
      ctx.now(), ctx.verifyHandoff);
    if (result.ok) {
      ctx.markDirty(group);
      return { ok: true,
        barrier: structuredClone(result.barrier) };
    }
    return result;
  }
  return { ok: false, code: "reconciliation_barrier_unknown" };
}

/** Raise the machine-catalog delivery hold from one
 * group's barrier state. The caller must already hold
 * that group's mutation lock with `state` read inside it
 * (load does; syncDeliveryHolds transacts), so the
 * barrier snapshot and the derived catalog publication
 * serialize with canonical settlement under the same
 * group-lock -> catalog-lock order: a pre-settlement
 * snapshot can never resurrect a settled attempt's hold
 * (P2-R4-1). Materializes the hold for legacy barriers
 * and crashes between barrier publish and hold raise, so
 * verified process exit can never reopen a binding whose
 * delivery is still unresolved (P1-R3-1). */
export function syncGroupDeliveryHolds(ctx, group, state,
  binding = null) {
  for (const name of Object.keys(state?.barriers ?? {})) {
    if (binding !== null && name !== binding) continue;
    const attempts = holdAttemptsFromBarrier(
      normalizeBarrier(state, name), group);
    if (attempts.length > 0) {
      ctx.machineCatalog.raiseDeliveryHold(
        { binding: name, attempts });
    }
  }
}

/** Backfill delivery holds (one binding, or all) from
 * the latest published group state: each group is
 * re-read inside its mutation lock before raising, never
 * from a cached snapshot taken before a settlement. */
export function syncDeliveryHolds(ctx, binding = null) {
  for (const group of ctx.groups()) {
    ctx.transact([group], () => syncGroupDeliveryHolds(
      ctx, group, ctx.states.get(group.groupId), binding));
  }
}
