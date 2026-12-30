// Disposition contract v2 — G1–G7 closure logic (plan v3 §2, 2026-12-30).
//
// Pure, dependency-free client rules for docs/disposition-contract-v2.md:
// builds/validates the exact G1–G7 requests/results, decides fail-closed
// holds, performs no I/O. Nothing here ACKs, resubmits, or synthesizes
// success. All inputs are schema-validated first (plain objects, exact
// result binding, own-key enums, ISO timestamps, digest shape); malformed
// input is a hold, never a throw and never a silent pass.

export const HOLD = Object.freeze({
  CANONICAL_PENDING: "canonical_pending",
  EVIDENCE_PENDING: "evidence_pending",
  IN_DOUBT: "in_doubt",
  ACK_UNKNOWN: "ack_unknown",
});

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;
const isDigest = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isTimestamp = (v) =>
  typeof v === "string"
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v)
  && Number.isFinite(Date.parse(v));

function requireBinding(binding, fields) {
  if (!isPlainObject(binding)) return "binding_missing";
  for (const f of fields) if (!isNonEmptyString(binding[f])) return `binding_missing:${f}`;
  return null;
}

// A result must echo the full binding; another registration/lease proves nothing.
function resultBindingMatches(binding, result) {
  return isPlainObject(result) && BINDING_FIELDS.every((f) => result[f] === binding[f]);
}

const BINDING_FIELDS = ["deliveryId", "attemptId", "commandId", "registrationId", "claimLeaseId"];

const hold = (kind, code, extra = {}) => ({ ok: false, hold: kind, code, ...extra });

// --- G1: post-claim defer/release -------------------------------------
// Release exists only before inject_started is durable, stated explicitly:
// only `injectStarted === false` builds; `true`, missing, or non-boolean
// values cannot prove zero-send and hold in_doubt.
const DEFER_REASONS = new Set(["busy", "quota", "not_ready"]);

export function buildDeferRequest(binding, options = {}) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return hold(HOLD.CANONICAL_PENDING, bad);
  const { reason, notBeforeMs, injectStarted } = isPlainObject(options) ? options : {};
  if (injectStarted === true) return hold(HOLD.IN_DOUBT, "defer_after_inject_started");
  if (injectStarted !== false) return hold(HOLD.IN_DOUBT, "defer_inject_state_unproven");
  if (!DEFER_REASONS.has(reason)) {
    return hold(HOLD.CANONICAL_PENDING, "defer_reason_invalid");
  }
  if (!Number.isSafeInteger(notBeforeMs) || notBeforeMs < 0) {
    return hold(HOLD.CANONICAL_PENDING, "defer_not_before_invalid");
  }
  return {
    ok: true,
    method: "POST",
    path: `/deliveries/${encodeURIComponent(binding.deliveryId)}`
      + `/attempts/${encodeURIComponent(binding.attemptId)}/defer`,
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

// Retry budget is restored only on exact binding + `deferred` + pending +
// attemptCountRestored + nextRetryAt; anything less keeps canonical_pending.
export function validateDeferResult(binding, result) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return hold(HOLD.CANONICAL_PENDING, bad);
  if (!resultBindingMatches(binding, result)) {
    return hold(HOLD.CANONICAL_PENDING, "defer_result_binding_mismatch");
  }
  if (result.disposition !== "deferred"
      || result.queueState !== "pending"
      || result.attemptCountRestored !== true
      || !isTimestamp(result.nextRetryAt)
      || typeof result.idempotentReplay !== "boolean") {
    return hold(HOLD.CANONICAL_PENDING, "defer_result_unproven");
  }
  return { ok: true, disposition: "deferred", ack: false, retryBudgetRestored: true };
}

// --- G2: canonical confirm for non-evidence dispositions --------------
// Non-evidence dispositions without an admissionId; queue effect is fixed
// per disposition. Membership is own-key only ("toString" etc. rejected).
export const CONFIRM_QUEUE_EFFECT = Object.freeze({
  deferred: "pending",
  aborted_before_effect: "pending",
  proven_not_submitted: "pending",
  denied: "claimed",
});

const isConfirmDisposition = (d) =>
  typeof d === "string" && Object.hasOwn(CONFIRM_QUEUE_EFFECT, d);

export function buildDispositionConfirm(binding, options = {}) {
  const bad = requireBinding(binding, BINDING_FIELDS);
  if (bad) return hold(HOLD.CANONICAL_PENDING, bad);
  const { disposition, reasonCode } = isPlainObject(options) ? options : {};
  if (!isConfirmDisposition(disposition)) {
    return hold(HOLD.CANONICAL_PENDING, "confirm_disposition_unmappable");
  }
  if (!isNonEmptyString(reasonCode)) {
    return hold(HOLD.CANONICAL_PENDING, "confirm_reason_missing");
  }
  return {
    ok: true,
    method: "POST",
    path: `/deliveries/${encodeURIComponent(binding.deliveryId)}`
      + `/attempts/${encodeURIComponent(binding.attemptId)}/disposition-confirm`,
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
  if (bad) return hold(HOLD.CANONICAL_PENDING, bad);
  if (!isConfirmDisposition(disposition)) {
    return hold(HOLD.CANONICAL_PENDING, "confirm_disposition_unmappable");
  }
  if (!resultBindingMatches(binding, result)) {
    return hold(HOLD.CANONICAL_PENDING, "confirm_result_binding_mismatch");
  }
  if (result.disposition !== disposition
      || result.queueState !== CONFIRM_QUEUE_EFFECT[disposition]
      || typeof result.idempotentReplay !== "boolean") {
    return hold(HOLD.CANONICAL_PENDING, "confirm_result_unproven");
  }
  // Denied stays claimed under the lease: confirm records the
  // disposition, it does not release or ACK the entry.
  return { ok: true, disposition, ack: false, queueState: result.queueState };
}

// --- G3: outstanding enumeration + continuity -------------------------
// Complete single-snapshot enumeration for the caller's registration plus
// a matching journal anchor. Every page is schema-checked (registration,
// snapshot, anchor, attempts array) and carries the `requestCursor` it was
// fetched with: the first page's is exactly null, each later page's equals
// the previous page's `nextCursor`, and the final `nextCursor` is exactly
// null (non-final cursors non-empty and distinct). Linkage is what makes
// the enumeration complete — without it a dropped, spliced-in, or
// reordered page would still look like a well-formed page set. Attempts
// must carry binding ids and a known open state — unknown/malformed states
// block, never filter away. A fresh empty journal (lastSeq 0) proves
// nothing.
export const OUTSTANDING_STATES = Object.freeze([
  "admitted", "in_doubt", "canonical_pending", "ack_pending",
]);
const OUTSTANDING_STATE_SET = new Set(OUTSTANDING_STATES);

function isValidAnchor(anchor) {
  return isPlainObject(anchor)
    && isNonEmptyString(anchor.journalId)
    && Number.isSafeInteger(anchor.lastSeq)
    && anchor.lastSeq >= 1
    && isDigest(anchor.lastHash);
}

function anchorsEqual(a, b) {
  return a.journalId === b.journalId && a.lastSeq === b.lastSeq && a.lastHash === b.lastHash;
}

export function outstandingGate(input = {}) {
  const { pages, journalAnchor, registrationId } = isPlainObject(input) ? input : {};
  if (!isNonEmptyString(registrationId)) {
    return hold(HOLD.CANONICAL_PENDING, "outstanding_registration_missing");
  }
  if (!isValidAnchor(journalAnchor)) {
    return hold(HOLD.CANONICAL_PENDING, "continuity_anchor_invalid");
  }
  if (!Array.isArray(pages) || pages.length === 0) {
    return hold(HOLD.CANONICAL_PENDING, "outstanding_enumeration_missing");
  }
  const seenCursors = new Set();
  const seenAttempts = new Set();
  let snapshotVersion = null;
  let openCount = 0;
  // Cursor the current page must have been fetched with: null first, then
  // exactly the previous page's nextCursor. A missing requestCursor
  // (undefined) never equals either, so unlinked pages fail closed.
  let expectedRequestCursor = null;
  for (let i = 0; i < pages.length; i += 1) {
    const page = pages[i];
    const isLast = i === pages.length - 1;
    if (!isPlainObject(page)
        || page.registrationId !== registrationId
        || !isNonEmptyString(page.snapshotVersion)
        || !Array.isArray(page.attempts)) {
      return hold(HOLD.CANONICAL_PENDING, "outstanding_page_invalid");
    }
    if (page.requestCursor !== expectedRequestCursor) {
      return hold(HOLD.CANONICAL_PENDING, "outstanding_cursor_chain_invalid");
    }
    if (snapshotVersion === null) snapshotVersion = page.snapshotVersion;
    if (page.snapshotVersion !== snapshotVersion) {
      return hold(HOLD.CANONICAL_PENDING, "outstanding_snapshot_inconsistent");
    }
    if (!isValidAnchor(page.continuityAnchor)) {
      return hold(HOLD.CANONICAL_PENDING, "continuity_anchor_invalid");
    }
    if (!anchorsEqual(page.continuityAnchor, journalAnchor)) {
      return hold(HOLD.CANONICAL_PENDING, "continuity_anchor_mismatch");
    }
    if (isLast) {
      if (page.nextCursor !== null) {
        return hold(HOLD.CANONICAL_PENDING, "outstanding_pagination_incomplete");
      }
    } else {
      if (!isNonEmptyString(page.nextCursor) || seenCursors.has(page.nextCursor)) {
        return hold(HOLD.CANONICAL_PENDING, "outstanding_pagination_invalid");
      }
      seenCursors.add(page.nextCursor);
    }
    expectedRequestCursor = page.nextCursor;
    for (const attempt of page.attempts) {
      if (!isPlainObject(attempt)
          || !isNonEmptyString(attempt.deliveryId)
          || !isNonEmptyString(attempt.attemptId)
          || !isNonEmptyString(attempt.commandId)) {
        return hold(HOLD.CANONICAL_PENDING, "outstanding_attempt_invalid");
      }
      if (!OUTSTANDING_STATE_SET.has(attempt.state)) {
        return hold(HOLD.CANONICAL_PENDING, "outstanding_attempt_state_invalid");
      }
      if (seenAttempts.has(attempt.attemptId)) {
        return hold(HOLD.CANONICAL_PENDING, "outstanding_attempt_duplicate");
      }
      seenAttempts.add(attempt.attemptId);
      openCount += 1;
    }
  }
  if (openCount > 0) {
    return hold(HOLD.CANONICAL_PENDING, "outstanding_attempts_present", { count: openCount });
  }
  return { ok: true, outstanding: 0, snapshotVersion };
}

// --- G4: ACK-status lookup ---------------------------------------------
// Only acked+batch+ackedAt proves completion; claimed+same batch permits
// one re-ACK. Unknown states hold ack_unknown, never echoed into the code.
const ACK_QUEUE_STATES = new Set(["acked", "claimed", "pending", "dead_letter"]);

export function ackStatusDecision(binding, status) {
  const bad = requireBinding(binding, ["deliveryId", "claimLeaseId"]);
  if (bad) return hold(HOLD.ACK_UNKNOWN, bad);
  if (!isPlainObject(status) || status.deliveryId !== binding.deliveryId) {
    return hold(HOLD.ACK_UNKNOWN, "ack_status_binding_mismatch");
  }
  if (!ACK_QUEUE_STATES.has(status.queueState)) {
    return hold(HOLD.ACK_UNKNOWN, "ack_status_unknown");
  }
  if (status.attemptEvidenceState !== undefined
      && status.attemptEvidenceState !== null
      && !isNonEmptyString(status.attemptEvidenceState)) {
    return hold(HOLD.ACK_UNKNOWN, "ack_status_unproven");
  }
  if (status.queueState === "acked") {
    if (status.batchId !== binding.claimLeaseId || !isTimestamp(status.ackedAt)) {
      return hold(HOLD.ACK_UNKNOWN, "ack_status_unproven");
    }
    return { ok: true, action: "complete", ack: false };
  }
  if (status.queueState === "claimed") {
    if (status.batchId !== binding.claimLeaseId) {
      return hold(HOLD.ACK_UNKNOWN, "ack_status_unproven");
    }
    return { ok: true, action: "reack_once", ack: true };
  }
  return hold(HOLD.ACK_UNKNOWN, `ack_status_${status.queueState}`);
}

// --- G5: claim/grant provenance ----------------------------------------
// Present server fields must be scalars equal to an existing local
// expectation (no coercion match); absent fields are local provenance only.
export const SERVER_PROVENANCE_FIELDS = Object.freeze([
  "nodeId", "registrationId", "registrationGeneration", "messageId",
  "deliveryId", "attemptId", "routeEpoch", "accountHomeIdentity",
]);

const isProvenanceScalar = (v) => isNonEmptyString(v) || (Number.isSafeInteger(v) && v >= 0);

export function provenanceCheck(expected, serverFields) {
  if (!isPlainObject(expected)) {
    return hold(HOLD.CANONICAL_PENDING, "provenance_expected_invalid", { provenance: {} });
  }
  if (serverFields !== undefined && serverFields !== null
      && !isPlainObject(serverFields)) {
    return hold(HOLD.CANONICAL_PENDING, "provenance_schema_invalid", { provenance: {} });
  }
  const provenance = {};
  for (const f of SERVER_PROVENANCE_FIELDS) {
    const serverValue = serverFields?.[f];
    if (serverValue === undefined || serverValue === null) {
      provenance[f] = "local";
      continue;
    }
    if (!isProvenanceScalar(serverValue)
        || !isProvenanceScalar(expected[f])
        || String(serverValue) !== String(expected[f])) {
      return hold(HOLD.CANONICAL_PENDING, `provenance_mismatch:${f}`, { provenance });
    }
    provenance[f] = "server";
  }
  const localOnly = SERVER_PROVENANCE_FIELDS.filter((f) => provenance[f] === "local");
  return { ok: true, provenance, localOnly, fullyServerBound: localOnly.length === 0 };
}

// --- G6: evidence thread/session-ref alignment -------------------------
// Stored thread hash ⇒ evidence must carry the matching ref, decided
// before claim. A malformed hash holds; never treated as "no hash stored".
export function evidenceRefGate(input = {}) {
  const { storedThreadHash, evidenceThreadRef, threadRefDigest, providerSessionRef } =
    isPlainObject(input) ? input : {};
  if (!isNonEmptyString(providerSessionRef)) {
    return hold(HOLD.CANONICAL_PENDING, "provider_session_ref_missing");
  }
  if (storedThreadHash !== undefined && storedThreadHash !== null) {
    if (!isDigest(storedThreadHash)) {
      return hold(HOLD.CANONICAL_PENDING, "evidence_thread_hash_invalid");
    }
    if (!isNonEmptyString(evidenceThreadRef)
        || !isDigest(threadRefDigest)
        || threadRefDigest !== storedThreadHash) {
      return hold(HOLD.CANONICAL_PENDING, "evidence_thread_ref_misaligned");
    }
    return { ok: true, threadRefMode: "hash_bound" };
  }
  if (evidenceThreadRef !== undefined && evidenceThreadRef !== null) {
    return hold(HOLD.CANONICAL_PENDING, "evidence_thread_ref_unexpected");
  }
  if (threadRefDigest !== undefined && threadRefDigest !== null) {
    return hold(HOLD.CANONICAL_PENDING, "evidence_thread_ref_unexpected");
  }
  return { ok: true, threadRefMode: "null_by_design" };
}

// --- G7: receipt recovery after restart (digest-only) ------------------
// Digest-only proof vs journaled digests; any mismatch stays in_doubt.
// Never authorizes a resubmit or replacement permit.
export function receiptRecoveryDecision(journal, proof) {
  const fields = ["commandId", "correlationId", "contentDigest", "threadRefDigest", "homeDigest", "rolloutDigest"];
  if (!isPlainObject(journal) || !isPlainObject(proof)) {
    return hold(HOLD.IN_DOUBT, "receipt_proof_missing");
  }
  for (const f of fields) {
    const expected = journal[f];
    const actual = proof[f];
    const digestField = f.endsWith("Digest");
    if (!isNonEmptyString(expected) || !isNonEmptyString(actual)
        || (digestField && (!isDigest(expected) || !isDigest(actual)))
        || expected !== actual) {
      return hold(HOLD.IN_DOUBT, `receipt_proof_mismatch:${f}`);
    }
  }
  return { ok: true, action: "reconcile_delivered", ack: false };
}

// --- Pre-claim gate across G1–G7 (plan v3 §0/§2.2) --------------------
// Open gaps block before claim/route change; owner risk must name the gap.
// G3 is nonwaivable: only `closed` opens it — `owner_risk` (even named) and
// `not_applicable` do not, as zero-outstanding evidence cannot be pre-made.
export const NONWAIVABLE_GAPS = Object.freeze(["G3"]);

export function dispositionGate(gapStates, ownerAccepted = []) {
  const gaps = ["G1", "G2", "G3", "G4", "G5", "G6", "G7"];
  const states = isPlainObject(gapStates) ? gapStates : {};
  const accepted = new Set(
    Array.isArray(ownerAccepted)
      ? ownerAccepted.filter((g) => typeof g === "string")
      : [],
  );
  const blockers = gaps.filter((g) => {
    const s = states[g];
    if (s === "closed") return false;
    if (NONWAIVABLE_GAPS.includes(g)) return true;
    if (s === "not_applicable") return false;
    if (s === "owner_risk" && accepted.has(g)) return false;
    return true;
  });
  return { ok: blockers.length === 0, blockers };
}
