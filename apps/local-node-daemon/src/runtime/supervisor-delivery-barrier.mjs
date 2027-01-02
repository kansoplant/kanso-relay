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

