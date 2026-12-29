// Fault matrix F-01 (happy path) and F-02 (response loss) at L3:
// journal sidecar + wrapper/MockCodexSeam + FakeS1/FakePool composed
// through adapters.mjs. Invariants asserted throughout: sendCount
// 0/1, no ACK before canonical settled, no ID remint on retry.
import test from "node:test";
import assert from "node:assert/strict";
import { SeamError } from "../../src/codex-b/contract.mjs";
import {
  IDS, classifyRecovery, rehearsalBinding, setupRehearsal,
} from "./harness.mjs";
import { evidenceIdFor, sha256DigestOf } from "./adapters.mjs";

const LOCAL_ONLY = [
  "homeRef", "homeIdentityLocal", "providerThreadRef", "workspaceRef",
];

function assertNoLocalFields(value, label) {
  const serialized = JSON.stringify(value);
  for (const field of LOCAL_ONLY) {
    assert.ok(!serialized.includes(`"${field}"`), `${label} leaked ${field}`);
  }
}

test("F-01 happy path: one send, canonical before settled, ACK last", async (t) => {
  const ctx = setupRehearsal(t);
  const result = await ctx.run();
  assert.deepEqual(result, { status: "settled", disposition: "delivered" });
  assert.deepEqual(ctx.transitions(), [
    "journal_initialized", "intent_prepared", "admission_granted",
    "inject_started", "outcome_recorded", "canonical_confirmed", "settled",
  ]);
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.ackSpy.count, 1);
  assert.equal(ctx.s1.grantCount, 1);
  // Route was entered only with inject_started durable + anchored.
  assert.deepEqual(ctx.route.invariantChecks, [{
    lastTransition: "inject_started",
    injectStartedSeq: 4,
    lastSeq: 4,
    anchorLastSeq: 4,
  }]);
  // Submitted is not delivered; only observe carries evidence.
  const [submitted, delivered] = ctx.route.observations;
  assert.equal(submitted.outcome, "submitted");
  assert.equal(submitted.evidence, undefined);
  assert.equal(delivered.outcome, "delivered");
  assert.equal(delivered.evidence.eventComplete, true);
  assert.equal(delivered.evidence.evidenceId, evidenceIdFor(IDS.commandId));
  // Send args: Hide::Never, exact correlation/digest, clean env.
  const send = ctx.seam.calls.find((call) => call.name === "sendIfLoaded");
  assert.equal(send.args.hide, "Never");
  assert.equal(send.args.commandId, IDS.commandId);
  assert.equal(send.args.correlationId, `corr:${IDS.commandId}`);
  assert.equal(send.args.payloadDigest, sha256DigestOf("rehearsal payload"));
  assert.notEqual(send.args.payloadDigest, ctx.binding.payloadDigest);
  assert.equal(
    ctx.route.lastDigestBinding.serverDeliveryBindingDigest,
    ctx.binding.payloadDigest.replace(/^sha256:/, ""));
  assert.equal(
    ctx.route.lastDigestBinding.submittedContentDigest,
    send.args.payloadDigest);
  assert.equal(send.args.env.CODEX_HOME, send.args.env.CODEX_SQLITE_HOME);
  // Pool checked pre_intent then recheck; permission rechecked fresh.
  assert.deepEqual(
    ctx.pool.calls.map((call) => call.purpose), ["pre_intent", "recheck"]);
  assert.equal(ctx.s1.recheckCalls.length, 2); // gate + I-01 final gate
  // Canonical confirm exactly once, mapped to accepted evidence.
  assert.equal(ctx.s1.canonicalCalls.length, 1);
  assert.equal(ctx.s1.canonicalCalls[0].disposition, "delivered");
  assert.equal(
    ctx.s1.canonicalCalls[0].evidenceId, evidenceIdFor(IDS.commandId));
  const [evidence] = [...ctx.s1.evidenceById.values()];
  assert.equal(evidence.evidence.kind, "accepted_to_session");
  assert.equal(evidence.evidence.sideEffect, "accepted");
  assert.equal(evidence.evidence.providerThreadRef, null);
  assert.equal(
    evidence.evidence.payloadDigest,
    ctx.binding.payloadDigest.replace(/^sha256:/, ""));
  // S1 flat request shape; journalAnchor dropped explicitly, not sent.
  assert.equal(ctx.s1.flatRequests[0].flat.leaseId, IDS.claimLeaseId);
  assert.match(ctx.s1.flatRequests[0].flat.payloadDigest, /^[0-9a-f]{64}$/);
  assert.deepEqual(ctx.s1.flatRequests[0].droppedFields, ["journalAnchor"]);
  // Grant provenance: server-bound vs local-context fields are marked.
  assert.equal(ctx.s1.provenance.messageId, "local_binding_context");
  assert.equal(
    ctx.s1.provenance.registrationGeneration, "local_registration_context");
  assert.equal(
    ctx.s1.provenance.accountHomeIdentity, "local_registration_context");
  assert.equal(ctx.s1.provenance.commandId, "s1_grant");
  // No local-only field reached the server on any port.
  assertNoLocalFields(ctx.s1.admissionRequests, "admission");
  assertNoLocalFields(ctx.s1.recheckCalls, "recheck");
  assertNoLocalFields(ctx.s1.canonicalCalls, "canonical");
  // Same attempt again: never a second send or a reminted commandId.
  await assert.rejects(
    ctx.sidecar.runAttempt(ctx.binding),
    (error) => error.code === "attempt_already_journaled",
  );
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.s1.grantCount, 1);
});

test("F-02a ambiguous seam throw: in_doubt, lane blocked, no ACK", async (t) => {
  const ctx = setupRehearsal(t, {
    seam: { sendError: new SeamError("submit_ambiguous") },
  });
  const result = await ctx.run();
  assert.deepEqual(result, { status: "in_doubt" });
  assert.deepEqual(ctx.transitions(), [
    "journal_initialized", "intent_prepared", "admission_granted",
    "inject_started", "outcome_recorded", "in_doubt",
  ]);
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.s1.canonicalCalls.length, 0);
  assert.equal(ctx.ackSpy.count, 0);
  // No replacement permit may be issued after ambiguity.
  assert.equal(ctx.authority.issuePermit().ok, false);
  // Lane blocked for the next attempt; same attempt never reinjects.
  await assert.rejects(
    ctx.sidecar.runAttempt(rehearsalBinding({
      commandId: IDS.commandId2, attemptId: "att-2", messageId: "msg-2",
    })),
    (error) => error.code === "lane_blocked_in_doubt",
  );
  await assert.rejects(
    ctx.sidecar.runAttempt(ctx.binding),
    (error) => error.code === "attempt_already_journaled",
  );
  assert.equal(ctx.sendCount(), 1);
});

test("F-02b submitted:false and missing receipt both settle in_doubt", async (t) => {
  const falseCtx = setupRehearsal(t);
  falseCtx.seam.sendIfLoaded = async (args) => {
    falseCtx.seam.calls.push({ name: "sendIfLoaded", args });
    return { submitted: false };
  };
  assert.deepEqual(await falseCtx.run(), { status: "in_doubt" });
  assert.equal(falseCtx.sendCount(), 1);
  assert.equal(falseCtx.ackSpy.count, 0);
  assert.ok(!falseCtx.transitions().includes("settled"));

  const missingCtx = setupRehearsal(t, {
    seam: { receiptError: new SeamError("receipt_missing") },
  });
  assert.deepEqual(await missingCtx.run(), { status: "in_doubt" });
  assert.equal(missingCtx.sendCount(), 1);
  assert.equal(missingCtx.route.observations[0].outcome, "submitted");
  assert.equal(missingCtx.route.observations[1].outcome, "in_doubt");
  assert.equal(missingCtx.route.observations[1].code, "receipt_missing");
  assert.equal(missingCtx.s1.canonicalCalls.length, 0);
  assert.equal(missingCtx.ackSpy.count, 0);
});

test("F-02c late exact receipt reconciles in_doubt without resend", async (t) => {
  const ctx = setupRehearsal(t, {
    seam: { sendError: new SeamError("submit_ambiguous") },
  });
  assert.deepEqual(await ctx.run(), { status: "in_doubt" });
  assert.equal(ctx.ackSpy.count, 0);
  const observed = await ctx.route.observeReceipt(ctx.binding);
  assert.equal(observed.outcome, "delivered");
  const proof = {
    kind: "exact_receipt",
    evidenceId: observed.evidence.evidenceId,
    receiptRef: observed.receipt.eventId,
  };
  const settled = await ctx.sidecar.reconcileInDoubt(IDS.commandId, proof);
  assert.deepEqual(settled, { status: "settled", disposition: "delivered" });
  assert.deepEqual(ctx.transitions().slice(-4), [
    "outcome_recorded", "reconciled_delivered",
    "canonical_confirmed", "settled",
  ]);
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.s1.canonicalCalls.length, 1);
  // Caller ACKs only now, after settled is durable.
  ctx.ackSpy.count += 1;
  // Idempotent reconcile: same proof, no new records, no re-confirm.
  const recordCount = ctx.journal.allRecords.length;
  assert.deepEqual(
    await ctx.sidecar.reconcileInDoubt(IDS.commandId, proof), settled);
  assert.equal(ctx.journal.allRecords.length, recordCount);
  assert.equal(ctx.s1.canonicalCalls.length, 1);
  // Different proof after settlement is refused, never overwritten.
  await assert.rejects(
    ctx.sidecar.reconcileInDoubt(IDS.commandId, {
      kind: "exact_receipt", evidenceId: "ev:other", receiptRef: "rc-other",
    }),
    (error) => error.code === "attempt_already_settled",
  );
  assert.equal(ctx.sendCount(), 1);
});

test("F-02d canonical response loss: pending, resume re-confirms only", async (t) => {
  for (const verdict of ["unknown", "throw"]) {
    const ctx = setupRehearsal(t);
    ctx.s1.confirmScript = [verdict];
    const result = await ctx.run();
    assert.deepEqual(result, {
      status: "canonical_pending", disposition: "delivered",
    }, verdict);
    assert.deepEqual(ctx.transitions(), [
      "journal_initialized", "intent_prepared", "admission_granted",
      "inject_started", "outcome_recorded",
    ], verdict);
    assert.equal(ctx.sendCount(), 1, verdict);
    assert.equal(ctx.ackSpy.count, 0, verdict);
    // Lane stays blocked while canonical is unconfirmed.
    await assert.rejects(
      ctx.sidecar.runAttempt(rehearsalBinding({
        commandId: IDS.commandId2, attemptId: "att-2", messageId: "msg-2",
      })),
      (error) => error.code === "lane_blocked_open_attempt",
    );
    const resumed = await ctx.sidecar.resumeCanonical(IDS.commandId);
    assert.deepEqual(
      resumed, { status: "settled", disposition: "delivered" }, verdict);
    // Resume re-confirmed the same evidence; no resubmit, no remint.
    assert.equal(ctx.sendCount(), 1, verdict);
    assert.equal(ctx.s1.canonicalCalls.length, 2, verdict);
    assert.equal(
      ctx.s1.canonicalCalls[0].evidenceId,
      ctx.s1.canonicalCalls[1].evidenceId, verdict);
    assert.equal(ctx.s1.evidenceById.size, 1, verdict);
    assert.deepEqual(ctx.transitions().slice(-2), [
      "canonical_confirmed", "settled",
    ], verdict);
  }
});

test("F-02e admission response loss: safe hold, no resume path yet", async (t) => {
  const ctx = setupRehearsal(t);
  // Grant committed server-side, response lost on the wire.
  ctx.s1.admissionScript = async (request, fake) => {
    fake.grants.set(request.binding.commandId, { admissionId: "adm-1" });
    fake.grantCount = 1;
    throw new Error("response lost");
  };
  const result = await ctx.run();
  assert.deepEqual(result, { status: "hold_unknown" });
  assert.deepEqual(ctx.transitions(), [
    "journal_initialized", "intent_prepared", "admission_unknown",
  ]);
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.ackSpy.count, 0);
  assert.equal(ctx.s1.grants.size, 1);
  // Known gap (matrix F-02e): no lookup/resume admission port, so the
  // hold is safe but stuck; rerunning never mints a new commandId.
  await assert.rejects(
    ctx.sidecar.runAttempt(ctx.binding),
    (error) => error.code === "attempt_already_journaled",
  );
  const attempt = ctx.sidecar.attempts().get(IDS.commandId);
  // Even knowing server-side that a grant committed, recovery holds:
  // the local journal never retained the grant/admissionId, and no
  // lookup port exists to fetch it (matrix F-02e gap, confirmed).
  assert.equal(
    classifyRecovery(attempt, {
      serverAdmission: "granted", tornTailAfter: false,
    }),
    "hold_unknown",
  );
  assert.equal(ctx.s1.grants.size, 1);
});
