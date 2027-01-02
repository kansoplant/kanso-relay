// Reservation ownership transitions (plan v0.7
// §4/§9.1/§9.4), split from the
// registry (ES-21/ES-22): the registry owns the transaction
// boundary (durable locks, latest-revision re-read, publish)
// and identity/selection/reserve; this module owns what a
// reservation may become. Every function runs inside the
// registry transaction for the reservation's group, re-found
// at the latest revision. Owned transitions (heartbeat,
// child-created, activate) fence on the exact owner+epoch;
// settlement transitions (release, unresolved, barrier)
// fence on epoch only, so a recovered owner can settle a
// proven-dead owner's attempt — never adopt it.
import {
  markBarrierProcessReleased, raiseBarrier,
} from "./account-group-barrier.mjs";
import { reservationLockPath } from "./account-group-state.mjs";
import { restoreAccountStatus }
  from "./account-group-status.mjs";

const clone = (v) => v == null ? v : structuredClone(v);

function reservationTx(ctx, reservationId, epoch,
  { owned = false } = {}, fn) {
  const located = ctx.locate(reservationId);
  if (!located) return { ok: false, code: "reservation_fencing" };
  return ctx.transact([located.group], () => {
    const group = located.group;
    const state = ctx.states.get(group.groupId);
    const reservation = Object.values(state.reservations)
      .find((r) => r.reservationId === reservationId);
    if (!reservation ||
        (epoch !== null && reservation.epoch !== epoch)) {
      return { ok: false, code: "reservation_fencing" };
    }
    if (owned && reservation.owner?.ownerId &&
        reservation.owner.ownerId !== ctx.ownerId) {
      return { ok: false, code: "reservation_fencing" };
    }
    return fn({ group, state, reservation });
  });
}

export function heartbeatTx(ctx, { reservationId, epoch }) {
  return reservationTx(ctx, reservationId, epoch,
    { owned: true }, ({ group, state, reservation }) => {
      if (reservation.state === "unresolved") {
        return { ok: false, code: "reservation_unresolved" };
      }
      const account = group.accounts.find(
        (a) => a.accountId === reservation.accountId);
      if (!group.enabled) {
        return { ok: false, code: "account_group_disabled" };
      }
      if (!account?.enabled) {
        return { ok: false, code: "account_disabled" };
      }
      const status = state.accounts[reservation.accountId]
        ?.status;
      if (status === "quarantined") {
        return { ok: false, code: "account_quarantined" };
      }
      if (status === "disabled") {
        return { ok: false, code: "account_disabled" };
      }
      reservation.heartbeatAtMs = ctx.now();
      ctx.markDirty(group);
      return { ok: true, reservation: clone(reservation) };
    });
}

export function markChildCreatedTx(ctx, { reservationId, epoch }) {
  return reservationTx(ctx, reservationId, epoch,
    { owned: true }, ({ group, reservation }) => {
      reservation.childCreated = true;
      reservation.state = "child_created";
      ctx.markDirty(group);
      return { ok: true, reservation: clone(reservation) };
    });
}

export function markActivatedTx(ctx, { reservationId, epoch }) {
  return reservationTx(ctx, reservationId, epoch,
    { owned: true }, ({ group, reservation }) => {
      reservation.activated = true;
      reservation.state = "active";
      ctx.markDirty(group);
      return { ok: true, reservation: clone(reservation) };
    });
}

function markUnresolvedLocked(ctx,
  { group, state, reservation }, attemptId, reason) {
  reservation.state = "unresolved";
  reservation.reason = reason ?? "settlement_unresolved";
  if (attemptId) reservation.attemptId = attemptId;
  ctx.accountState(state, reservation.accountId).status =
    "quarantined";
  raiseBarrier(state, reservation, reservation.reason,
    ctx.now(), attemptId);
  ctx.markDirty(group);
  return { ok: false, code: "reservation_unresolved",
    reservation: clone(reservation) };
}

/**
 * Release only on verified exit: {verified:true} after
 * verifyExit, or {childCreated:false} proving no child was
 * ever spawned. Anything else quarantines + barriers.
 */
export function releaseTx(ctx, { reservationId, epoch, exitProof }) {
  return reservationTx(ctx, reservationId, epoch, {}, (tx) => {
    const { group, state, reservation } = tx;
    const proven = exitProof?.verified === true ||
      (reservation.childCreated !== true &&
        exitProof?.childCreated === false);
    if (!proven) {
      return markUnresolvedLocked(ctx, tx, null, "exit_unverified");
    }
    delete state.reservations[reservation.accountId];
    ctx.unlinkLockIf(
      reservationLockPath(group, reservation.accountId),
      reservationId);
    // Exit proof releases process ownership only: a
    // delivery barrier attempt stays unresolved and its
    // account stays quarantined until canonical
    // reconciliation or conditional handoff (P1-2).
    const barrier = markBarrierProcessReleased(
      state, reservation, exitProof, ctx.now());
    restoreAccountStatus(state, reservation.accountId,
      ctx.now());
    ctx.markDirty(group);
    return { ok: true, released: true,
      reservation: clone(reservation),
      barrier: barrier ? clone(barrier) : null };
  });
}

/** Unresolved settlement: quarantine + binding barrier. */
export function markUnresolvedTx(ctx,
  { reservationId, attemptId = null, reason }) {
  if (!ctx.locate(reservationId)) {
    return { ok: false, code: "reservation_unknown" };
  }
  return reservationTx(ctx, reservationId, null, {},
    (tx) => markUnresolvedLocked(ctx, tx, attemptId, reason));
}
