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
const ts = "2026-12-30T09:00:00Z";

// G1
test("G1 defer builds idempotent node request on proven-not-submitted", () => {
  const r = buildDeferRequest(binding, { reason: "busy", notBeforeMs: 1000, provenNotSubmitted: true, outcome: "waiting_before_accept", reasonCode: "thread_busy" });
  assert.equal(r.ok, true);
  assert.equal(r.idempotencyKey, "c1:defer");
  assert.equal(r.auth, "node");
  assert.equal(r.path, "/deliveries/d1/attempts/a1/defer");
  assert.deepEqual(r.body, {
    commandId: "c1", registrationId: "r1", claimLeaseId: "lease1",
    reason: "busy", notBeforeMs: 1000, provenNotSubmitted: true,
    proofOutcome: "waiting_before_accept", reasonCode: "thread_busy",
  });
});
test("G1 defer without proven-not-submitted proof is in_doubt, never built", () => {
  for (const provenNotSubmitted of [undefined, null, "true", 0, 1, false]) {
    const r = buildDeferRequest(binding, { reason: "busy", notBeforeMs: 0, provenNotSubmitted, outcome: "waiting_before_accept", reasonCode: "thread_busy" });
    assert.deepEqual([r.ok, r.hold, r.code],
      [false, "in_doubt", "defer_not_submitted_unproven"]);
  }
  // inject_started is durable before submit, so it is not the proof:
  // a waiting_before_accept outcome with provenNotSubmitted builds.
  assert.equal(buildDeferRequest(binding, { reason: "busy", notBeforeMs: 0, provenNotSubmitted: true, outcome: "ambiguous", reasonCode: "x" }).hold, "in_doubt");
  assert.equal(buildDeferRequest(binding).hold, "in_doubt");
  assert.equal(buildDeferRequest(binding, null).hold, "in_doubt");
});
test("G1 defer validates reason, notBeforeMs and binding schema", () => {
  const base = { reason: "busy", notBeforeMs: 0, provenNotSubmitted: true, outcome: "waiting_before_accept", reasonCode: "thread_busy" };
  assert.equal(buildDeferRequest(binding, { ...base, reason: "later" }).ok, false);
  assert.equal(buildDeferRequest(binding, { ...base, notBeforeMs: -1 }).ok, false);
  assert.equal(buildDeferRequest(binding, { ...base, notBeforeMs: 1.5 }).ok, false);
  assert.equal(buildDeferRequest(binding, { ...base, notBeforeMs: "0" }).ok, false);
  assert.equal(buildDeferRequest({ ...binding, claimLeaseId: " " }, base).ok, false);
  assert.equal(buildDeferRequest(null, base).ok, false);
});
test("G1 defer result must prove release + budget restore + full binding", () => {
  const good = { ...binding, disposition: "deferred", queueState: "pending", attemptCountRestored: true, nextRetryAt: ts, idempotentReplay: false };
  assert.equal(validateDeferResult(binding, good).retryBudgetRestored, true);
  assert.equal(validateDeferResult(binding, { ...good, attemptCountRestored: false }).hold, "canonical_pending");
  assert.equal(validateDeferResult(binding, { ...good, queueState: "claimed" }).ok, false);
  assert.equal(validateDeferResult(binding, { ...good, disposition: "denied" }).ok, false);
  assert.equal(validateDeferResult(binding, { ...good, nextRetryAt: "t" }).ok, false);
  assert.equal(validateDeferResult(binding, { ...good, registrationId: "other" }).code, "defer_result_binding_mismatch");
  assert.equal(validateDeferResult(binding, { ...good, claimLeaseId: "other" }).ok, false);
  const missingLease = { ...good };
  delete missingLease.claimLeaseId;
  assert.equal(validateDeferResult(binding, missingLease).ok, false);
  assert.equal(validateDeferResult(binding, null).ok, false);
  assert.equal(validateDeferResult(binding, []).ok, false);
});

// G2
test("G2 confirm covers denied without admission, stays claimed, no ACK", () => {
  const req = buildDispositionConfirm(binding, { disposition: "denied", reasonCode: "stale_epoch" });
  assert.equal(req.ok, true);
  const res = validateDispositionConfirm(binding, "denied",
    { ...binding, disposition: "denied", queueState: "claimed", idempotentReplay: true });
  assert.deepEqual([res.ok, res.ack], [true, false]);
});
test("G2 confirm rejects wrong queue effect and unmappable disposition", () => {
  assert.equal(buildDispositionConfirm(binding, { disposition: "delivered", reasonCode: "x" }).ok, false);
  const res = validateDispositionConfirm(binding, "deferred",
    { ...binding, disposition: "deferred", queueState: "claimed", idempotentReplay: false });
  assert.equal(res.hold, "canonical_pending");
});
test("G2 disposition enum is own-key only, prototype names rejected", () => {
  for (const disposition of ["toString", "constructor", "__proto__", "hasOwnProperty", "", null, 7]) {
    assert.equal(buildDispositionConfirm(binding, { disposition, reasonCode: "x" }).code,
      "confirm_disposition_unmappable");
    assert.equal(validateDispositionConfirm(binding, disposition,
      { ...binding, disposition, queueState: "pending", idempotentReplay: false }).ok, false);
  }
});
test("G2 confirm result must echo full binding", () => {
  const good = { ...binding, disposition: "aborted_before_effect", queueState: "pending", idempotentReplay: false };
  assert.equal(validateDispositionConfirm(binding, "aborted_before_effect", good).ok, true);
  for (const field of ["deliveryId", "attemptId", "commandId", "registrationId", "claimLeaseId"]) {
    assert.equal(validateDispositionConfirm(binding, "aborted_before_effect",
      { ...good, [field]: "other" }).code, "confirm_result_binding_mismatch");
    const missing = { ...good };
    delete missing[field];
    assert.equal(validateDispositionConfirm(binding, "aborted_before_effect", missing).ok, false);
  }
  assert.equal(buildDispositionConfirm(binding, { disposition: "denied", reasonCode: " " }).ok, false);
});

// G3
const anchor = { journalId: "j1", lastSeq: 7, lastHash: digest };
const page = (over = {}) => ({
  registrationId: "r1", snapshotVersion: "s1",
  requestCursor: null, nextCursor: null,
  continuityAnchor: anchor, attempts: [], ...over,
});
const gate = (pages, over = {}) =>
  outstandingGate({ pages, journalAnchor: anchor, registrationId: "r1", ...over });
const attempt = (over = {}) => ({
  deliveryId: "d1", attemptId: "a1", commandId: "c1", state: "in_doubt", ...over,
});

test("G3 complete single-snapshot enumeration with anchor opens gate", () => {
  assert.equal(gate([page()]).ok, true);
  assert.equal(gate([page({ nextCursor: "c-1" }),
    page({ requestCursor: "c-1" })]).ok, true);
  // Three-page chain: null -> c-1 -> c-2 -> null.
  assert.equal(gate([
    page({ nextCursor: "c-1" }),
    page({ requestCursor: "c-1", nextCursor: "c-2" }),
    page({ requestCursor: "c-2" }),
  ]).ok, true);
});
test("G3 partial pages, version change, anchor mismatch, open attempt all block", () => {
  assert.equal(gate([page({ nextCursor: "x" })]).ok, false);
  assert.equal(gate([page({ nextCursor: "c-1" }),
    page({ requestCursor: "c-1", snapshotVersion: "s2" })]).ok, false);
  assert.equal(gate([page()], { journalAnchor: { ...anchor, lastSeq: 8 } }).ok, false);
  assert.equal(gate([page({ attempts: [attempt()] })]).count, 1);
  assert.equal(gate([]).ok, false);
});
test("G3 pagination chain must be well-formed and cursor-distinct", () => {
  // Premature null cursor followed by more pages.
  assert.equal(gate([page(), page()]).code, "outstanding_pagination_invalid");
  // Repeated cursor (cycle / replayed page).
  assert.equal(gate([page({ nextCursor: "c-1" }),
    page({ requestCursor: "c-1", nextCursor: "c-1" }),
    page({ requestCursor: "c-1" })]).ok, false);
  // Non-string / empty cursors.
  assert.equal(gate([page({ nextCursor: "" }), page({ requestCursor: "" })]).ok, false);
  assert.equal(gate([page({ nextCursor: 7 }), page()]).ok, false);
  assert.equal(gate([page({ nextCursor: undefined })]).ok, false);
});
test("G3 cursor chain linkage blocks dropped, spliced, reordered pages", () => {
  const chain = "outstanding_cursor_chain_invalid";
  const p1 = page({ nextCursor: "c-1" });
  const p2 = page({ requestCursor: "c-1", nextCursor: "c-2" });
  const p3 = page({ requestCursor: "c-2" });
  assert.equal(gate([p1, p2, p3]).ok, true);
  // Dropped middle page: p3 was fetched with c-2, previous nextCursor c-1.
  assert.equal(gate([p1, p3]).code, chain);
  // Spliced page from another enumeration (same snapshot/anchor shape).
  assert.equal(gate([p1, page({ requestCursor: "x-9" })]).code, chain);
  assert.equal(gate([p1, p2, page({ requestCursor: "x-9" })]).code, chain);
  // Reordered pages: p3 before p2 breaks both links.
  assert.equal(gate([p1, p3, p2]).code, chain);
  assert.equal(gate([p2, p1, p3]).code, chain);
  // First page must start the chain at exactly null.
  assert.equal(gate([page({ requestCursor: "c-1" })]).code, chain);
  assert.equal(gate([page({ requestCursor: undefined })]).code, chain);
  const noRequestCursor = page();
  delete noRequestCursor.requestCursor;
  assert.equal(gate([noRequestCursor]).code, chain);
  // Later page missing its requestCursor cannot prove linkage.
  const unlinked = { ...p3 };
  delete unlinked.requestCursor;
  assert.equal(gate([p1, p2, unlinked]).code, chain);
  // Final page must end the chain: non-null nextCursor is incomplete.
  assert.equal(gate([p1, p2]).code, "outstanding_pagination_incomplete");
});
test("G3 anchor schema and per-page anchor are validated", () => {
  for (const bad of [
    { journalId: "", lastSeq: 7, lastHash: digest },
    { journalId: "j1", lastSeq: 0, lastHash: digest },
    { journalId: "j1", lastSeq: -1, lastHash: digest },
    { journalId: "j1", lastSeq: 7.5, lastHash: digest },
    { journalId: "j1", lastSeq: "7", lastHash: digest },
    { journalId: "j1", lastSeq: 7, lastHash: "not-a-digest" },
    { journalId: "j1", lastSeq: 7 },
    null, "j1", [],
  ]) {
    assert.equal(gate([page({ continuityAnchor: bad })],
      { journalAnchor: bad }).code, "continuity_anchor_invalid");
  }
  // Second page carrying a different anchor blocks even if first matches.
  const other = { ...anchor, lastSeq: 9 };
  assert.equal(gate([page({ nextCursor: "c-1" }),
    page({ requestCursor: "c-1", continuityAnchor: other })]).code, "continuity_anchor_mismatch");
});
test("G3 page and attempt schema/state are validated, nothing filtered", () => {
  assert.equal(gate([null]).ok, false);
  assert.equal(gate(["page"]).ok, false);
  assert.equal(gate([page({ registrationId: "other" })]).ok, false);
  assert.equal(gate([page()], { registrationId: "" }).ok, false);
  assert.equal(gate([page({ attempts: undefined })]).ok, false);
  assert.equal(gate([page({ attempts: "none" })]).ok, false);
  for (const state of ["claimed", "pending", "acked", "garbage", "", null, undefined]) {
    assert.equal(gate([page({ attempts: [attempt({ state })] })]).code,
      "outstanding_attempt_state_invalid");
  }
  assert.equal(gate([page({ attempts: [null] })]).ok, false);
  assert.equal(gate([page({ attempts: [attempt({ attemptId: "" })] })]).ok, false);
  // Duplicate attempt across pages: pagination overlap blocks.
  assert.equal(gate([page({ nextCursor: "c-1", attempts: [attempt()] }),
    page({ requestCursor: "c-1", attempts: [attempt()] })]).code, "outstanding_attempt_duplicate");
  assert.equal(outstandingGate(null).ok, false);
  assert.equal(outstandingGate().ok, false);
});

// G4
test("G4 acked with batch+ackedAt completes; claimed re-ACKs once; else hold", () => {
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "acked", batchId: "lease1", ackedAt: ts }).action, "complete");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "acked", batchId: "lease1" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "acked", batchId: "lease1", ackedAt: "t" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "claimed", batchId: "lease1" }).action, "reack_once");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "claimed", batchId: "other" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1", queueState: "pending" }).hold, "ack_unknown");
  assert.equal(ackStatusDecision(binding, null).hold, "ack_unknown");
});
test("G4 unknown queue state holds without echoing untrusted state", () => {
  const r = ackStatusDecision(binding, { deliveryId: "d1", queueState: "weird;state" });
  assert.deepEqual([r.ok, r.hold, r.code], [false, "ack_unknown", "ack_status_unknown"]);
  assert.equal(ackStatusDecision(binding, { deliveryId: "d1" }).code, "ack_status_unknown");
});

// G5
test("G5 provenance labels local-only fields and holds on mismatch", () => {
  const expected = { nodeId: "n1", registrationId: "r1", registrationGeneration: "2", messageId: "m1", deliveryId: "d1", attemptId: "a1", routeEpoch: "3", accountHomeIdentityHash: digest, providerThreadRefHash: null };
  const full = provenanceCheck(expected, { ...expected });
  assert.equal(full.fullyServerBound, true);
  const partial = provenanceCheck(expected, { registrationId: "r1" });
  assert.equal(partial.ok, true);
  assert.ok(partial.localOnly.includes("nodeId"));
  assert.equal(provenanceCheck(expected, { nodeId: "other" }).ok, false);
});
test("G5 provenance rejects non-scalar server values and missing expectation", () => {
  const expected = { nodeId: "n1" };
  for (const nodeId of [true, {}, [], "", " "]) {
    assert.equal(provenanceCheck(expected, { nodeId }).ok, false);
  }
  assert.equal(provenanceCheck({}, { nodeId: "undefined" }).ok, false);
  assert.equal(provenanceCheck(null, { nodeId: "n1" }).ok, false);
  assert.equal(provenanceCheck(expected, "n1").ok, false);
  assert.equal(provenanceCheck(expected, null).localOnly.length, 9);
  // Explicit null thread hash is server-bound null-by-design (G6).
  assert.equal(provenanceCheck({ ...expected, providerThreadRefHash: null }, { providerThreadRefHash: null }).provenance.providerThreadRefHash, "server");
});

// G6
test("G6 thread-ref alignment decided before claim", () => {
  assert.equal(evidenceRefGate({ storedThreadHash: digest, evidenceThreadRef: null, threadRefDigest: null, providerSessionRef: "s" }).code, "evidence_thread_ref_misaligned");
  assert.equal(evidenceRefGate({ storedThreadHash: digest, evidenceThreadRef: "t", threadRefDigest: digest, providerSessionRef: "s" }).ok, true);
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: null, providerSessionRef: "s" }).threadRefMode, "null_by_design");
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: null, providerSessionRef: null }).ok, false);
});
test("G6 malformed stored hash is a hold, never null-by-design", () => {
  for (const storedThreadHash of ["not-a-digest", 7, true, {}, []]) {
    assert.equal(evidenceRefGate({ storedThreadHash, evidenceThreadRef: null, providerSessionRef: "s" }).code,
      "evidence_thread_hash_invalid");
  }
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: 7, providerSessionRef: "s" }).ok, false);
  assert.equal(evidenceRefGate({ storedThreadHash: null, evidenceThreadRef: null, threadRefDigest: digest, providerSessionRef: "s" }).ok, false);
  assert.equal(evidenceRefGate(null).ok, false);
});

// G7
test("G7 digest-only receipt proof reconciles; any mismatch stays in_doubt", () => {
  const journal = { commandId: "c1", correlationId: "corr:c1", contentDigest: digest, threadRefDigest: digest, homeDigest: digest, rolloutDigest: digest };
  assert.equal(receiptRecoveryDecision(journal, { ...journal }).action, "reconcile_delivered");
  assert.equal(receiptRecoveryDecision(journal, { ...journal, rolloutDigest: "b".repeat(64) }).hold, "in_doubt");
  assert.equal(receiptRecoveryDecision(journal, null).hold, "in_doubt");
  assert.equal(receiptRecoveryDecision(journal, { ...journal, contentDigest: "not-a-digest" }).ok, false);
  assert.equal(receiptRecoveryDecision([], []).hold, "in_doubt");
});

// Pre-claim gate
test("gate blocks open gaps; owner risk must name each gap", () => {
  const all = { G1: "closed", G2: "closed", G3: "closed", G4: "closed", G5: "closed", G6: "closed", G7: "closed" };
  assert.equal(dispositionGate(all).ok, true);
  assert.deepEqual(dispositionGate({ ...all, G1: "open" }).blockers, ["G1"]);
  assert.equal(dispositionGate({ ...all, G1: "owner_risk" }).ok, false);
  assert.equal(dispositionGate({ ...all, G1: "owner_risk" }, ["G1"]).ok, true);
  assert.equal(dispositionGate({}).blockers.length, 7);
  assert.equal(dispositionGate(null).blockers.length, 7);
  assert.equal(dispositionGate({ ...all, G1: "owner_risk" }, "G1").ok, false);
});
test("G3 is nonwaivable: owner_risk and not_applicable never open it", () => {
  const all = { G1: "closed", G2: "closed", G3: "closed", G4: "closed", G5: "closed", G6: "closed", G7: "closed" };
  assert.deepEqual(dispositionGate({ ...all, G3: "owner_risk" }, ["G3"]).blockers, ["G3"]);
  assert.deepEqual(dispositionGate({ ...all, G3: "not_applicable" }).blockers, ["G3"]);
  assert.deepEqual(dispositionGate({ ...all, G3: "open" }, ["G1", "G2", "G3", "G4", "G5", "G6", "G7"]).blockers, ["G3"]);
});
