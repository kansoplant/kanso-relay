// Serial delivery semantics (plan v0.5 §2/§6). v1 frozen
// limits: one serial owned session per agent binding, global
// in-flight = 1, server FIFO exactly as-is (no urgent lane),
// claim only when ready to submit. The 25s per-delivery spawn
// grant cap from PR #131 is retained: a grant never extends
// past it, however far the lease deadline sits.
import {
  SEND_SPAWN_GRANT_MAX_MS, spawnGrantValidUntilMs,
} from "../codex-seam/send-deadline.mjs";
import { RuntimeCode } from "./errors.mjs";

export const DELIVERY_GRANT_MAX_MS = SEND_SPAWN_GRANT_MAX_MS; // 25_000

/** Issue the per-delivery grant deadline, capped at 25s. */
export function issueDeliveryGrant({ validUntilMs, nowMs }) {
  const grantValidUntilMs = spawnGrantValidUntilMs(validUntilMs, nowMs);
  if (grantValidUntilMs === null) {
    return { ok: false, code: RuntimeCode.DELIVERY_GRANT_EXPIRED };
  }
  return { ok: true, grantValidUntilMs,
    grantMs: grantValidUntilMs - nowMs };
}

export const DeliveryOutcome = Object.freeze({
  SUBMITTED: "submitted",
  PROVEN_NOT_SUBMITTED: "proven_not_submitted",
  IN_DOUBT: "in_doubt",
});

/**
 * Classify a delivery attempt honestly. A retained
 * send_if_loaded probe returning Ok(false) — before any turn
 * frame is forwarded — is proven-not-submitted evidence, not
 * in_doubt. Only a forwarded frame without a confirmed turn
 * is in_doubt; a confirmed turn is submitted.
 */
export function classifyDeliveryOutcome({
  probeOkFalse = false, frameForwarded = false,
  turnConfirmed = false,
} = {}) {
  if (turnConfirmed) return DeliveryOutcome.SUBMITTED;
  if (probeOkFalse && !frameForwarded) {
    return DeliveryOutcome.PROVEN_NOT_SUBMITTED;
  }
  if (!frameForwarded) return DeliveryOutcome.PROVEN_NOT_SUBMITTED;
  return DeliveryOutcome.IN_DOUBT;
}

/**
 * Global in-flight = 1 FIFO queue, serial per binding. Tasks
 * run strictly in enqueue order (server FIFO preserved; no
 * priority preemption). A binding settled in_doubt is blocked:
 * later work for that binding is refused, never resubmitted
 * past uncertainty, while other bindings keep flowing.
 */
export class SerialDeliveryQueue {
  #tail = Promise.resolve();
  #blockedBindings = new Set();
  #inFlight = 0;
  #depth = 0; // accepted, unfinished (running + waiting)
  #maxPending;
  maxObservedInFlight = 0;

  // Bounded backlog: work is claimed only when ready to submit,
  // so the supervisor runs maxPending 0 (no speculative claimed
  // backlog); overflow is deferred, never queued silently.
  constructor({ maxPending = 1 } = {}) {
    this.#maxPending = Number.isInteger(maxPending) &&
      maxPending >= 0 ? maxPending : 1;
  }

  get inFlight() { return this.#inFlight; }
  get pending() { return Math.max(0, this.#depth - this.#inFlight); }
  get busy() { return this.#depth > 0; }
  isBlocked(bindingKey) { return this.#blockedBindings.has(bindingKey); }
  blockBinding(bindingKey) { this.#blockedBindings.add(bindingKey); }
  blockedBindings() { return [...this.#blockedBindings]; }

  enqueue(bindingKey, task) {
    if (this.#blockedBindings.has(bindingKey)) {
      return Promise.resolve({
        ok: false, code: RuntimeCode.BINDING_BLOCKED_IN_DOUBT,
        outcome: DeliveryOutcome.IN_DOUBT,
      });
    }
    if (this.#depth >= 1 + this.#maxPending) {
      return Promise.resolve({
        ok: false, code: RuntimeCode.DELIVERY_QUEUE_FULL,
        deferred: true,
        outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED,
      });
    }
    this.#depth += 1;
    const run = async () => {
      // Re-check at run time: an earlier task on this binding
      // may have settled in_doubt while this one queued.
      if (this.#blockedBindings.has(bindingKey)) {
        this.#depth -= 1;
        return { ok: false, code: RuntimeCode.BINDING_BLOCKED_IN_DOUBT,
          outcome: DeliveryOutcome.IN_DOUBT };
      }
      this.#inFlight += 1;
      this.maxObservedInFlight =
        Math.max(this.maxObservedInFlight, this.#inFlight);
      try {
        const result = await task();
        if (result?.outcome === DeliveryOutcome.IN_DOUBT) {
          this.#blockedBindings.add(bindingKey);
        }
        return result;
      } finally {
        this.#inFlight -= 1;
        this.#depth -= 1;
      }
    };
    const result = this.#tail.then(run, run);
    // Keep the chain alive whatever one task does.
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
}
