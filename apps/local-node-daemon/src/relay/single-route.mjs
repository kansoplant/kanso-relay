// One agent, one route, one message at a time.
// shadow: health + passive shadow-summary counts only (ADR-0041;
// GET /queue is forbidden — it requeues expired leases); never claims,
// so it cannot steal
// work from the live hook. single_route: claim at most one entry, hand
// it to the injected handler (journal/wrapper composition), ACK only
// after the handler reports a durable settled outcome. Any ambiguity
// holds: no ACK retry, no second claim in the same run.
//
// Wire shapes mirror the real Relay DTOs (apps/api/src/queue/
// queue.types.ts): ClaimResponse {batchId, leaseSeconds, leasedUntil,
// entries: QueueEntryDto[], messages: InboxMessageDto[], count} and
// AckResponse {batchId, acked: string[], missing: string[]}. Every
// binding is validated before the handler runs (RR-02) and the ACK
// result is validated before reporting acked (RR-01): HTTP 200 alone
// proves nothing, an expired/foreign entry lands in `missing`.
import { evaluateIngress } from "./gatekeeper.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === "string" && UUID.test(v);
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isDate = (v) => typeof v === "string" && Number.isFinite(Date.parse(v));

// Settlement contract (RR-04): the handler returns the Sidecar's
// AttemptRunResult shape (packages/local-daemon/src/sidecar-contract.ts).
// Only {status:"settled", disposition:<confirmable>} is ACKable;
// canonical_pending / in_doubt / hold_unknown never ACK. The legacy
// {disposition:"settled"} shape is NOT accepted.
export const SETTLED_DISPOSITIONS = Object.freeze([
  "delivered", "deferred", "failed_before_effect",
  "aborted_before_effect", "reconciled_not_injected",
]);
export function isSettledOutcome(outcome) {
  return isPlain(outcome) && outcome.status === "settled"
    && SETTLED_DISPOSITIONS.includes(outcome.disposition);
}

function validateClaim(claim, cfg, nowMs) {
  const bad = (code) => ({ ok: false, code });
  if (!isPlain(claim)) return bad("claim_shape_invalid");
  if (!isUuid(claim.batchId)) return bad("claim_shape_invalid");
  if (!Number.isInteger(claim.leaseSeconds) || claim.leaseSeconds < 1) return bad("claim_shape_invalid");
  if (!isDate(claim.leasedUntil)) return bad("claim_shape_invalid");
  if (!Array.isArray(claim.entries) || !Array.isArray(claim.messages)) return bad("claim_shape_invalid");
  if (claim.count !== claim.entries.length) return bad("claim_shape_invalid");
  if (claim.entries.length === 0) {
    return claim.messages.length === 0 ? { ok: true, idle: true } : bad("claim_shape_invalid");
  }
  if (claim.entries.length > 1) return bad("claim_shape_invalid");
  const entry = claim.entries[0];
  if (!isPlain(entry)) return bad("claim_entry_invalid");
  if (!isUuid(entry.id) || !isUuid(entry.messageId)) return bad("claim_entry_invalid");
  // Recipient binding is mandatory: a missing recipient never passes.
  if (entry.recipientAgentId !== cfg.recipientAgentId) return bad("recipient_mismatch");
  if (typeof entry.recipientHandle !== "string" || entry.recipientHandle === "") return bad("claim_entry_invalid");
  if (entry.status !== "claimed" || entry.batchId !== claim.batchId) return bad("claim_entry_invalid");
  if (entry.claimedBy !== cfg.recipientAgentId) return bad("claim_entry_invalid");
  if (!isDate(entry.claimedAt) || !isDate(entry.leasedUntil) || !isDate(entry.createdAt)) return bad("claim_entry_invalid");
  if (Date.parse(entry.leasedUntil) <= nowMs) return bad("claim_lease_expired");
  if (!Number.isInteger(entry.attemptCount) || entry.attemptCount < 1) return bad("claim_entry_invalid");
  if (!Number.isInteger(entry.renewalCount) || entry.renewalCount < 0) return bad("claim_entry_invalid");
  // RR-02-R1: a configured registration selects the S1 path. The claim
  // must carry a well-formed ClaimAttemptInfo bound to exactly that
  // registration and this claim lease; never downgrade to legacy.
  if (cfg.registrationId) {
    const a = entry.deliveryAttempt;
    if (!isPlain(a)) return bad("claim_attempt_invalid");
    if (!isUuid(a.attemptId)) return bad("claim_attempt_invalid");
    if (a.registrationId !== cfg.registrationId) return bad("claim_attempt_mismatch");
    if (a.leaseId !== claim.batchId) return bad("claim_attempt_mismatch");
    if (!Number.isInteger(a.attemptNo) || a.attemptNo < 1) return bad("claim_attempt_invalid");
    if (a.capabilityVersion !== 1 || a.routeMode !== "admission_required") return bad("claim_attempt_invalid");
    if (!Number.isInteger(a.routeEpoch) || a.routeEpoch < 1) return bad("claim_attempt_invalid");
    if (!Number.isInteger(a.sessionGeneration) || a.sessionGeneration < 1) return bad("claim_attempt_invalid");
    if (typeof a.payloadDigest !== "string" || !/^[0-9a-f]{64}$/.test(a.payloadDigest)) return bad("claim_attempt_invalid");
  }
  // Message matched by identity, never by position.
  const matches = claim.messages.filter((m) => isPlain(m) && m.queueEntryId === entry.id);
  if (claim.messages.length !== 1 || matches.length !== 1) return bad("claim_message_mismatch");
  const message = matches[0];
  if (message.id !== entry.messageId || message.messageId !== entry.messageId) return bad("claim_message_mismatch");
  if (!isUuid(message.threadId) || message.queueStatus !== "claimed") return bad("claim_message_mismatch");
  if (typeof message.text !== "string" || message.schemaVersion !== 1) return bad("claim_message_mismatch");
  if (!Array.isArray(message.parts) || !isPlain(message.extensions)) return bad("claim_message_mismatch");
  if (message.contentError !== undefined) return bad("claim_message_unreadable");
  return { ok: true, entry, message };
}

function validateAck(ack, batchId, entryId) {
  if (!isPlain(ack) || ack.batchId !== batchId) return "ack_unknown";
  const ids = (v) => Array.isArray(v) && v.every(isUuid);
  if (!ids(ack.acked) || !ids(ack.missing)) return "ack_unknown";
  if (ack.acked.length === 1 && ack.acked[0] === entryId && ack.missing.length === 0) return "acked";
  if (ack.acked.length === 0 && ack.missing.length === 1 && ack.missing[0] === entryId) return "ack_missing";
  return "ack_unknown";
}

function validateShadowSummary(q, cfg, nowMs) {
  if (!isPlain(q) || q.version !== 1 || !isDate(q.snapshotAt) || !isPlain(q.counts)) return null;
  const expectedSenders = cfg.shadow?.senderAgentIds ?? [];
  if (!Array.isArray(q.senderAgentIds) ||
      q.senderAgentIds.length !== expectedSenders.length ||
      q.senderAgentIds.some((id, i) => id !== expectedSenders[i])) return null;
  const { pending, claimed, deadLetter } = q.counts;
  if (![pending, claimed, deadLetter].every((n) => Number.isInteger(n) && n >= 0)) return null;
  const ageMs = nowMs - Date.parse(q.snapshotAt);
  const maxAge = cfg.shadow?.maxSnapshotAgeMs ?? 120000;
  if (ageMs < -maxAge || ageMs > maxAge) return null;
  return { pending, claimed, deadLetter, snapshotAt: q.snapshotAt };
}

export async function runOnce({ cfg, client, handler, gatekeeper, nowMs = Date.now() }) {
  if (!cfg.enabled || cfg.mode === "disabled") return { state: "disabled" };
  const health = await client.health();
  if (health.status !== "ok" || health.database !== "ok") return { state: "unhealthy" };
  if (cfg.mode === "shadow") {
    const summary = validateShadowSummary(await client.shadowSummary(), cfg, nowMs);
    if (!summary) return { state: "held", code: "shadow_summary_invalid" };
    return {
      state: "shadow_ok",
      pendingObserved: summary.pending,
      claimedObserved: summary.claimed,
      deadLetterObserved: summary.deadLetter,
      snapshotAt: summary.snapshotAt,
      version: 1,
    };
  }
  if (typeof handler !== "function") return { state: "held", code: "handler_missing" };
  // Gatekeeper budget (plan v3 §1): a declared gatekeeper that was
  // not built holds here — the claim path never runs ungated.
  const gated = cfg.gatekeeper != null;
  if (gated && !gatekeeper) return { state: "held", code: "gatekeeper_missing" };
  if (gated) {
    // Reserve durably before any claim; a relaunch whose budget is
    // consumed or outcome-unknown is fenced here, after restart
    // too. Only proven not_claimed resumes.
    try { gatekeeper.reserve(); }
    catch (e) { return { state: "held", code: e.code ?? "gatekeeper_unavailable" }; }
    // Ingress exclusivity before claim (§1.3): exactly the one
    // expected pending entry from the pinned sender, nothing of
    // that sender claimed or dead-lettered. A hold here is
    // pre-claim: budget stays not_claimed, relaunch may resume.
    let ingress;
    try {
      ingress = evaluateIngress(await client.shadowSummary(), cfg.gatekeeper, nowMs);
    } catch {
      ingress = { ok: false, code: "gatekeeper_ingress_unavailable" };
    }
    if (!ingress.ok) {
      try { gatekeeper.recordPreClaimHold(ingress.code); } catch { /* hold stands */ }
      return { state: "held", code: ingress.code };
    }
    // claim_in_flight is durable BEFORE the request is sent, so a
    // crash during the request is outcome-unknown, not a retry.
    try { gatekeeper.beginClaim(); }
    catch (e) { return { state: "held", code: e.code ?? "gatekeeper_unavailable" }; }
  }
  let claim;
  try { claim = await client.claimOne(); }
  catch (e) {
    // RR-02-R2: a lost/unreadable claim response may already have
    // committed a lease server-side. Hold as unknown; never idle and
    // never blindly claim again in this run. Under the gatekeeper
    // the budget is consumed either way: definite 4xx denial is
    // recorded as rejected, everything else outcome-unknown.
    if (gated) {
      const definite = Number.isInteger(e?.status) &&
        e.status >= 400 && e.status < 500 &&
        e.code !== "relay_outcome_unknown";
      try {
        if (definite) gatekeeper.recordClaimRejectedDefinite(e.code);
        else gatekeeper.recordClaimOutcomeUnknown(e.code ?? "relay_outcome_unknown");
      } catch { /* in_flight on disk still fences the next launch */ }
    }
    return { state: "held", code: e.code ?? "relay_outcome_unknown" };
  }
  const checked = validateClaim(claim, cfg, nowMs);
  if (gated && checked.idle) {
    // Ingress proved one pending expected entry, so an idle claim
    // is an anomaly (raced reader/expiry), not a free retry: the
    // one claim request is spent and the run stops to reconcile.
    try {
      gatekeeper.recordClaimed(
        { idle: true, batchId: claim.batchId }, "gatekeeper_claim_idle");
    } catch { /* in_flight on disk still fences the next launch */ }
    return { state: "held", code: "gatekeeper_claim_idle" };
  }
  if (!checked.ok) {
    if (gated) {
      try {
        gatekeeper.recordClaimed({
          entryId: claim?.entries?.[0]?.id ?? null,
          messageId: claim?.entries?.[0]?.messageId ?? null,
          batchId: claim?.batchId ?? null,
        }, checked.code);
      } catch { /* in_flight on disk still fences the next launch */ }
    }
    return { state: "held", code: checked.code };
  }
  if (checked.idle) return { state: "idle" };
  const { entry, message } = checked;
  if (gated) {
    // Pin sender/message/epoch/generation to the exact-run packet
    // before the handler (and any submit) can run. The claim is
    // recorded first: budget consumed even on pin mismatch, the
    // foreign entry is held un-ACKed for reconcile.
    const attempt = entry.deliveryAttempt;
    const pinOk = message.senderAgentId === cfg.gatekeeper.expectedSenderAgentId &&
      (cfg.gatekeeper.expectedMessageId === null ||
        entry.messageId === cfg.gatekeeper.expectedMessageId) &&
      attempt?.routeEpoch === cfg.gatekeeper.expectedRouteEpoch &&
      attempt?.sessionGeneration === cfg.gatekeeper.sessionGeneration;
    try {
      gatekeeper.recordClaimed({
        entryId: entry.id, messageId: entry.messageId,
        attemptId: attempt?.attemptId ?? null, batchId: claim.batchId,
        routeEpoch: attempt?.routeEpoch ?? null,
        sessionGeneration: attempt?.sessionGeneration ?? null,
      }, pinOk ? null : "gatekeeper_pin_mismatch");
    } catch {
      return { state: "held", code: "gatekeeper_unavailable", entryId: entry.id };
    }
    if (!pinOk) {
      return { state: "held", code: "gatekeeper_pin_mismatch", entryId: entry.id };
    }
  }
  let outcome;
  try { outcome = await handler({ entry, message, batchId: claim.batchId }); }
  catch { return { state: "held", code: "handler_error", entryId: entry.id }; }
  if (!isSettledOutcome(outcome)) {
    return { state: "held", code: outcome?.code ?? outcome?.status ?? "not_settled", entryId: entry.id };
  }
  let ack;
  try { ack = await client.ack(claim.batchId, [entry.id]); }
  catch (e) { return { state: "ack_unknown", code: e.code ?? "relay_outcome_unknown", entryId: entry.id }; }
  const verdict = validateAck(ack, claim.batchId, entry.id);
  if (verdict === "acked") return { state: "acked", entryId: entry.id, disposition: outcome.disposition };
  return { state: verdict, code: verdict === "ack_missing" ? "ack_entry_missing" : "ack_response_invalid", entryId: entry.id };
}
