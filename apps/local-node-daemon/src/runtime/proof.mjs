// owned_launch_ack adapter-proof type (plan v0.5 §4). The owned
// launch proves: retained child handle + creation identity, the
// provider thread acknowledgement, and loaded-list membership.
// It does NOT prove effective model/policy settings, and it must
// never be relabelled envProvenance=verified to pass the PR #131
// validators — this type has its own validator, versioned with
// the registry/config schemas.
import { sha256HexOf } from "../launcher/evidence.mjs";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";

export const OWNED_LAUNCH_ACK_TYPE = "owned_launch_ack";
export const OWNED_LAUNCH_ACK_VERSION = 1;
export const RUNTIME_SCHEMA_VERSION = 1;

export const providerThreadRefHash = (threadId) =>
  sha256HexOf(String(threadId));

export function buildOwnedLaunchAck({
  launchId, child, threadId, loadedThreadIds, requested, nowMs,
}) {
  const proof = {
    type: OWNED_LAUNCH_ACK_TYPE,
    version: OWNED_LAUNCH_ACK_VERSION,
    schemaVersion: RUNTIME_SCHEMA_VERSION,
    launchId,
    pid: child?.pid ?? null,
    creationIdentity: child?.creationIdentity ?? null,
    jobAssigned: child?.jobAssigned === true,
    providerThreadRefHash: isNonEmptyString(threadId)
      ? providerThreadRefHash(threadId) : null,
    threadAcknowledged: isNonEmptyString(threadId),
    threadLoaded: Array.isArray(loadedThreadIds) &&
      loadedThreadIds.includes(threadId),
    // Requested facts stay labelled requested; effective
    // settings are explicitly not observed.
    requested: {
      model: requested?.model ?? null,
      policy: requested?.policy ?? null,
      accountId: requested?.accountId ?? null,
      groupId: requested?.groupId ?? null,
      homeIdentity: requested?.homeIdentity ?? null,
      accountHomeIdentity:
        requested?.accountHomeIdentity ?? null,
      homeRef: requested?.homeRef ?? null,
      homeBareName: requested?.homeBareName ?? null,
      codexHome: requested?.codexHome ?? null,
    },
    effectiveSettings: "not_observed",
    acknowledgedAtMs: nowMs,
  };
  const verdict = validateOwnedLaunchAck(proof, { launchId, threadId });
  if (!verdict.ok) fail(RuntimeCode.PROOF_INVALID, verdict.code);
  return Object.freeze(proof);
}

/**
 * Validate a proof, optionally bound to an expected launch and
 * thread. Any claim of verified env provenance or observed
 * effective settings invalidates the proof outright.
 */
export function validateOwnedLaunchAck(proof, expected = {}) {
  const bad = (code) => ({ ok: false, code });
  if (!isPlainObject(proof)) return bad("proof_not_object");
  if (proof.type !== OWNED_LAUNCH_ACK_TYPE) return bad("proof_type");
  if (proof.version !== OWNED_LAUNCH_ACK_VERSION) {
    return bad("proof_version");
  }
  if (proof.schemaVersion !== RUNTIME_SCHEMA_VERSION) {
    return bad("proof_schema_version");
  }
  if (!isNonEmptyString(proof.launchId)) return bad("proof_launch");
  if (expected.launchId && proof.launchId !== expected.launchId) {
    return bad("proof_launch_mismatch");
  }
  if (!Number.isInteger(proof.pid) || proof.pid < 1) {
    return bad("proof_pid");
  }
  if (!isNonEmptyString(proof.creationIdentity)) {
    return bad("proof_creation_identity");
  }
  if (proof.jobAssigned !== true) return bad("proof_job");
  if (!/^[0-9a-f]{64}$/.test(proof.providerThreadRefHash ?? "")) {
    return bad("proof_thread_hash");
  }
  if (expected.threadId &&
      proof.providerThreadRefHash !==
        providerThreadRefHash(expected.threadId)) {
    return bad("proof_thread_mismatch");
  }
  if (proof.threadAcknowledged !== true ||
      proof.threadLoaded !== true) {
    return bad("proof_thread_not_loaded");
  }
  if (proof.effectiveSettings !== "not_observed") {
    return bad("proof_effective_settings_claimed");
  }
  if (proof.envProvenance === "verified" ||
      proof.claimsEffectiveSettings === true) {
    return bad("proof_provenance_claimed");
  }
  if (!Number.isFinite(proof.acknowledgedAtMs)) {
    return bad("proof_time");
  }
  return { ok: true };
}
