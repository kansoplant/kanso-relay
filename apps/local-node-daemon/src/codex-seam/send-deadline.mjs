// Send deadline arithmetic for the helper facade.
//
// The wrapper runs finalGate + consumePermit immediately before
// the spawn; the helper request carries that gate's validUntilMs.
// The upstream send budget is min(SEND_TIMEOUT_MS,
// (validUntilMs - nowMs) / 2): halving leaves the second half of
// the validity window for the upstream start_turn, which gets a
// fresh timeout of its own. A computed timeout under the 1s
// floor never starts — JS refuses permit_expired before spawn
// and the helper re-checks before proxying.

/** Upstream send budget cap; the deadline may only shorten it. */
export const SEND_TIMEOUT_MS = 20_000;
/** A send whose computed timeout is under this floor never starts. */
export const SEND_TIMEOUT_FLOOR_MS = 1_000;

/**
 * Timeout for a final-gate deadline, or null when the deadline
 * is missing, expired, or too close to start safely.
 */
export function sendTimeoutMs(validUntilMs, nowMs) {
  if (!Number.isFinite(validUntilMs) || !Number.isFinite(nowMs)) {
    return null;
  }
  const timeout = Math.min(
    SEND_TIMEOUT_MS, Math.floor((validUntilMs - nowMs) / 2));
  return timeout >= SEND_TIMEOUT_FLOOR_MS ? timeout : null;
}
