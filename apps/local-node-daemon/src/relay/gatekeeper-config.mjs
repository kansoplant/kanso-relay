// Gatekeeper config (one-message plan v3 §1, P1): the operator
// declaration that bounds a single_route daemon to ONE cumulative
// claim for exactly one run ID, across restarts. Declaring it is
// what turns the budget on; the exact-run procedure requires it,
// and a config that declares it but cannot build the gatekeeper
// holds before any claim (never silently ungated). Unknown fields
// are rejected; no secret lives here (ids, epoch, deadline only).
//
// `budgetRoot` is required and must be an absolute path: the fixed,
// protected directory that owns the one-claim budget record for
// this run. It is declared in the approved config itself, never
// derived from where the --config file happens to sit, so copying
// the config to another directory cannot mint a fresh budget for
// the same run ID. Production additionally requires it to be the
// directory holding the continuity anchor (the authoritative
// continuity record), so relocating the budget alone — without
// also moving the anchor/journal, which breaks continuity and
// holds before claim — is rejected before journal open.
import { isAbsolute, win32 } from "node:path";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Absolute on either platform family: the config is authored for
// the machine that runs it, and a relative root would silently
// re-anchor to the --config location — exactly the reset vector
// this field exists to close.
const isAbsolutePath = (v) =>
  typeof v === "string" && v === v.trim() && v !== "" &&
  (isAbsolute(v) || win32.isAbsolute(v));

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const invalid = () => fail("relay_config_gatekeeper_invalid");
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const ALLOWED = new Set([
  "runId", "maxClaims", "expectedSenderAgentId", "expectedMessageId",
  "expectedRouteEpoch", "sessionGeneration", "deadlineAt",
  "budgetRoot", "statePath", "ingressMaxSnapshotAgeMs",
]);

/**
 * Validate the optional `gatekeeper` object. Returns null when
 * undeclared (existing single_route behaviour is unchanged; the
 * one-message exact-run procedure is what mandates declaring it).
 * When declared it is only meaningful on the admission_required
 * route, so mode must be single_route and a registration must be
 * pinned — anything else fails closed at config time.
 */
export function validateGatekeeperConfig(raw, {
  mode, recipientAgentId, registrationId,
} = {}) {
  if (raw === undefined || raw === null) return null;
  if (!isPlain(raw)) invalid();
  for (const k of Object.keys(raw)) {
    if (!ALLOWED.has(k)) fail("relay_config_unknown_field");
  }
  if (mode !== "single_route" || !registrationId) invalid();
  if (!UUID.test(raw.runId ?? "")) invalid();
  // The budget is exactly one claim; a larger value would widen
  // the approved one-message window, so it is not configurable.
  if (raw.maxClaims !== undefined && raw.maxClaims !== 1) invalid();
  if (!UUID.test(raw.expectedSenderAgentId ?? "")) invalid();
  if (raw.expectedSenderAgentId === recipientAgentId) invalid();
  if (raw.expectedMessageId !== undefined && raw.expectedMessageId !== null &&
      !UUID.test(raw.expectedMessageId)) invalid();
  if (!Number.isInteger(raw.expectedRouteEpoch) ||
      raw.expectedRouteEpoch < 1) invalid();
  if (!Number.isInteger(raw.sessionGeneration) ||
      raw.sessionGeneration < 1) invalid();
  if (typeof raw.deadlineAt !== "string" ||
      !Number.isFinite(Date.parse(raw.deadlineAt))) invalid();
  if (!isAbsolutePath(raw.budgetRoot)) invalid();
  if (raw.statePath !== undefined &&
      (typeof raw.statePath !== "string" || raw.statePath.trim() === "")) {
    invalid();
  }
  const ingressMaxSnapshotAgeMs = raw.ingressMaxSnapshotAgeMs ?? 30000;
  if (!Number.isInteger(ingressMaxSnapshotAgeMs) ||
      ingressMaxSnapshotAgeMs < 1000 || ingressMaxSnapshotAgeMs > 300000) {
    invalid();
  }
  return Object.freeze({
    // Run ID is the budget identity; normalize case so the same
    // UUID written differently is the same budget, never a fresh one.
    runId: raw.runId.toLowerCase(),
    maxClaims: 1,
    expectedSenderAgentId: raw.expectedSenderAgentId,
    expectedMessageId: raw.expectedMessageId ?? null,
    expectedRouteEpoch: raw.expectedRouteEpoch,
    sessionGeneration: raw.sessionGeneration,
    deadlineAt: new Date(raw.deadlineAt).toISOString(),
    budgetRoot: raw.budgetRoot,
    statePath: raw.statePath ?? null,
    ingressMaxSnapshotAgeMs,
  });
}
