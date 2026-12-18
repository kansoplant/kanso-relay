// Relay-side wrappers the M9 spec requires around Better Auth.
// Spike implementations, proven by run.mjs with a fake clock + bypass tests.
// Slice 1 ports these into Nest guards/interceptors; shapes stay the same.

export const ABSOLUTE_CAP_MS = 30 * 24 * 3600e3; // spec: 30d absolute cap
export const STEP_UP_FRESH_MS = 5 * 60e3; // spec: sensitive action step-up < 5 min
const PRIVILEGED = new Set(["owner", "admin"]);

// Injectable clock so tests can travel in time without waiting.
export function makeClock(start = Date.now()) {
  let offset = 0;
  return {
    now: () => start + offset,
    advance: (ms) => { offset += ms; },
  };
}

// Relay-owned records, deliberately outside library tables.
export function makeRelayStore() {
  return {
    roles: new Map(), // userId -> role (Relay table, never from client)
    stepUp: new Map(), // sessionId -> { at, method } set ONLY after TOTP verify
  };
}

// Wrapper 1 — absolute expiry on every authenticated route.
// Library idle-refresh extends expiresAt past createdAt+cap; Relay rejects
// and revokes once the cap passes, whatever the library says.
export async function enforceAbsoluteExpiry({ session, clock, revoke }) {
  if (!session) return { ok: true };
  const created = new Date(session.createdAt).getTime();
  if (clock.now() - created > ABSOLUTE_CAP_MS) {
    await revoke(session.token);
    return { ok: false, code: "absolute_expiry" };
  }
  return { ok: true };
}

// Wrapper 2 — step-up binding. Proof is a Relay record keyed by session id,
// written only by recordStepUp after a successful TOTP verify. Client claims
// (headers/body) are never read here.
export function recordStepUp(store, sessionId, clock, method = "totp") {
  store.stepUp.set(sessionId, { at: clock.now(), method });
}
export function hasFreshStepUp(store, sessionId, clock) {
  const rec = store.stepUp.get(sessionId);
  return !!rec && clock.now() - rec.at <= STEP_UP_FRESH_MS;
}

// Wrapper 3 — privileged gate. Owner/admin sessions need a fresh Relay
// step-up regardless of sign-in method (Google sign-in skips library TOTP).
export function privilegedGate({ store, userId, sessionId, clock }) {
  const role = store.roles.get(userId) ?? "participant";
  if (!PRIVILEGED.has(role)) return { ok: true, role };
  if (hasFreshStepUp(store, sessionId, clock)) return { ok: true, role };
  return { ok: false, role, code: "step_up_required" };
}
