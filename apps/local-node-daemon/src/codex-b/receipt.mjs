// Exact rollout/receipt event integrity (spec §8.2).
//
// Correlation is by exact binding — command id, correlation marker,
// payload digest, thread, home identity, rollout identity — never by
// similar content. Integrity is by hash chain: the receipt event must
// chain, event by event with contiguous offsets and sequences, from
// the rollout tail snapshot captured before submit to the receipt
// event itself. A gap, a reordered or substituted event, a different
// rollout, or an unreadable rollout/receipt fails closed; after a
// possible submit that means in_doubt, never a guessed delivery.
// Two identical payloads in a row stay distinguishable by command id
// and correlation marker, or the result is in_doubt rather than a
// guess. Completeness is positive, never assumed (W-A3): the
// snapshot tail, every chain entry and the receipt event itself
// must affirmatively report `eventComplete: true` — the record is
// whole, not a torn/partial write. That is complete-event
// integrity, not turn completion: delivered still ≠ completed.
import { Code, SeamError, isSha256Digest } from "./contract.mjs";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Validate a rollout snapshot's integrity fields against the
 * registration. The seam must report the exact rollout identity for
 * this thread/home, the end offset and sequence of its tail, and the
 * tail hash chaining every event up to that offset. Anything missing,
 * malformed or bound to another thread/home is unreadable
 * (fail-closed), not "probably idle".
 */
export function verifyRolloutSnapshot({ registration, snapshot }) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.readable !== true) {
    return { ok: false, code: Code.ROLLOUT_UNREADABLE };
  }
  if (
    snapshot.threadId !== registration.threadId ||
    snapshot.homeIdentity !== registration.homeIdentity
  ) {
    return { ok: false, code: Code.THREAD_HOME_MISMATCH };
  }
  if (
    !isNonEmptyString(snapshot.rolloutId) ||
    !isCount(snapshot.offset) ||
    !isCount(snapshot.sequence) ||
    !isSha256Digest(snapshot.tailHash) ||
    // Positive complete-event integrity at the tail: a torn or
    // unproven tail event is unreadable, not "probably idle".
    snapshot.eventComplete !== true ||
    typeof snapshot.idle !== "boolean" ||
    typeof snapshot.hiddenWaiting !== "boolean"
  ) {
    return { ok: false, code: Code.ROLLOUT_UNREADABLE };
  }
  return { ok: true };
}

/** Path-free snapshot view the sidecar persists and hands back. */
export function rolloutSnapshotView(snapshot) {
  return Object.freeze({
    rolloutId: snapshot.rolloutId,
    threadId: snapshot.threadId,
    homeIdentity: snapshot.homeIdentity,
    offset: snapshot.offset,
    sequence: snapshot.sequence,
    tailHash: snapshot.tailHash,
  });
}

function isValidBeforeSnapshot(registration, before) {
  return (
    before &&
    typeof before === "object" &&
    before.threadId === registration.threadId &&
    before.homeIdentity === registration.homeIdentity &&
    isNonEmptyString(before.rolloutId) &&
    isCount(before.offset) &&
    isCount(before.sequence) &&
    isSha256Digest(before.tailHash)
  );
}

function isValidChainEntry(entry) {
  return (
    entry &&
    typeof entry === "object" &&
    entry.eventComplete === true &&
    isNonEmptyString(entry.eventId) &&
    isCount(entry.sequence) &&
    isCount(entry.startOffset) &&
    isCount(entry.endOffset) &&
    entry.endOffset > entry.startOffset &&
    isSha256Digest(entry.prevHash) &&
    isSha256Digest(entry.eventHash)
  );
}

/**
 * Verify an observed receipt event against the pre-submit snapshot.
 * Every binding field must match exactly, and `receipt.chain` — every
 * rollout event from the snapshot tail to the receipt event — must
 * link by prevHash/eventHash with contiguous offsets and sequences,
 * ending at the receipt event. Unreadable receipt or snapshot is
 * fail-closed; any binding or chain break is a mismatch.
 */
export function verifyReceipt({ registration, delivery, before, receipt }) {
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, code: Code.RECEIPT_MISSING };
  }
  if (receipt.readable !== true) {
    return { ok: false, code: Code.RECEIPT_UNREADABLE };
  }
  if (receipt.recorded !== true) {
    return { ok: false, code: Code.RECEIPT_MISSING };
  }
  // Positive complete-event proof is mandatory: a receipt that
  // cannot affirm its event record is whole (missing/false
  // eventComplete, torn write) never observes delivered.
  if (receipt.eventComplete !== true) {
    return { ok: false, code: Code.RECEIPT_INCOMPLETE };
  }
  if (!isValidBeforeSnapshot(registration, before)) {
    return { ok: false, code: Code.ROLLOUT_UNREADABLE };
  }
  const mismatch = { ok: false, code: Code.RECEIPT_MISMATCH };
  const exactBinding =
    receipt.threadId === registration.threadId &&
    receipt.homeIdentity === registration.homeIdentity &&
    receipt.rolloutId === before.rolloutId &&
    receipt.commandId === delivery.commandId &&
    receipt.correlationId === delivery.correlationId &&
    receipt.payloadDigest === delivery.payloadDigest &&
    // Upstream turn lookup (turn_for(correlationId)) must agree
    // with the trailer/hash chain: no turn id, no delivered.
    isNonEmptyString(receipt.upstreamTurnId) &&
    isNonEmptyString(receipt.eventId) &&
    isCount(receipt.sequence) &&
    isCount(receipt.startOffset) &&
    isCount(receipt.offset) &&
    receipt.offset > receipt.startOffset &&
    receipt.offset > before.offset &&
    isSha256Digest(receipt.prevHash) &&
    isSha256Digest(receipt.eventHash);
  if (!exactBinding) return mismatch;

  const chain = receipt.chain;
  if (!Array.isArray(chain) || chain.length === 0) return mismatch;
  const seenEventIds = new Set();
  let expected = {
    sequence: before.sequence + 1,
    startOffset: before.offset,
    prevHash: before.tailHash,
  };
  for (const entry of chain) {
    if (!entry || typeof entry !== "object" || entry.eventComplete !== true) {
      return { ok: false, code: Code.RECEIPT_INCOMPLETE };
    }
    if (!isValidChainEntry(entry)) return mismatch;
    if (
      entry.sequence !== expected.sequence ||
      entry.startOffset !== expected.startOffset ||
      entry.prevHash !== expected.prevHash ||
      seenEventIds.has(entry.eventId)
    ) {
      return mismatch;
    }
    seenEventIds.add(entry.eventId);
    expected = {
      sequence: entry.sequence + 1,
      startOffset: entry.endOffset,
      prevHash: entry.eventHash,
    };
  }
  const last = chain[chain.length - 1];
  const endsAtReceipt =
    last.eventId === receipt.eventId &&
    last.sequence === receipt.sequence &&
    last.startOffset === receipt.startOffset &&
    last.endOffset === receipt.offset &&
    last.prevHash === receipt.prevHash &&
    last.eventHash === receipt.eventHash;
  return endsAtReceipt ? { ok: true } : mismatch;
}

/**
 * Build canonical evidence. It carries the opaque home identity only:
 * no absolute home path, rollout path, session path or credential
 * may appear here, in Monitor, or in shared logs (spec §4.3).
 * Observation time is the wrapper's; server time is stamped by KANSO.
 * The sidecar records this evidence; building it settles nothing.
 */
export function buildEvidence({ registration, delivery, receipt, observedAt }) {
  return Object.freeze({
    evidenceId: delivery.evidenceId,
    recipientId: registration.recipientId,
    messageId: delivery.messageId,
    attemptId: delivery.attemptId,
    generation: registration.generation,
    provider: "codex",
    threadId: registration.threadId,
    homeIdentity: registration.homeIdentity,
    commandId: delivery.commandId,
    correlationId: delivery.correlationId,
    payloadDigest: delivery.payloadDigest,
    rolloutId: receipt.rolloutId,
    eventId: receipt.eventId,
    upstreamTurnId: receipt.upstreamTurnId,
    sequence: receipt.sequence,
    rolloutOffset: receipt.offset,
    eventHash: receipt.eventHash,
    eventComplete: true,
    observedAt,
  });
}

const BINDING_FIELDS = [
  "recipientId",
  "messageId",
  "attemptId",
  "generation",
  "threadId",
  "homeIdentity",
  "commandId",
  "correlationId",
  "payloadDigest",
  "rolloutId",
  "eventId",
  "upstreamTurnId",
  "sequence",
  "rolloutOffset",
  "eventHash",
  "eventComplete",
];

/**
 * Evidence retry semantics: same evidence id with the same binding
 * returns the original canonical record (no new evidence, no
 * re-inject); same id with a different binding is a deterministic
 * conflict and the original timestamp stands (spec §8.2).
 */
export function reconcileEvidence(existing, candidate) {
  if (!existing) return { action: "record", evidence: candidate };
  if (existing.evidenceId !== candidate.evidenceId) {
    return { action: "record", evidence: candidate };
  }
  const sameBinding = BINDING_FIELDS.every(
    (field) => existing[field] === candidate[field],
  );
  return sameBinding
    ? { action: "return_existing", evidence: existing }
    : { action: "conflict", evidence: existing };
}

/**
 * G7 digest-only receipt observe after restart: no payload, no
 * lease, no permit. The persisted receipt anchor supplies the
 * exact command/correlation/content digest and beforeRollout;
 * verifyReceipt applies the same binding + hash-chain rules as
 * the live observe. Returns {ok, code, evidence, receipt,
 * registration, delivery}; anything missing/mismatched is
 * in_doubt and never authorizes a resubmit or replacement permit.
 */
export async function observeDigestReceipt({ seam, anchor, now }) {
  const registration = anchor && typeof anchor === "object"
    ? {
        recipientId: anchor.recipientId,
        generation: anchor.registrationGeneration,
        threadId: anchor.threadId,
        homeIdentity: anchor.homeIdentity,
      }
    : null;
  const delivery = anchor && typeof anchor === "object"
    ? {
        messageId: anchor.messageId,
        attemptId: anchor.attemptId,
        commandId: anchor.commandId,
        correlationId: anchor.correlationId,
        evidenceId: anchor.evidenceId,
        payloadDigest: typeof anchor.contentDigest === "string"
          ? `sha256:${anchor.contentDigest}` : null,
      }
    : null;
  const fail = (code) => ({ ok: false, code, registration, delivery });
  if (!registration || !delivery ||
      !isNonEmptyString(anchor.threadId) ||
      !isNonEmptyString(anchor.homeIdentity) ||
      !isNonEmptyString(anchor.commandId) ||
      !isNonEmptyString(anchor.correlationId) ||
      !/^[0-9a-f]{64}$/.test(anchor.contentDigest ?? "") ||
      !anchor.beforeRollout || typeof anchor.beforeRollout !== "object") {
    return fail(Code.RECEIPT_MISSING);
  }
  const result = await observeReceiptCore({
    seam, registration, delivery, before: anchor.beforeRollout, now,
  });
  return result.ok
    ? { ...result, registration, delivery }
    : fail(result.code);
}

/**
 * Shared receipt-observe core for the live observe and the G7
 * digest observe: query the seam, verifyReceipt, build evidence.
 * Returns {ok, code, evidence, receipt}.
 */
export async function observeReceiptCore({
  seam, registration, delivery, before, now,
}) {
  let receipt;
  try {
    receipt = await seam.observeReceipt({
      threadId: registration.threadId,
      homeIdentity: registration.homeIdentity,
      commandId: delivery.commandId,
      correlationId: delivery.correlationId,
      payloadDigest: delivery.payloadDigest,
      beforeRollout: before ?? null,
      afterOffset: before?.offset ?? null,
    });
  } catch (error) {
    return {
      ok: false,
      code: error instanceof SeamError &&
        error.code === Code.RECEIPT_MISSING
        ? Code.RECEIPT_MISSING : Code.RECEIPT_UNREADABLE,
    };
  }
  const check = verifyReceipt({ registration, delivery, before, receipt });
  if (!check.ok) return { ok: false, code: check.code };
  return {
    ok: true,
    code: "delivered",
    evidence: buildEvidence({
      registration, delivery, receipt, observedAt: now(),
    }),
    receipt: Object.freeze({
      rolloutId: receipt.rolloutId,
      eventId: receipt.eventId,
      upstreamTurnId: receipt.upstreamTurnId,
      sequence: receipt.sequence,
      startOffset: receipt.startOffset,
      offset: receipt.offset,
      eventHash: receipt.eventHash,
      eventComplete: true,
    }),
  };
}
