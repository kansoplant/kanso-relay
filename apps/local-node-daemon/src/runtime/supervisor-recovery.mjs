// Restart recovery/reconciliation (plan v0.7 §4). A new
// supervisor never mints, acquires or spawns past a prior
// launch whose ownership is unproven: blocking priors are
// persisted `unresolved` first, and settle only on explicit
// evidence that the child exited and the reservation is
// settled. The lifetime lock is taken over only on proven
// prior-owner death (registry.recoverLock).
import { RuntimeCode, fail, isNonEmptyString }
  from "./errors.mjs";
import {
  LifecycleState as S, transitionRecord, isBlockingPriorRecord,
} from "./lifecycle.mjs";
import { intendedTerminalFor } from "./supervisor-state.mjs";

export function markPriorUnresolved(deps, prior) {
  const settlement = { unresolved: true,
    intendedTerminal: intendedTerminalFor(prior),
    reason: prior.settlement?.reason ??
      "prior_launch_unreconciled",
    child: prior.child ?? null,
    lease: prior.lease ?? prior.settlement?.lease ?? null,
    deliveryBlock: prior.deliveryBlock ??
      prior.settlement?.deliveryBlock ?? null,
    unresolvedAcquire:
      prior.settlement?.unresolvedAcquire ?? null,
    rejectedLease: prior.settlement?.rejectedLease ?? null,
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

/**
 * Settle one prior rejected reservation without its token
 * (never persisted): the group registry is the authority —
 * the exact account must currently hold no reservation.
 * Only pre-spawn priors (no child) qualify; a still-held
 * reservation (unresolved/quarantined in the registry) or
 * an ambiguous acquire with no receipt stays blocking:
 * local reservation creation is not replayable by
 * requestId, so ambiguity settles only on explicit
 * operator evidence through recover(reconcile), never by
 * assumption. True only on registry proof.
 */
export async function attemptRejectedLeaseSettlement(deps, prior) {
  const settlement = prior.settlement ?? {};
  const rejected = settlement.rejectedLease ?? null;
  if (prior.child || !rejected) return false;
  const client = deps.leaseClient;
  const accountId = rejected.accountId ?? null;
  if (!isNonEmptyString(accountId) ||
      typeof client?.profile !== "function") return false;
  try {
    const inspected = await client.profile(accountId);
    return inspected?.ok === true &&
      inspected.accountId === accountId &&
      inspected.reserved === false;
  } catch { return false; }
}

/**
 * Delivery disposition for a prior launch through the
 * lease client's barrier authority (P1-2): canonical
 * receipt settlement, approved/claimed conditional
 * handoff, or settled tombstone — exact attempt only.
 * Returns disposition object or null when still pending.
 */
export function priorDeliveryDisposition(deps, prior,
  evidence = {}) {
  const block = prior.deliveryBlock ??
    prior.settlement?.deliveryBlock ?? null;
  if (!block) return null;
  const client = deps.leaseClient;
  const exact = { attemptId: block.attemptId,
    launchId: block.launchId, accountId: block.accountId,
    epoch: block.epoch };
  if (evidence.deliveryReceipt &&
      typeof client?.settleBarrier === "function") {
    const settled = client.settleBarrier({ ...exact,
      receipt: evidence.deliveryReceipt,
      exitProof: evidence.exitProof ??
        (evidence.childExited === true
          ? { verified: true } : null) });
    if (settled?.ok) {
      return { kind: "reconciled", ...exact,
        receiptId: evidence.deliveryReceipt.receiptId };
    }
    return null;
  }
  if (evidence.handoffApproval &&
      typeof client?.approveHandoff === "function") {
    if (!client.approveHandoff(evidence.handoffApproval)?.ok) {
      return null;
    }
  }
  const barrier = client?.barrierStatus?.() ?? null;
  if (barrier && ["handoff_approved", "handoff_claimed"]
      .includes(barrier.state) &&
      barrier.handoff?.attempts?.some((a) =>
        a.attemptId === block.attemptId &&
        a.launchId === block.launchId &&
        a.accountId === block.accountId &&
        a.epoch === block.epoch)) {
    return { kind: "handoff_quarantined", ...exact,
      toAccountId: barrier.handoff.toAccountId,
      toEpoch: barrier.handoff.toEpoch,
      approvalId: barrier.handoff.approvalId ?? null };
  }
  const tombstone = client?.settledAttempt?.(block.attemptId);
  if (tombstone && tombstone.launchId === block.launchId &&
      tombstone.accountId === block.accountId &&
      tombstone.epoch === block.epoch) {
    return { kind: "reconciled", ...exact,
      receiptId: tombstone.receiptId };
  }
  return null;
}

function settlePriorRecord(deps, unresolved, disposition,
  reason) {
  const terminal = intendedTerminalFor(unresolved);
  deps.registry.saveLaunch(transitionRecord(unresolved,
    terminal, { settlement: { unresolved: false,
      reconciled: true, intendedTerminal: terminal,
      unresolvedAcquire: null, rejectedLease: null,
      deliveryBlock: unresolved.deliveryBlock ??
        unresolved.settlement?.deliveryBlock ?? null,
      deliveryDisposition: disposition ?? null,
      reason } }, deps.now()), deps.now());
  return terminal;
}

/**
 * Startup recovery under the lifetime lock, before mint/
 * acquire: blocking priors that are only a rejected
 * reservation get one bounded settlement attempt;
 * proven ones settle to their intended terminal, the rest
 * stay unresolved and block (assertNoBlockingPriors).
 */
export async function recoverRejectedPriors(deps) {
  const settled = [];
  for (const prior of deps.registry.listLaunches()) {
    if (!isBlockingPriorRecord(prior)) continue;
    // Approved handoff / settled tombstone over the exact
    // delivery attempt reconciles the prior record so the
    // replacement launch may mint (and claim the handoff
    // at reservation); anything else stays blocking.
    const disposition = priorDeliveryDisposition(deps, prior);
    if (disposition) {
      const unresolved = markPriorUnresolved(deps, prior);
      settlePriorRecord(deps, unresolved, disposition,
        disposition.kind === "handoff_quarantined"
          ? "delivery_handoff_quarantined"
          : "delivery_reconciled");
      settled.push(prior.launchId);
      continue;
    }
    if (!prior.settlement?.rejectedLease &&
        !prior.settlement?.unresolvedAcquire) continue;
    const unresolved = markPriorUnresolved(deps, prior);
    if (!await attemptRejectedLeaseSettlement(deps, unresolved)) {
      continue;
    }
    const terminal = intendedTerminalFor(unresolved);
    deps.registry.saveLaunch(transitionRecord(unresolved,
      terminal, { settlement: { unresolved: false,
        reconciled: true, intendedTerminal: terminal,
        unresolvedAcquire: null, rejectedLease: null,
        reason: "rejected_reservation_reconciled" } },
      deps.now()), deps.now());
    settled.push(prior.launchId);
  }
  if (settled.length > 0) {
    deps.journal.append(
      { type: "rejected_lease_recovery", settled });
  }
  return settled;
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
    let disposition = priorDeliveryDisposition(deps, unresolved);
    if (reconcile) {
      try {
        const verdict = await reconcile(structuredClone(unresolved));
        disposition ??= priorDeliveryDisposition(
          deps, unresolved, verdict ?? {});
        settled = verdict?.childExited === true &&
          verdict?.leaseSettled === true &&
          (!unresolved.settlement?.unresolvedAcquire ||
            verdict?.unresolvedAcquireSettled === true) &&
          (!unresolved.settlement?.rejectedLease ||
            verdict?.rejectedLeaseSettled === true ||
            verdict?.leaseSettled === true);
      } catch { settled = false; }
    }
    // Delivery uncertainty needs its own exact disposition;
    // childExited+leaseSettled evidence alone never settles
    // it (P1-2).
    const hasDelivery = Boolean(unresolved.deliveryBlock ??
      unresolved.settlement?.deliveryBlock);
    if (hasDelivery && !disposition) settled = false;
    // Barrier disposition already verified exit/process
    // release (handoff) or exit+receipt (settlement).
    if (disposition) settled = true;
    if (!settled && !unresolved.child && !hasDelivery) {
      settled = await attemptRejectedLeaseSettlement(
        deps, unresolved);
    }
    if (settled) {
      settlePriorRecord(deps, unresolved, disposition,
        "recovered");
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
