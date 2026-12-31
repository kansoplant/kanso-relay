// G7 receipt anchor (gate-closure plan 2026-12-31, work unit 3):
// the digest-only recovery record persisted BEFORE the one send.
// It carries command/correlation/content/thread/home/rollout
// digests plus the beforeRollout identity (id/offset/sequence/tail
// hash) so that after a crash/restart the daemon can re-observe
// the exact receipt by digest (observeDigest) without the payload,
// without a lease, and without resubmitting or minting a permit.
// Opaque ids only: no payload, no absolute path, no credential.
import { createHash } from "node:crypto";

const HEX = /^[0-9a-f]{64}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;
export const sha256HexOf = (v) =>
  createHash("sha256").update(String(v), "utf8").digest("hex");

/**
 * Build the anchor from the exact submit shapes at the final gate:
 * journal binding + wrapper registration/delivery + the live
 * rollout snapshot the wrapper verified immediately before send.
 * Returns {ok:true, anchor} or {ok:false, code}; the caller
 * refuses the send when no valid anchor can be persisted.
 */
export function buildReceiptAnchor({
  binding, registration, delivery, rollout, evidenceThreadRef = null,
} = {}) {
  const bad = (code) => ({ ok: false, code });
  if (!binding || !registration || !delivery || !rollout) {
    return bad("receipt_anchor_context_missing");
  }
  if (!isNonEmptyString(binding.commandId) ||
      delivery.commandId !== binding.commandId ||
      !isNonEmptyString(delivery.correlationId) ||
      !SHA256.test(delivery.payloadDigest ?? "")) {
    return bad("receipt_anchor_binding_invalid");
  }
  if (rollout.threadId !== registration.threadId ||
      rollout.homeIdentity !== registration.homeIdentity ||
      !isNonEmptyString(rollout.rolloutId) ||
      !isCount(rollout.offset) || !isCount(rollout.sequence) ||
      !SHA256.test(rollout.tailHash ?? "")) {
    return bad("receipt_anchor_rollout_invalid");
  }
  const anchor = {
    v: 1,
    commandId: binding.commandId,
    correlationId: delivery.correlationId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    messageId: binding.messageId,
    evidenceId: delivery.evidenceId,
    registrationId: binding.registrationId,
    recipientId: binding.recipientId,
    registrationGeneration: binding.registrationGeneration,
    // Digest-only identity (disposition contract v2 G7 fields).
    contentDigest: delivery.payloadDigest.slice("sha256:".length),
    threadRefDigest: sha256HexOf(registration.threadId),
    homeDigest: sha256HexOf(registration.homeIdentity),
    rolloutDigest: sha256HexOf(rollout.rolloutId),
    // Opaque ids the digest observe needs to query the seam; the
    // digests above are cross-checked against them on recovery.
    threadId: registration.threadId,
    homeIdentity: registration.homeIdentity,
    // G6 evidence mode fixed pre-claim, carried for restart resume.
    evidenceThreadRef: evidenceThreadRef ?? null,
    beforeRollout: {
      rolloutId: rollout.rolloutId,
      threadId: rollout.threadId,
      homeIdentity: rollout.homeIdentity,
      offset: rollout.offset,
      sequence: rollout.sequence,
      tailHash: rollout.tailHash,
    },
  };
  const check = validateReceiptAnchor(anchor);
  return check.ok ? { ok: true, anchor } : check;
}

/** Schema + digest cross-check; malformed anchors prove nothing. */
export function validateReceiptAnchor(anchor) {
  const bad = { ok: false, code: "receipt_anchor_invalid" };
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
    return bad;
  }
  if (anchor.v !== 1) return bad;
  for (const f of [
    "commandId", "correlationId", "deliveryId", "attemptId",
    "messageId", "evidenceId", "registrationId", "recipientId",
    "threadId", "homeIdentity",
  ]) {
    if (!isNonEmptyString(anchor[f])) return bad;
  }
  if (!Number.isInteger(anchor.registrationGeneration) ||
      anchor.registrationGeneration < 1) return bad;
  for (const f of [
    "contentDigest", "threadRefDigest", "homeDigest", "rolloutDigest",
  ]) {
    if (!HEX.test(anchor[f] ?? "")) return bad;
  }
  if (anchor.evidenceThreadRef !== null &&
      anchor.evidenceThreadRef !== undefined &&
      !isNonEmptyString(anchor.evidenceThreadRef)) return bad;
  const before = anchor.beforeRollout;
  if (!before || typeof before !== "object" ||
      !isNonEmptyString(before.rolloutId) ||
      before.threadId !== anchor.threadId ||
      before.homeIdentity !== anchor.homeIdentity ||
      !isCount(before.offset) || !isCount(before.sequence) ||
      !SHA256.test(before.tailHash ?? "")) return bad;
  if (anchor.threadRefDigest !== sha256HexOf(anchor.threadId) ||
      anchor.homeDigest !== sha256HexOf(anchor.homeIdentity) ||
      anchor.rolloutDigest !== sha256HexOf(before.rolloutId)) return bad;
  return { ok: true };
}

/**
 * The anchor must name exactly the journal attempt being
 * recovered; an anchor for another delivery/attempt/registration
 * reconciles nothing.
 */
export function receiptAnchorMatchesBinding(anchor, binding) {
  return validateReceiptAnchor(anchor).ok && Boolean(binding) &&
    anchor.commandId === binding.commandId &&
    anchor.deliveryId === binding.deliveryId &&
    anchor.attemptId === binding.attemptId &&
    anchor.messageId === binding.messageId &&
    anchor.registrationId === binding.registrationId &&
    anchor.recipientId === binding.recipientId &&
    anchor.registrationGeneration === binding.registrationGeneration;
}

/** Digest-only proof view for receiptRecoveryDecision (v2 G7). */
export function receiptDigestProof(anchor) {
  return {
    commandId: anchor.commandId,
    correlationId: anchor.correlationId,
    contentDigest: anchor.contentDigest,
    threadRefDigest: anchor.threadRefDigest,
    homeDigest: anchor.homeDigest,
    rolloutDigest: anchor.rolloutDigest,
  };
}
