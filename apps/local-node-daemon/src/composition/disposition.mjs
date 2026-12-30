// Disposition contract v1 registry (docs/disposition-contract-v1.md).
// Frozen state set from packet R2: changing a state or mapping is a
// contract version bump, not a local tweak. This module is pure data
// + mapping; it performs no I/O and owns no lifecycle.
import { createHash } from "node:crypto";

export const DISPOSITION_CONTRACT_VERSION = 1;

export const Disposition = Object.freeze({
  DELIVERED: "delivered",
  DEFERRED: "deferred",
  DENIED: "denied",
  PROVEN_NOT_SUBMITTED: "proven_not_submitted",
  FAILED_BEFORE_EFFECT: "failed_before_effect",
  ADMITTED_WITHOUT_SUBMIT: "admitted_without_submit",
  EVIDENCE_PENDING: "evidence_pending",
  CANONICAL_PENDING: "canonical_pending",
  IN_DOUBT: "in_doubt",
  ACK_UNKNOWN: "ack_unknown",
});
export const DISPOSITION_STATES = Object.freeze(Object.values(Disposition));

/** Stable reason codes surfaced by the composition (contract §10). */
export const Reason = Object.freeze({
  COMPOSITION_BUSY: "composition_busy",
  MISSING_JOURNAL_OR_ANCHOR: "missing_journal_or_anchor",
  STATE_CORRUPT: "composition_state_corrupt",
  STATE_MISSING: "composition_state_missing",
  S1_REGISTRATION_REQUIRED: "s1_registration_required",
  REGISTRATION_MISMATCH: "composition_registration_mismatch",
  NODE_ID_MISSING: "composition_node_id_missing",
  PROVIDER_SESSION_REF_MISSING: "canonical_provider_session_ref_missing",
  POOL_UNAVAILABLE: "pool_unavailable",
  POOL_SESSION_GENERATION_UNKNOWN: "pool_session_generation_unknown",
  SEAM_UNAVAILABLE: "seam_unavailable",
  NATIVE_UNAVAILABLE: "native_unavailable",
  EXPECTED_BINDING_MISSING: "expected_binding_missing",
  EXPECTED_BINDING_MISMATCH: "expected_binding_mismatch",
  COMPOSITION_CONFIG_MISSING: "composition_config_missing",
  LOCAL_CONFIG_MISSING: "composition_local_config_missing",
  DUPLICATE_COMMAND: "duplicate_command",
  REVOKED_NODE_OPERATOR_PATH: "revoked_node_operator_path",
  ADMISSION_LOOKUP_UNKNOWN: "admission_lookup_unknown",
  JOURNAL_TORN_TAIL: "journal_torn_tail",
  LEASE_RENEWAL_EXHAUSTED: "lease_renewal_exhausted",
  ACK_ENTRY_MISSING: "ack_entry_missing",
  ACK_INTENT_WRITE_FAILED: "ack_intent_write_failed",
  ACK_INTENT_CONFLICT: "ack_intent_conflict",
  ACK_INTENT_UNBOUND: "ack_intent_unbound",
  ACK_BINDING_MISMATCH: "ack_binding_mismatch",
  ACK_COMPLETION_WRITE_FAILED: "ack_completion_write_failed",
});

/**
 * Deterministic command identity, minted once per server attempt.
 * The same attempt yields the same command across restarts, so
 * admission lookup/replay after a crash reuses the original identity;
 * two attempts can never share a command (contract §2).
 */
export function commandIdFor(registrationId, attemptId) {
  const hex = createHash("sha256")
    .update(`kanso-daemon-command-v1|${registrationId}|${attemptId}`, "utf8")
    .digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8), hex.slice(8, 12), `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`, hex.slice(20, 32),
  ].join("-");
}
export const correlationIdFor = (commandId) => `corr:${commandId}`;
export const evidenceIdFor = (commandId) => `ev:${commandId}`;

/**
 * Map one sidecar AttemptRunResult to the contract disposition.
 * `hold` is the canonical confirmer's last hold record for the
 * command ({code, dispositionState, evidencePending}) when present:
 * it distinguishes evidence_pending from canonical_pending and
 * preserves denied/deferred instead of flattening them (contract §10).
 */
export function classifySidecarResult(result, hold = null) {
  if (!result || typeof result !== "object") {
    return { disposition: Disposition.CANONICAL_PENDING, code: "sidecar_result_unknown", ackable: false };
  }
  if (result.status === "settled") {
    switch (result.disposition) {
      case "delivered":
        return { disposition: Disposition.DELIVERED, code: "delivered", ackable: true };
      case "reconciled_not_injected":
      case "aborted_before_effect":
        return { disposition: Disposition.PROVEN_NOT_SUBMITTED, code: result.disposition, ackable: false };
      case "deferred":
        return { disposition: Disposition.DEFERRED, code: "deferred", ackable: false };
      default:
        return { disposition: Disposition.FAILED_BEFORE_EFFECT, code: result.disposition ?? "failed_before_effect", ackable: false };
    }
  }
  if (result.status === "in_doubt") {
    return { disposition: Disposition.IN_DOUBT, code: hold?.code ?? "in_doubt", ackable: false };
  }
  if (result.status === "canonical_pending") {
    if (hold?.dispositionState) {
      return { disposition: hold.dispositionState, code: hold.code, ackable: false };
    }
    return {
      disposition: hold?.evidencePending
        ? Disposition.EVIDENCE_PENDING : Disposition.CANONICAL_PENDING,
      code: hold?.code ?? `canonical_pending:${result.disposition ?? "unknown"}`,
      ackable: false,
    };
  }
  // hold_unknown: admission outcome unknown locally. A proven grant
  // makes it admitted_without_submit; anything else stays held.
  if (hold?.dispositionState) {
    return { disposition: hold.dispositionState, code: hold.code, ackable: false };
  }
  return {
    disposition: Disposition.CANONICAL_PENDING,
    code: hold?.code ?? Reason.ADMISSION_LOOKUP_UNKNOWN,
    ackable: false,
  };
}

/** Terminal for this attempt: no further daemon action except ACK. */
export function isTerminalDisposition(disposition) {
  return [
    Disposition.DELIVERED,
    Disposition.PROVEN_NOT_SUBMITTED,
    Disposition.FAILED_BEFORE_EFFECT,
  ].includes(disposition);
}
