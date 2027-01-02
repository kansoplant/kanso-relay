// Delivery-uncertainty disposition over the durable
// binding barrier (P1-2, plan v0.7 §9.1; split from
// supervisor-settlement.mjs for ES-21). Child exit and
// reservation release settle process ownership only; a
// delivery attempt settles solely by exact canonical
// receipt through the barrier authority, or an approved
// conditional handoff naming that exact attempt. Evidence
// objects alone never settle — the verifier decides.
export const deliveryBlockOf = (state) =>
  state.deliveryBlock ?? state.record?.deliveryBlock ?? null;

/**
 * Ensure the durable binding barrier names this exact
 * delivery attempt before release/close (P1-2). True when
 * the barrier already carries it (handoff/settled replay
 * included) or the lease port raises it now.
 */
export function ensureDeliveryBarrier(deps, state) {
  const block = deliveryBlockOf(state);
  if (!block) return true;
  const barrier = state.lease?.deliveryBarrier?.() ?? null;
  if (barrier?.attempts?.some((a) =>
      a.attemptId === block.attemptId &&
      a.launchId === block.launchId)) return true;
  if (state.lease?.settledDeliveryAttempt?.(block.attemptId)) {
    return true;
  }
  if (!state.lease?.lease) return false;
  try {
    return state.lease.markDeliveryUnresolved({
      attemptId: block.attemptId, reason: block.code,
      turnId: block.turnId ?? null })?.ok === true;
  } catch { return false; }
}

/**
 * Canonical disposition for the delivery block, if any:
 * exact receipt settlement through the barrier authority,
 * an approved/claimed conditional handoff over the exact
 * attempt, or a settled tombstone replay. Evidence objects
 * alone never settle — the barrier verifier decides.
 */
export function deliveryDisposition(deps, state, evidence = {},
  exitProof = null) {
  const block = deliveryBlockOf(state);
  if (!block) return null;
  const exact = { attemptId: block.attemptId,
    launchId: block.launchId, accountId: block.accountId,
    epoch: block.epoch };
  if (evidence.deliveryReceipt) {
    const settled = state.lease?.settleDelivery({
      ...exact, receipt: evidence.deliveryReceipt,
      exitProof });
    if (settled?.ok) {
      return { kind: "reconciled", ...exact,
        receiptId: evidence.deliveryReceipt.receiptId };
    }
    return { kind: "pending",
      code: settled?.code ?? "delivery_reconciliation_pending" };
  }
  if (evidence.handoffApproval) {
    const approved = state.lease?.approveDeliveryHandoff(
      evidence.handoffApproval);
    if (!approved?.ok) {
      return { kind: "pending",
        code: approved?.code ?? "handoff_invalid" };
    }
  }
  const barrier = state.lease?.deliveryBarrier?.() ?? null;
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
  const tombstone =
    state.lease?.settledDeliveryAttempt?.(block.attemptId);
  if (tombstone && tombstone.launchId === block.launchId &&
      tombstone.accountId === block.accountId &&
      tombstone.epoch === block.epoch) {
    return { kind: "reconciled", ...exact,
      receiptId: tombstone.receiptId };
  }
  return { kind: "pending",
    code: "delivery_reconciliation_pending" };
}


/**
 * Composition attempt tracker (P1-R2-2): the production
 * path delivers through composition -> OwnedDeliveryTransport,
 * never raw supervisor.deliver(), so this binds the exact
 * composition commandId to the same durable binding barrier
 * the raw path raises. Submission start tags the broker
 * submission window (settlement fences on it even before a
 * turnId exists); forwarded/ambiguous transport outcomes and
 * in_doubt/ack_unknown runOnce results raise the barrier
 * before any release/close; only acked/settled/idle or a
 * proven-not-submitted outcome clears the attempt.
 * Canonical/evidence pending keeps the tag so retirement
 * barriers it first. Settlement of the barrier attempt
 * stays exact canonical-receipt/handoff authority only —
 * the tracker never clears a raised barrier, and a settled
 * attempt is never re-raised. No replay anywhere here.
 */
export function createCompositionAttemptTracker({
  binding, getBroker, getLaunchId, getCurrentReservation,
  barrierFor, settledAttempt, markDeliveryUnresolved,
}) {
  let attempt = null;

  function raiseBarrier(code) {
    if (!attempt?.commandId) return false;
    if (attempt.barrierRaised) return true;
    try {
      const existing = barrierFor(binding);
      if (existing?.attempts?.some((a) =>
          a.attemptId === attempt.commandId &&
          a.launchId === attempt.launchId)) {
        attempt.barrierRaised = true;
        return true;
      }
      if (settledAttempt(binding, attempt.commandId)) {
        attempt.barrierRaised = true;
        return true;
      }
      const leaseId =
        getCurrentReservation()?.reservation?.reservationId ??
        attempt.reservationId;
      const marked = markDeliveryUnresolved({
        leaseId, attemptId: attempt.commandId,
        reason: code ?? "delivery_in_doubt",
        turnId: attempt.turnId ?? null });
      attempt.barrierRaised = marked?.ok === true;
    } catch { attempt.barrierRaised = false; }
    return attempt.barrierRaised;
  }

  function clear(commandId) {
    if (attempt?.commandId === commandId) attempt = null;
    const broker = getBroker();
    if (broker?.compositionCommandId === commandId) {
      broker.compositionCommandId = null;
    }
  }

  return Object.freeze({
    get attempt() { return attempt; },
    raiseBarrier,

    submissionStarted({ commandId } = {}) {
      // A prior forwarded attempt must never be silently
      // overwritten by a new submission: barrier it first.
      if (attempt && attempt.commandId !== commandId &&
          attempt.phase !== "submitting") {
        raiseBarrier("delivery_in_doubt");
      }
      const current = getCurrentReservation();
      attempt = {
        commandId, turnId: null, phase: "submitting",
        launchId: getLaunchId(),
        reservationId:
          current?.reservation?.reservationId ?? null,
        accountId: current?.account?.accountId ?? null,
        epoch: current?.reservation?.epoch ?? null,
        barrierRaised: false,
      };
      const broker = getBroker();
      if (broker) broker.compositionCommandId = commandId;
      broker?.beginSubmission?.();
    },

    turnStarted(turnId, { commandId } = {}) {
      if (attempt?.commandId === commandId) {
        attempt.turnId = turnId;
        attempt.phase = "forwarded";
      }
      const broker = getBroker();
      if (broker?.beginTurn) broker.beginTurn(turnId);
      else broker?.beginSubmission?.({ turnId });
    },

    submissionAmbiguous({ commandId, code, turnId } = {}) {
      if (attempt?.commandId === commandId) {
        attempt.phase = "ambiguous";
        attempt.turnId = turnId ?? attempt.turnId;
        raiseBarrier(code);
      }
    },

    submissionAborted(code, { commandId, outcome } = {}) {
      getBroker()?.abortSubmission?.(code);
      if (outcome === "proven") clear(commandId);
    },

    turnSettled(turnId, { commandId, outcome } = {}) {
      getBroker()?.endTurn?.(turnId);
      if (attempt?.commandId === commandId &&
          outcome === "submitted") {
        attempt.phase = "submitted_unacked";
      }
    },

    // runOnce threw after forwarding: delivery uncertainty,
    // barrier before the error propagates to the caller.
    runOnceFailed(err) {
      if (attempt && attempt.phase !== "submitting") {
        attempt.phase = "ambiguous";
        raiseBarrier(err?.code ?? "delivery_in_doubt");
      }
    },

    settleRunOnce(result) {
      if (!attempt) return result;
      if (result?.commandId &&
          result.commandId !== attempt.commandId) {
        if (attempt.phase !== "submitting") {
          raiseBarrier("delivery_in_doubt");
        }
        return result;
      }
      if (result?.state === "acked" ||
          result?.state === "settled" ||
          result?.state === "idle") {
        // Once the barrier is raised the tag stays, so
        // retirement persists the delivery block and the
        // disposition stays pending until canonical
        // receipt/handoff; composition ACK alone never
        // clears a raised barrier.
        if (!attempt.barrierRaised) clear(attempt.commandId);
        return result;
      }
      if (result?.disposition === "in_doubt" ||
          result?.disposition === "ack_unknown" ||
          result?.state === "ack_unknown" ||
          attempt.phase === "ambiguous") {
        attempt.phase = "ambiguous";
        raiseBarrier(result?.code ?? result?.disposition ??
          "delivery_in_doubt");
      }
      return result;
    },
  });
}
