import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDeferRequest, validateDeferResult,
  buildDispositionConfirm, validateDispositionConfirm,
  outstandingGate, ackStatusDecision, provenanceCheck,
  evidenceRefGate, receiptRecoveryDecision, dispositionGate,
} from "../../src/composition/disposition-v2.mjs";

const binding = {
  deliveryId: "d1", attemptId: "a1", commandId: "c1",
  registrationId: "r1", claimLeaseId: "lease1",
};
const digest = "a".repeat(64);

// G1
test("G1 defer builds idempotent node request before inject", () => {
  const r = buildDeferRequest(binding, { reason: "busy", notBeforeMs: 1000, injectStarted: false });
  assert.equal(r.ok, true);
  assert.equal(r.idempotencyKey, "c1:defer");
  assert.equal(r.auth, "node");
});
test("G1 defer after inject_started is in_doubt, never built", () => {
  const r = buildDeferRequest(binding, { reason: "busy", notBeforeMs: 0, injectStarted: true });
  assert.deepEqual([r.ok, r.hold], [false, "in_doubt"]);
});
test("G1 defer result must prove release + budget restore", () => {
  const good = { ...binding, queueState: "pending", attemptCountRestored: true, nextRetryAt: "t", idempotentReplay: false };
  assert.equal(validateDeferResult(binding, good).retryBudgetRestored, true);
  assert.equal(validateDeferResult(binding, { ...good, attemptCountRestored: false }).hold, "canonical_pending");
  assert.equal(validateDeferResult(binding, { ...good, queueState: "claimed" }).ok, false);
  assert.equal(validateDeferResult(binding, null).ok, false);
});

// G2
test("G2 confirm covers denied without admission, stays claimed, no ACK", () => {
  const req = buildDispositionConfirm(binding, { disposition: "denied", reasonCode: "stale_epoch" });
  assert.equal(req.ok, true);
  const res = validateDispositionConfirm(binding, "denied",
    { attemptId: "a1", commandId: "c1", disposition: "denied", queueState: "claimed", idempotentReplay: true });
  assert.deepEqual([res.ok, res.ack], [true, false]);
});
test("G2 confirm rejects wrong queue effect and unmappable disposition", () => {
  assert.equal(buildDispositionConfirm(binding, { disposition: "delivered", reasonCode: "x" }).ok, false);
  const res = validateDispositionConfirm(binding, "deferred",
    { attemptId: "a1", commandId: "c1", disposition: "deferred", queueState: "claimed", idempotentReplay: false });
  assert.equal(res.hold, "canonical_pending");
});

// G3
const anchor = { journalId: "j1", lastSeq: 7, lastHash: digest };
test("G3 complete single-snapshot enumeration with anchor opens gate", () => {
  const pages = [{ snapshotVersion: "s1", nextCursor: null, continuityAnchor: anchor, attempts: [] }];
  assert.equal(outstandingGate({ pages, journalAnchor: anchor }).ok, true);
});
test("G3 partial pages, version change, anchor mismatch, open attempt all block", () => {
  const base = { snapshotVersion: "s1", nextCursor: null, continuityAnchor: anchor, attempts: [] };
  assert.equal(outstandingGate({ pages: [{ ...base, nextCursor: "x" }], journalAnchor: anchor }).ok, false);
  assert.equal(outstandingGate({ pages: [base, { ...base, snapshotVersion: "s2" }], journalAnchor: anchor }).ok, false);
  assert.equal(outstandingGate({ pages: [base], journalAnchor: { ...anchor, lastSeq: 8 } }).ok, false);
  assert.equal(outstandingGate({ pages: [{ ...base, attempts: [{ state: "in_doubt" }] }], journalAnchor: anchor }).count, 1);
  assert.equal(outstandingGate({ pages: [], journalAnchor: anchor }).ok, false);
});

// G4
test("G4 acked with batch+ackedAt completes; claimed re-ACKs once; else hold", () => {
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "acked", batchId: "lease1", ackedAt: "t" }).action, "complete");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "acked", batchId: "lease1" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "claimed", batchId: "lease1" }).action, "reack_once");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "pending" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, null).hold, "ack_unknown");
});

// G5
test("G5 provenance labels local-only fields and holds on mismatch", () => {
  const expected = { nodeId: "n1", registrationId: "r1", registrationGeneration: "2", messageId: "m1", deliveryId: "d1", attemptId: "a1", routeEpoch: "3", accountHomeIdentity: "h1" };
  const full = provenanceCheck(expected, { ...expected });
  assert.equal(full.fullyServerBound, true);
  const partial = provenanceCheck(expected, { registrationId: "r1" });
  assert.equal(partial.ok, true);
  assert.ok(partial.localOnly.includes("nodeId"));
  assert.equal(provenanceCheck(expected, { nodeId: "other" }).ok, false);
});

// G6
test("G6 thread-ref alignment decided before claim", () => {
  assert.equal(evidenceRefGate({ storedThreadHash: digest, evidenceThreadRef: null, threadRefDigest: null, providerSessionRef: "s" }).code, "evidence_thread_ref_misaligned");
  assert.equal(evidenceRefGate({ storedThreadHash: digest, evidenceThreadRef: "t", threadRefDigest: digest, providerSessionRef: "s" }).ok, true);
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: null, providerSessionRef: "s" }).threadRefMode, "null_by_design");
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: null, providerSessionRef: null }).ok, false);
});

// G7
test("G7 digest-only receipt proof reconciles; any mismatch stays in_doubt", () => {
  const journal = { commandId: "c1", correlationId: "corr:c1", contentDigest: digest, threadRefDigest: digest, homeDigest: digest, rolloutDigest: digest };
  assert.equal(receiptRecoveryDecision(journal, { ...journal }).action, "reconcile_delivered");
  assert.equal(receiptRecoveryDecision(journal, { ...journal, rolloutDigest: "b".repeat(64) }).hold, "in_doubt");
  assert.equal(receiptRecoveryDecision(journal, null).hold, "in_doubt");
  assert.equal(receiptRecoveryDecision(journal, { ...journal, contentDigest: "not-a-digest" }).ok, false);
});

// Pre-claim gate
test("gate blocks open gaps; owner risk must name each gap", () => {
  const all = { G1: "closed", G2: "closed", G3: "closed", G4: "closed", G5: "closed", G6: "closed", G7: "closed" };
  assert.equal(dispositionGate(all).ok, true);
  assert.deepEqual(dispositionGate({ ...all, G1: "open" }).blockers, ["G1"]);
  assert.equal(dispositionGate({ ...all, G1: "owner_risk" }).ok, false);
  assert.equal(dispositionGate({ ...all, G1: "owner_risk" }, ["G1"]).ok, true);
  assert.equal(dispositionGate({}).blockers.length, 7);
});
