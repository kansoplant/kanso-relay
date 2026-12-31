// Pre-claim gate (Step E gate closure, PR2): called at the end of
// checkReadiness, before any claim. It composes the pure
// disposition-v2 rules over live server proof:
//   P2 fence verify (gatekeeper windows only): sealed fence at the
//     pinned epoch/sender/idempotency key, consumedMessageId is
//     the pinned message, all-sender counts pending 1 / claimed 0.
//   G3 outstandingGate over POST /node/outstanding-check: zero
//     outstanding for this recipient/registration and the journal
//     anchor matches exactly. Nonwaivable.
//   G5 provenanceCheck over the server-bound registration fields
//     the outstanding-check returns (node/registration/generation/
//     route epoch/home hash/thread hash); message/delivery/attempt
//     provenance is enforced on claim + grant before submit.
//   G6 evidenceRefGate: the evidence thread-ref mode is fixed
//     here, before claim, from the server-stored thread hash —
//     evidence then carries registration.providerThreadRef or
//     null accordingly, persisted in the state store for restart.
//   dispositionGate over G1-G7 with owner-risk gaps defaulting
//     empty and named per gap in the gatekeeper config if ever
//     used; G3 only ever opens closed.
// Any failure holds before claim; the one-claim budget stays
// unspent and nothing is ACKed or submitted.
import { createHash } from "node:crypto";
import {
  dispositionGate, evidenceRefGate, outstandingGate, provenanceCheck,
} from "./disposition-v2.mjs";

const sha256HexOf = (v) =>
  createHash("sha256").update(String(v), "utf8").digest("hex");
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hold = (code, extra = {}) => ({ ok: false, code, ...extra });

/**
 * Verify the sealed mailbox fence against the gatekeeper pins.
 * Pure over the GET /queue/mailbox-fence snapshot so wiring tests
 * can drive it with a fake server response.
 */
export function verifyMailboxFence(status, gatekeeper, recipientAgentId) {
  if (!isPlain(status) || status.version !== 1 || !isPlain(status.fence) ||
      !isPlain(status.counts)) {
    return hold("mailbox_fence_status_invalid");
  }
  const fence = status.fence;
  if (fence.recipientAgentId !== recipientAgentId) {
    return hold("mailbox_fence_recipient_mismatch");
  }
  if (fence.state !== "sealed") return hold("mailbox_fence_not_sealed");
  if (fence.epoch !== gatekeeper.expectedFenceEpoch) {
    return hold("mailbox_fence_epoch_mismatch");
  }
  if (fence.allowedSenderAgentId !== gatekeeper.expectedSenderAgentId) {
    return hold("mailbox_fence_sender_mismatch");
  }
  if (fence.allowedIdempotencyKey !== gatekeeper.expectedIdempotencyKey) {
    return hold("mailbox_fence_idempotency_mismatch");
  }
  if (fence.consumedMessageId !== gatekeeper.expectedMessageId) {
    return hold("mailbox_fence_consumed_message_mismatch");
  }
  if (fence.expired !== false) return hold("mailbox_fence_expired");
  const { pending, claimed, deadLetter } = status.counts;
  if (pending !== 1 || claimed !== 0 ||
      !Number.isInteger(deadLetter) || deadLetter < 0) {
    return hold("mailbox_fence_counts_not_exclusive");
  }
  return { ok: true, fenceEpoch: fence.epoch };
}

/**
 * Run the pre-claim gate. ctx: {client, cfg, registration, nodeId,
 * providerSessionRef, journalAnchor, store, ownerAcceptedGaps}.
 * Returns {ok:true, evidenceContext, routeEpoch, fenceEpoch} or a
 * hold {ok:false, code}. The evidence context is persisted before
 * returning ok, so a crash after claim resumes with the same mode.
 */
export async function runPreclaimGate(ctx) {
  const { client, cfg, registration } = ctx;
  const gatekeeper = cfg.gatekeeper ?? null;
  let fenceEpoch = null;
  if (gatekeeper) {
    let status;
    try {
      status = await client.mailboxFence();
    } catch (err) {
      return hold(err?.code ?? "mailbox_fence_unavailable");
    }
    const fence = verifyMailboxFence(status, gatekeeper, cfg.recipientAgentId);
    if (!fence.ok) return fence;
    fenceEpoch = fence.fenceEpoch;
  }

  const journalAnchor = ctx.journalAnchor;
  if (!isPlain(journalAnchor)) return hold("continuity_anchor_invalid");
  let outstanding;
  try {
    outstanding = await client.outstandingCheck({
      registrationId: registration.registrationId,
      journalAnchor: {
        journalId: journalAnchor.journalId,
        lastSeq: journalAnchor.lastSeq,
        lastHash: journalAnchor.lastHash,
      },
    });
  } catch (err) {
    // Includes the server over-cap conflict: fail-closed hold,
    // never a partial zero (G3).
    return hold(err?.code ?? "outstanding_check_unavailable");
  }
  if (!isPlain(outstanding)) return hold("outstanding_check_malformed");
  // Single-page contract: requestCursor/nextCursor null, cap 1000
  // enforced server-side as a conflict. outstandingGate validates
  // the page, anchor, states and completeness.
  const gate = outstandingGate({
    pages: [outstanding],
    journalAnchor: {
      journalId: journalAnchor.journalId,
      lastSeq: journalAnchor.lastSeq,
      lastHash: journalAnchor.lastHash,
    },
    registrationId: registration.registrationId,
  });
  if (!gate.ok) return hold(gate.code, { count: gate.count ?? null });

  // G5/G6 server-bound fields ride on the outstanding-check
  // response: provenance + the stored providerThreadRef hash.
  const provenance = isPlain(outstanding.provenance)
    ? outstanding.provenance : {};
  const storedThreadHash = outstanding.providerThreadRefHash ?? null;
  const expected = {
    nodeId: ctx.nodeId,
    registrationId: registration.registrationId,
    registrationGeneration: registration.registrationGeneration,
    // Route epoch expectation comes from the gatekeeper pin when
    // declared; otherwise the server value is recorded and then
    // enforced exactly on claim + grant.
    routeEpoch: gatekeeper?.expectedRouteEpoch ??
      provenance.routeEpoch ?? null,
    accountHomeIdentityHash: sha256HexOf(registration.accountHomeIdentity),
    providerThreadRefHash: storedThreadHash,
  };
  const checked = provenanceCheck(expected, provenance);
  if (!checked.ok) return hold(checked.code);
  const subsetFields = Object.keys(expected);
  const provenanceClosed = subsetFields.every(
    (f) => checked.provenance[f] === "server");
  if (!Number.isInteger(provenance.routeEpoch) ||
      provenance.routeEpoch < 1) {
    return hold("provenance_mismatch:routeEpoch");
  }

  // G6: fix the evidence mode now. Hash-bound mode sends the
  // registration's providerThreadRef (digest must match the
  // stored hash); null-by-design sends null. A mismatch blocks
  // the claim instead of surfacing after a real submit.
  const evidenceThreadRef = storedThreadHash === null
    ? null : registration.providerThreadRef;
  const evidence = evidenceRefGate({
    storedThreadHash,
    evidenceThreadRef,
    threadRefDigest: storedThreadHash === null
      ? null : sha256HexOf(registration.providerThreadRef),
    providerSessionRef: ctx.providerSessionRef,
  });
  if (!evidence.ok) return hold(evidence.code);

  const ownerAccepted = gatekeeper?.ownerAcceptedGaps ??
    ctx.ownerAcceptedGaps ?? [];
  const gaps = dispositionGate({
    // G1/G2/G4/G7 are closed by the wired daemon paths (defer /
    // confirm branches, ackStatusDecision lookup, receipt anchor
    // persisted before send); G3/G5/G6 close only on the live
    // proof above. G5 without full server provenance is the one
    // owner-risk candidate, named per gap or it blocks.
    G1: "closed", G2: "closed", G3: "closed", G4: "closed",
    G5: provenanceClosed ? "closed" : "owner_risk",
    G6: "closed", G7: "closed",
  }, ownerAccepted);
  if (!gaps.ok) {
    return hold(`disposition_gate_blocked:${gaps.blockers.join(",")}`);
  }

  const evidenceContext = {
    registrationId: registration.registrationId,
    providerThreadRefHash: storedThreadHash,
    evidenceThreadRef,
  };
  try {
    ctx.store.setEvidenceContext(evidenceContext);
  } catch (err) {
    return hold(err?.code ?? "evidence_context_unpersisted");
  }
  return {
    ok: true,
    evidenceContext,
    routeEpoch: provenance.routeEpoch,
    fenceEpoch,
    outstanding: 0,
  };
}
