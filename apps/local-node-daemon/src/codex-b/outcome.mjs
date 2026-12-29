// Outcome mapping to the KANSO contract (spec §8.1, §8.3).
// Upstream outcome names never appear in canonical evidence; this
// table is the only translation, and it is for the sidecar: the
// wrapper reports an observation outcome and never performs the
// state transition, settlement or ACK itself. Delivered, completed
// and done are three separate milestones — none implies the next.
import { Outcome } from "./contract.mjs";

const TABLE = Object.freeze({
  [Outcome.READY]: Object.freeze({
    kansoState: "queued",
    retryable: true,
    attemptBurned: false,
  }),
  [Outcome.REFUSED]: Object.freeze({
    kansoState: "failed",
    retryable: false,
    attemptBurned: false,
  }),
  [Outcome.WAITING]: Object.freeze({
    kansoState: "deferred",
    retryable: true,
    attemptBurned: false,
  }),
  // Retry exists only for a transient error proven not submitted.
  [Outcome.RETRY]: Object.freeze({
    kansoState: "queued",
    retryable: true,
    attemptBurned: false,
  }),
  // Submitted into the session, receipt not yet observed: not
  // delivered, and not retryable — resubmitting could duplicate.
  [Outcome.SUBMITTED]: Object.freeze({
    kansoState: "submitted",
    retryable: false,
    attemptBurned: true,
  }),
  [Outcome.DELIVERED]: Object.freeze({
    kansoState: "delivered",
    retryable: false,
    attemptBurned: true,
  }),
  // Ambiguous submit: blocks requeue/claim/wake/fallback until
  // reconcile by evidence or audited manual disposition.
  [Outcome.IN_DOUBT]: Object.freeze({
    kansoState: "in_doubt",
    retryable: false,
    attemptBurned: true,
  }),
});

export function mapOutcome(outcome) {
  const row = TABLE[outcome];
  if (!row) throw new TypeError(`unknown wrapper outcome: ${outcome}`);
  return { outcome, ...row };
}

/**
 * Completion is reported separately from delivery. A turn that
 * entered the session but failed to complete (the observed
 * DELIVERY_OBSERVED/COMPLETION_FAILED case) stays delivered with a
 * failed disposition — never done, never a delivery failure, and
 * never a reason to inject the same message again.
 */
export function classifyCompletion({ delivered, completion }) {
  if (!delivered) {
    return { kansoState: "in_doubt", disposition: "unproven" };
  }
  switch (completion) {
    case "completed":
      return { kansoState: "delivered", disposition: "completed" };
    case "failed":
      return { kansoState: "delivered", disposition: "completion_failed" };
    case "approval_pending":
      return { kansoState: "delivered", disposition: "approval_pending" };
    case "approval_rejected":
      return { kansoState: "delivered", disposition: "approval_rejected" };
    default:
      return { kansoState: "delivered", disposition: "processing" };
  }
}
