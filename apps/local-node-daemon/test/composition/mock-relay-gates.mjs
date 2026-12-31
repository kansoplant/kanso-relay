// Step E gate-closure mock endpoints (PR1 contract, simulated):
// mailbox fence status, shadow summary, G3 outstanding-check,
// G1 defer, G2 disposition-confirm. Split from mock-relay.mjs
// (ES-21); operates on MockRelay state, no network.
import { createHash } from "node:crypto";
export const IDS = Object.freeze({
  recipientId: "44444444-4444-4444-8444-444444444444",
  registrationId: "22222222-2222-4222-8222-222222222222",
  nodeId: "88888888-8888-4888-8888-888888888888",
});

const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");
const err = (status, code, details) => ({
  status,
  body: { error: { code, message: code, ...(details ? { details } : {}) } },
});
const ok = (body) => ({ status: 200, body });

export function fenceStatus(relay) {
  const counts = { pending: 0, claimed: 0, deadLetter: 0 };
  for (const e of relay.entries.values()) {
    if (e.status === "pending") counts.pending += 1;
    else if (e.status === "claimed") counts.claimed += 1;
    else if (e.status === "dead_letter") counts.deadLetter += 1;
  }
  return ok({
    version: 1,
    fence: relay.fence ? { ...relay.fence } : null,
    counts,
    snapshotAt: relay.clock.iso(),
  });
}

export function shadowSummary(relay, parsed) {
  const senderIds = parsed.searchParams.getAll("senderId");
  const counts = { pending: 0, claimed: 0, deadLetter: 0 };
  for (const e of relay.entries.values()) {
    if (e.status === "pending") counts.pending += 1;
    else if (e.status === "claimed") counts.claimed += 1;
    else if (e.status === "dead_letter") counts.deadLetter += 1;
  }
  return ok({
    version: 1, senderAgentIds: senderIds, counts,
    snapshotAt: relay.clock.iso(),
  });
}

export function outstandingCheck(relay, body) {
  relay.hooks.beforeOutstanding?.(body);
  if (body.registrationId !== IDS.registrationId) {
    return err(409, "registration_mismatch");
  }
  const anchor = body.journalAnchor;
  if (!anchor?.journalId || !Number.isInteger(anchor.lastSeq) ||
      !/^[0-9a-f]{64}$/.test(anchor.lastHash ?? "")) {
    return err(422, "journal_anchor_invalid");
  }
  if (relay.journalAnchor &&
      (relay.journalAnchor.journalId !== anchor.journalId ||
        anchor.lastSeq < relay.journalAnchor.lastSeq ||
        (anchor.lastSeq === relay.journalAnchor.lastSeq &&
          anchor.lastHash !== relay.journalAnchor.lastHash))) {
    return err(409, "continuity_anchor_regressed");
  }
  relay.journalAnchor = anchor;
  const attempts = [];
  for (const a of relay.attempts.values()) {
    if (a.closedAt) continue;
    const entry = relay.entries.get(a.deliveryId);
    let state = null;
    if (a.evidenceState === "admitted") state = "admitted";
    else if (a.evidenceState === "in_doubt") state = "in_doubt";
    else if (a.evidenceState === "accepted_to_session" &&
        entry?.status === "claimed") state = "ack_pending";
    else if (a.dispositionState) state = "canonical_pending";
    if (state) {
      attempts.push({
        deliveryId: a.deliveryId, attemptId: a.id,
        commandId: a.commandId, state,
      });
    }
  }
  if (attempts.length > 1000) return err(409, "outstanding_over_cap");
  return ok({
    registrationId: IDS.registrationId,
    snapshotVersion: `snap-${relay.clock.now()}`,
    requestCursor: null,
    nextCursor: null,
    continuityAnchor: { ...anchor },
    attempts,
    providerThreadRefHash: relay.providerThreadRef
      ? sha256Hex(relay.providerThreadRef) : null,
    provenance: {
      nodeId: IDS.nodeId,
      registrationId: IDS.registrationId,
      registrationGeneration: relay.registrationGeneration,
      routeEpoch: relay.routeEpoch,
      accountHomeIdentityHash: sha256Hex(relay.accountHomeIdentity),
      providerThreadRefHash: relay.providerThreadRef
        ? sha256Hex(relay.providerThreadRef) : null,
    },
  });
}

function dispositionBinding(relay, deliveryId, attemptId, body) {
  const entry = relay.entries.get(deliveryId);
  const attempt = relay.attempts.get(attemptId);
  if (!entry || !attempt || attempt.deliveryId !== deliveryId) {
    return { error: err(404, "NOT_FOUND") };
  }
  if (body.registrationId !== IDS.registrationId ||
      body.claimLeaseId !== attempt.leaseId ||
      (attempt.commandId && body.commandId !== attempt.commandId)) {
    return { error: err(409, "binding_mismatch") };
  }
  return { entry, attempt };
}

export function deferAttempt(relay, deliveryId, attemptId, body) {
  relay.hooks.beforeDefer?.(body);
  const { entry, attempt, error } =
    dispositionBinding(relay, deliveryId, attemptId, body);
  if (error) return error;
  const key = `${body.commandId}:defer`;
  const existing = relay.dispositions.get(key);
  if (existing) {
    return JSON.stringify(existing.body) === JSON.stringify(body)
      ? ok({ ...existing.result, idempotentReplay: true })
      : err(409, "disposition_conflict");
  }
  if (body.provenNotSubmitted !== true ||
      body.proofOutcome !== "waiting_before_accept" ||
      attempt.evidenceState === "accepted_to_session" ||
      attempt.evidenceState === "in_doubt") {
    return err(409, "defer_not_proven");
  }
  entry.status = "pending";
  entry.batchId = null;
  entry.claimedBy = null;
  entry.leasedUntil = null;
  entry.attemptCount = Math.max(0, entry.attemptCount - 1);
  entry.nextRetryAt = relay.clock.iso(relay.clock.now() + body.notBeforeMs);
  attempt.closedAt = relay.clock.iso();
  attempt.outcomeCode = body.reasonCode;
  attempt.evidenceState = "deferred";
  const result = {
    deliveryId, attemptId, commandId: body.commandId,
    registrationId: body.registrationId,
    claimLeaseId: body.claimLeaseId,
    disposition: "deferred", queueState: "pending",
    attemptCountRestored: true, nextRetryAt: entry.nextRetryAt,
    idempotentReplay: false,
  };
  relay.dispositions.set(key, { body, result });
  return ok(result);
}

export function confirmDisposition(relay, deliveryId, attemptId, body) {
  relay.hooks.beforeConfirm?.(body);
  const { entry, attempt, error } =
    dispositionBinding(relay, deliveryId, attemptId, body);
  if (error) return error;
  const key = `${body.commandId}:confirm:${body.disposition}`;
  const existing = relay.dispositions.get(key);
  if (existing) {
    return JSON.stringify(existing.body) === JSON.stringify(body)
      ? ok({ ...existing.result, idempotentReplay: true })
      : err(409, "disposition_conflict");
  }
  if (attempt.evidenceState === "accepted_to_session" ||
      attempt.evidenceState === "in_doubt") {
    return err(409, "disposition_evidence_conflict");
  }
  const queueState = body.disposition === "denied" ? "claimed" : "pending";
  if (queueState === "pending") {
    entry.status = "pending";
    entry.batchId = null;
    entry.claimedBy = null;
    entry.leasedUntil = null;
    entry.nextRetryAt = relay.clock.iso(relay.clock.now() + 30_000);
  }
  attempt.closedAt = relay.clock.iso();
  attempt.outcomeCode = body.reasonCode;
  attempt.evidenceState = body.disposition === "denied"
    ? "denied" : "refused_before_inject";
  const result = {
    deliveryId, attemptId, commandId: body.commandId,
    registrationId: body.registrationId,
    claimLeaseId: body.claimLeaseId,
    disposition: body.disposition, queueState,
    idempotentReplay: false,
  };
  relay.dispositions.set(key, { body, result });
  return ok(result);
}
