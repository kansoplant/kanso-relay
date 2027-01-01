// Send deadline arithmetic for the helper facade.
//
// The wrapper runs finalGate + consumePermit immediately before
// the spawn; the helper request carries that gate's validUntilMs.
// This JS budget min(SEND_TIMEOUT_MS, (validUntilMs - nowMs) / 2)
// is only a stricter pre-spawn check. The native helper does not
// mirror the halving: it recomputes phase timeouts from the
// absolute validUntilMs after connect and gates the turn/start
// write itself on now < validUntilMs (send_gate.rs). A computed
// timeout under the 1s floor never starts — JS refuses
// permit_expired before spawn.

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
