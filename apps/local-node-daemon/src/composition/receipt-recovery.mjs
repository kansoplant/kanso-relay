// G7 digest-only receipt recovery (gate-closure plan work unit
// 3): for an in_doubt attempt, re-observe the exact receipt from
// the receipt anchor persisted before the send — no payload, no
// lease, no resubmit, no replacement permit. An exact match
// reconciles through the existing exact-receipt path (evidence ->
// settled -> ACK); no anchor or any mismatch returns null and
// recovery keeps the in_doubt block.
import {
  receiptAnchorMatchesBinding, receiptDigestProof,
} from "./receipt-anchor.mjs";
import { receiptRecoveryDecision } from "./disposition-v2.mjs";

/**
 * ctx: {store, wrapper, sidecar, ackSettledDelivered}.
 * Returns null (stay in_doubt), {settled:true} (reconciled +
 * ACK proven), or {settled:false, result} (canonical pending).
 */
export async function tryReceiptRecovery(attempt, ctx) {
  const anchor = ctx.store.receiptAnchorFor(attempt.commandId);
  if (!anchor || !receiptAnchorMatchesBinding(anchor, attempt.binding)) {
    return null;
  }
  // Anchor digests must be internally exact before any observe.
  const proof = receiptDigestProof(anchor);
  if (!receiptRecoveryDecision(proof, proof).ok) return null;
  if (!ctx.wrapper?.observeDigest) return null;
  let observation;
  try {
    observation = await ctx.wrapper.observeDigest({ anchor });
  } catch {
    return null;
  }
  if (observation.outcome !== "delivered" ||
      observation.evidence?.evidenceId !== anchor.evidenceId ||
      !observation.receipt?.eventId) {
    return null;
  }
  let result;
  try {
    result = await ctx.sidecar.reconcileInDoubt(attempt.commandId, {
      kind: "exact_receipt",
      evidenceId: anchor.evidenceId,
      receiptRef: observation.receipt.eventId,
    });
  } catch {
    return null;
  }
  if (result.status !== "settled" || result.disposition !== "delivered") {
    return { settled: false, result };
  }
  const ack = await ctx.ackSettledDelivered(attempt.binding);
  return { settled: ack.state === "acked", result, ack };
}
