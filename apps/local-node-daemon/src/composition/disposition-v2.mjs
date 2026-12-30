// Disposition contract v2 — G1–G7 closure logic (plan v3 §2, 2026-12-30).
//
// Pure, dependency-free reference implementation of the client-side
// rules in docs/disposition-contract-v2.md. It builds and validates
// the exact requests/results for the seven gaps that v1 §9 left open
// and decides fail-closed holds. It performs no I/O: callers retain
// payloads durably, POST byte-identical replays, and journal outcomes
// exactly as v1 §1/§3 require. Nothing here ACKs, resubmits, or
// synthesizes success; every ambiguity returns a hold disposition.

export const HOLD = Object.freeze({
  CANONICAL_PENDING: "canonical_pending",
  EVIDENCE_PENDING: "evidence_pending",
  IN_DOUBT: "in_doubt",
  ACK_UNKNOWN: "ack_unknown",
});

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const isDigest = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

function requireBinding(binding, fields) {
  if (!binding || typeof binding !== "object") return "binding_missing";
  for (const f of fields) if (!isNonEmptyString(binding[f])) return `binding_missing:${f}`;
  return null;
}

const BINDING_FIELDS = [
  "deliveryId", "attemptId", "commandId", "registrationId", "claimLeaseId",
];

// --- G1: post-claim defer/release -------------------------------------
// Race-safe release exists only before inject_started is durable.
// After that point zero-send can no longer be proven locally, so a
// defer request must never be built; the attempt holds in_doubt.
export function buildDeferRequest(binding, { reason, notBeforeMs, injectStarted } = {}) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return { ok: false, hold: HOLD.CANONICAL_PENDING, code: bad };
  if (injectStarted) return { ok: false, hold: HOLD.IN_DOUBT, code: "defer_after_inject_started" };
  if (!["busy", "quota", "not_ready"].includes(reason)) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "defer_reason_invalid" };
  }
  if (!Number.isFinite(notBeforeMs) || notBeforeMs < 0) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "defer_not_before_invalid" };
  }
  return {
    ok: true,
    method: "POST",
    path: `/deliveries/${binding.deliveryId}/attempts/${binding.attemptId}/defer`,
    auth: "node",
    idempotencyKey: `${binding.commandId}:defer`,
    body: {
      commandId: binding.commandId,
      registrationId: binding.registrationId,
      claimLeaseId: binding.claimLeaseId,
      reason,
      notBeforeMs,
    },
  };
}

// A defer only restores retry budget when the server proves all of:
// released to pending, attempt_count restored, next_retry_at set.
// Anything less (including a bare 200) keeps canonical_pending.
export function validateDeferResult(binding, result) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return { ok: false, hold: HOLD.CANONICAL_PENDING, code: bad };
  if (!result || result.attemptId !== binding.attemptId
      || result.deliveryId !== binding.deliveryId
      || result.commandId !== binding.commandId) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "defer_result_binding_mismatch" };
  }
  if (result.queueState !== "pending" || result.attemptCountRestored !== true
      || !isNonEmptyString(result.nextRetryAt)
      || typeof result.idempotentReplay !== "boolean") {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "defer_result_unproven" };
  }
  return { ok: true, disposition: "deferred", ack: false, retryBudgetRestored: true };
}

// --- G2: canonical confirm for non-evidence dispositions --------------
// Covers deferred / aborted_before_effect / denied /
// proven_not_submitted without an admissionId — the cases evidence
// kinds cannot express. Queue effect is fixed per disposition; a
// result claiming any other effect is a conflict, not success.
export const CONFIRM_QUEUE_EFFECT = Object.freeze({
  deferred: "pending",
  aborted_before_effect: "pending",
  proven_not_submitted: "pending",
  denied: "claimed",
});

export function buildDispositionConfirm(binding, { disposition, reasonCode } = {}) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return { ok: false, hold: HOLD.CANONICAL_PENDING, code: bad };
  if (!(disposition in CONFIRM_QUEUE_EFFECT)) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "confirm_disposition_unmappable" };
  }
  if (!isNonEmptyString(reasonCode)) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "confirm_reason_missing" };
  }
  return {
    ok: true,
    method: "POST",
    path: `/deliveries/${binding.deliveryId}/attempts/${binding.attemptId}/disposition-confirm`,
    auth: "node",
    idempotencyKey: `${binding.commandId}:confirm:${disposition}`,
    body: {
      commandId: binding.commandId,
      registrationId: binding.registrationId,
      claimLeaseId: binding.claimLeaseId,
      disposition,
      reasonCode,
    },
  };
}

export function validateDispositionConfirm(binding, disposition, result) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return { ok: false, hold: HOLD.CANONICAL_PENDING, code: bad };
  if (!result || result.attemptId !== binding.attemptId
      || result.commandId !== binding.commandId
      || result.disposition !== disposition
      || result.queueState !== CONFIRM_QUEUE_EFFECT[disposition]
      || typeof result.idempotentReplay !== "boolean") {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "confirm_result_unproven" };
  }
  // Denied stays claimed under the lease: confirm records the
  // disposition, it does not release or ACK the entry.
  return { ok: true, disposition, ack: false, queueState: result.queueState };
}

// --- G3: outstanding enumeration + continuity -------------------------
// Pre-claim gate: a complete, single-snapshot enumeration for the
// caller's registration plus a matching journal continuity anchor.
// A fresh empty journal, a partial page set, or a snapshot version
// change mid-pagination proves nothing and blocks the claim.
export function outstandingGate({ pages, journalAnchor } = {}) {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "outstanding_enumeration_missing" };
  }
  const versions = new Set(pages.map((p) => p?.snapshotVersion));
  if (versions.size !== 1 || !isNonEmptyString([...versions][0])) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "outstanding_snapshot_inconsistent" };
  }
  const last = pages[pages.length - 1];
  if (last.nextCursor !== null) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "outstanding_pagination_incomplete" };
  }
  const anchor = pages[0]?.continuityAnchor;
  if (!anchor || !journalAnchor
      || anchor.journalId !== journalAnchor.journalId
      || anchor.lastSeq !== journalAnchor.lastSeq
      || anchor.lastHash !== journalAnchor.lastHash) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "continuity_anchor_mismatch" };
  }
  const open = pages.flatMap((p) => p.attempts ?? [])
    .filter((a) => ["admitted", "in_doubt", "canonical_pending", "ack_pending"].includes(a.state));
  if (open.length > 0) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "outstanding_attempts_present", count: open.length };
  }
  return { ok: true, outstanding: 0, snapshotVersion: [...versions][0] };
}

// --- G4: ACK-status lookup ---------------------------------------------
// Side-effect-free own-entry lookup. Only an acked result carrying
// batch + ackedAt proves completion; claimed proves not-acked and
// permits exactly one lookup-gated re-ACK of the same batch/entry.
export function ackStatusDecision(binding, status) {
  const bad = requireBinding(binding, ["deliveryId", "claimLeaseId"]);
  if (bad) return { ok: false, hold: HOLD.ACK_UNKNOWN, code: bad };
  if (!status || status.deliveryId !== binding.deliveryId) {
    return { ok: false, hold: HOLD.ACK_UNKNOWN, code: "ack_status_binding_mismatch" };
  }
  if (status.queueState === "acked") {
    if (status.batchId !== binding.claimLeaseId || !isNonEmptyString(status.ackedAt)) {
      return { ok: false, hold: HOLD.ACK_UNKNOWN, code: "ack_status_unproven" };
    }
    return { ok: true, action: "complete", ack: false };
  }
  if (status.queueState === "claimed" && status.batchId === binding.claimLeaseId) {
    return { ok: true, action: "reack_once", ack: true };
  }
  return { ok: false, hold: HOLD.ACK_UNKNOWN, code: `ack_status_${status.queueState ?? "unknown"}` };
}

// --- G5: claim/grant provenance ----------------------------------------
// Server-bound fields must be present and equal local expectation;
// fields the server does not return are labelled local provenance
// and can never be presented as server proof (v1 §1.6).
export const SERVER_PROVENANCE_FIELDS = Object.freeze([
  "nodeId", "registrationId", "registrationGeneration", "messageId",
  "deliveryId", "attemptId", "routeEpoch", "accountHomeIdentity",
]);

export function provenanceCheck(expected, serverFields) {
  const provenance = {};
  for (const f of SERVER_PROVENANCE_FIELDS) {
    const serverValue = serverFields?.[f];
    if (serverValue === undefined || serverValue === null) {
      provenance[f] = "local";
      continue;
    }
    if (String(serverValue) !== String(expected?.[f])) {
      return { ok: false, hold: HOLD.CANONICAL_PENDING, code: `provenance_mismatch:${f}`, provenance };
    }
    provenance[f] = "server";
  }
  const localOnly = SERVER_PROVENANCE_FIELDS.filter((f) => provenance[f] === "local");
  return { ok: true, provenance, localOnly, fullyServerBound: localOnly.length === 0 };
}

// --- G6: evidence thread/session-ref alignment -------------------------
// If provisioning stored a thread hash, evidence must carry the
// matching thread ref or the server holds binding_mismatch. Decide
// before claim, not after submit: misaligned provisioning blocks.
export function evidenceRefGate({ storedThreadHash, evidenceThreadRef, threadRefDigest, providerSessionRef } = {}) {
  if (!isNonEmptyString(providerSessionRef)) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "provider_session_ref_missing" };
  }
  if (isNonEmptyString(storedThreadHash)) {
    if (!isNonEmptyString(evidenceThreadRef) || threadRefDigest !== storedThreadHash) {
      return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "evidence_thread_ref_misaligned" };
    }
    return { ok: true, threadRefMode: "hash_bound" };
  }
  if (isNonEmptyString(evidenceThreadRef)) {
    return { ok: false, hold: HOLD.CANONICAL_PENDING, code: "evidence_thread_ref_unexpected" };
  }
  return { ok: true, threadRefMode: "null_by_design" };
}

// --- G7: receipt recovery after restart (digest-only) ------------------
// Payload and rollout snapshot are never retained. Recovery compares
// digests journaled before submit against a digest-only receipt
// proof; any missing/mismatched digest stays in_doubt. This never
// authorizes a resubmit or a replacement permit.
export function receiptRecoveryDecision(journal, proof) {
  const fields = ["commandId", "correlationId", "contentDigest", "threadRefDigest", "homeDigest", "rolloutDigest"];
  if (!journal || !proof) return { ok: false, hold: HOLD.IN_DOUBT, code: "receipt_proof_missing" };
  for (const f of fields) {
    const expected = journal[f];
    const actual = proof[f];
    const digestField = f.endsWith("Digest");
    if (!isNonEmptyString(expected) || !isNonEmptyString(actual)
        || (digestField && (!isDigest(expected) || !isDigest(actual)))
        || expected !== actual) {
      return { ok: false, hold: HOLD.IN_DOUBT, code: `receipt_proof_mismatch:${f}` };
    }
  }
  return { ok: true, action: "reconcile_delivered", ack: false };
}

// --- Pre-claim gate across G1–G7 (plan v3 §0/§2.2) --------------------
// A mandatory gap still open blocks before claim and before any
// route change. Owner-accepted risk must name the gap explicitly;
// a blanket acceptance does not open the gate.
export function dispositionGate(gapStates, ownerAccepted = []) {
  const gaps = ["G1", "G2", "G3", "G4", "G5", "G6", "G7"];
  const accepted = new Set(ownerAccepted);
  const blockers = gaps.filter((g) => {
    const s = gapStates?.[g];
    if (s === "closed" || s === "not_applicable") return false;
    if (s === "owner_risk" && accepted.has(g)) return false;
    return true;
  });
  return { ok: blockers.length === 0, blockers };
}
