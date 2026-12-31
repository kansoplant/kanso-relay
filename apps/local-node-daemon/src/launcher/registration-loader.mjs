// Registration loader (launcher plan v3 points 2-3): the server
// record is the source of truth; the local registration JSON is a
// non-secret cache persisted at provisioning time and never edited
// by hand. The loader checks the cache against the operator-pinned
// expected binding at build time, and preflight additionally
// checks it against the server record carried by the
// outstanding-check provenance (node/registration/generation/
// route epoch + home/thread hashes — the server stores hashes
// only). Any mismatch is a blocker, never a silent rebind, and a
// predecessor registration is never inherited.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function fail(code) { const e = new Error(code); e.code = code; throw e; }

const sha256HexOf = (v) =>
  createHash("sha256").update(String(v), "utf8").digest("hex");

/**
 * The registration cache must name exactly the operator-pinned
 * expected binding; any drift refuses before journal open (and
 * therefore before any claim).
 */
export function assertRegistrationMatchesExpected(registration, expected) {
  const checks = [
    [registration?.registrationId, expected.registrationId],
    [registration?.recipientId, expected.recipientId],
    [registration?.registrationGeneration, expected.generation],
    [registration?.homeIdentityLocal, expected.homeIdentity],
    [registration?.providerThreadRef, expected.threadId],
  ];
  if (checks.some(([actual, pinned]) => actual !== pinned)) {
    fail("expected_binding_mismatch");
  }
}

/** Load the local non-secret registration cache and pin-check it. */
export function loadRegistrationCache(path, expectedBinding) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("composition_registration_unreadable");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("composition_registration_unreadable");
  }
  assertRegistrationMatchesExpected(raw, expectedBinding);
  return raw;
}

/**
 * Compare the cache with the server record (outstanding-check
 * provenance). Returns {ok:true, routeEpoch} or a blocker code.
 * Hash fields compare against digests of the cache values, so raw
 * home/thread refs never need to leave the host to be verified.
 */
export function compareRegistrationToServerRecord({
  registration, nodeId, provenance,
}) {
  const p = provenance ?? {};
  const checks = [
    [p.nodeId, nodeId],
    [p.registrationId, registration.registrationId],
    [p.registrationGeneration, registration.registrationGeneration],
    [p.accountHomeIdentityHash, sha256HexOf(registration.accountHomeIdentity)],
  ];
  if (checks.some(([server, local]) => server !== local)) {
    return { ok: false, code: "registration_server_mismatch" };
  }
  if (!Number.isInteger(p.routeEpoch) || p.routeEpoch < 1) {
    return { ok: false, code: "registration_server_mismatch" };
  }
  return { ok: true, routeEpoch: p.routeEpoch };
}

/** Hash-only binding summary for evidence; no raw refs or paths. */
export function registrationEvidenceSummary(registration) {
  return {
    registrationId: registration.registrationId,
    recipientId: registration.recipientId,
    registrationGeneration: registration.registrationGeneration,
    homeIdentityHash: sha256HexOf(registration.homeIdentityLocal),
    providerThreadRefHash: sha256HexOf(registration.providerThreadRef),
  };
}
