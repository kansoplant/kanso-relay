import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Code,
  Outcome,
  buildEvidence,
  classifyCompletion,
  makeDelivery,
  makeReceipt,
  makeRegistration,
  makeRolloutSnapshot,
  mapOutcome,
  reconcileEvidence,
  sha256Digest,
  verifyReceipt,
  verifyRolloutSnapshot,
} from "../../src/codex-b/index.mjs";

const registration = makeRegistration();
const delivery = makeDelivery();
const before = makeRolloutSnapshot();
const receipt = makeReceipt({ registration, delivery, before });

describe("rollout snapshot integrity", () => {
  it("accepts an exact snapshot and fails closed on broken integrity", () => {
    assert.deepEqual(verifyRolloutSnapshot({ registration, snapshot: before }), {
      ok: true,
    });
    for (const snapshot of [
      null,
      { ...before, readable: false },
      // Torn/unproven tail event: not positively complete.
      { ...before, eventComplete: false },
      { ...before, eventComplete: undefined },
      { ...before, tailHash: undefined },
      { ...before, tailHash: "sha256:xyz" },
      { ...before, rolloutId: "" },
      { ...before, offset: -1 },
      { ...before, sequence: 7.5 },
      { ...before, idle: "yes" },
    ]) {
      assert.equal(
        verifyRolloutSnapshot({ registration, snapshot }).code,
        Code.ROLLOUT_UNREADABLE,
      );
    }
    assert.equal(
      verifyRolloutSnapshot({
        registration,
        snapshot: { ...before, threadId: "thread-other" },
      }).code,
      Code.THREAD_HOME_MISMATCH,
    );
  });
});

describe("receipt exact event integrity", () => {
  const base = { registration, delivery, before };

  it("accepts only an exact receipt chained from the pre-submit tail", () => {
    assert.deepEqual(verifyReceipt({ ...base, receipt }), { ok: true });
    assert.equal(verifyReceipt({ ...base, receipt: null }).code, Code.RECEIPT_MISSING);
    assert.equal(
      verifyReceipt({ ...base, receipt: { ...receipt, readable: false } }).code,
      Code.RECEIPT_UNREADABLE,
    );
    assert.equal(
      verifyReceipt({ ...base, receipt: { ...receipt, recorded: false } }).code,
      Code.RECEIPT_MISSING,
    );
    // No positive complete-event proof: incomplete, never delivered.
    for (const patch of [{ eventComplete: false }, { eventComplete: undefined }]) {
      assert.equal(
        verifyReceipt({ ...base, receipt: { ...receipt, ...patch } }).code,
        Code.RECEIPT_INCOMPLETE,
      );
    }
    // A torn chain entry breaks completeness even when the receipt
    // event itself claims complete.
    assert.equal(
      verifyReceipt({
        ...base,
        receipt: {
          ...receipt,
          chain: [{ ...receipt.chain[0], eventComplete: false }],
        },
      }).code,
      Code.RECEIPT_INCOMPLETE,
    );
    assert.equal(
      verifyReceipt({ ...base, before: { ...before, tailHash: "bad" }, receipt }).code,
      Code.ROLLOUT_UNREADABLE,
    );
  });

  it("rejects every exact-binding break, including correlation", () => {
    for (const patch of [
      { threadId: "thread-other" },
      { homeIdentity: "other-home" },
      { rolloutId: "rollout-other" },
      // Identical content, different command/correlation: not this delivery.
      { commandId: "cmd-2" },
      { correlationId: "corr-2" },
      { payloadDigest: sha256Digest("other payload") },
      { eventId: "" },
      { eventHash: "sha256:xyz" },
      { offset: before.offset },
    ]) {
      assert.equal(
        verifyReceipt({ ...base, receipt: { ...receipt, ...patch } }).code,
        Code.RECEIPT_MISMATCH,
        JSON.stringify(patch),
      );
    }
  });

  it("rejects chain breaks: wrong root, gaps, substitution, truncation", () => {
    const entry = receipt.chain[0];
    const cases = [
      // Chain does not start at the pre-submit tail hash.
      { ...receipt, prevHash: sha256Digest("elsewhere"),
        chain: [{ ...entry, prevHash: sha256Digest("elsewhere") }] },
      // Offset gap before the receipt event.
      { ...receipt, startOffset: entry.startOffset + 1,
        chain: [{ ...entry, startOffset: entry.startOffset + 1 }] },
      // Sequence gap.
      { ...receipt, sequence: entry.sequence + 1,
        chain: [{ ...entry, sequence: entry.sequence + 1 }] },
      // No chain at all: offset alone proves nothing.
      { ...receipt, chain: [] },
      { ...receipt, chain: undefined },
      // Chain ends at a different event than the receipt claims.
      { ...receipt, chain: [{ ...entry, eventId: "event-other" }] },
      { ...receipt, chain: [{ ...entry, eventHash: sha256Digest("forged") }] },
    ];
    for (const broken of cases) {
      assert.equal(
        verifyReceipt({ ...base, receipt: broken }).code,
        Code.RECEIPT_MISMATCH,
      );
    }
  });

  it("accepts intervening events when the chain stays contiguous", () => {
    const midHash = sha256Digest("intervening-event");
    const mid = {
      eventId: "event-system-1",
      sequence: before.sequence + 1,
      startOffset: before.offset,
      endOffset: before.offset + 4,
      prevHash: before.tailHash,
      eventHash: midHash,
      eventComplete: true,
    };
    const last = {
      eventId: receipt.eventId,
      sequence: before.sequence + 2,
      startOffset: mid.endOffset,
      endOffset: mid.endOffset + 10,
      prevHash: midHash,
      eventHash: receipt.eventHash,
      eventComplete: true,
    };
    const chained = {
      ...receipt,
      sequence: last.sequence,
      startOffset: last.startOffset,
      offset: last.endOffset,
      prevHash: midHash,
      chain: [mid, last],
    };
    assert.deepEqual(verifyReceipt({ ...base, receipt: chained }), { ok: true });
    // Dropping the intervening event breaks the chain root.
    assert.equal(
      verifyReceipt({ ...base, receipt: { ...chained, chain: [last] } }).code,
      Code.RECEIPT_MISMATCH,
    );
    // Repeating an event id is substitution, not a chain.
    assert.equal(
      verifyReceipt({
        ...base,
        receipt: { ...chained, chain: [mid, { ...last, eventId: mid.eventId }],
          eventId: mid.eventId },
      }).code,
      Code.RECEIPT_MISMATCH,
    );
  });
});

describe("evidence", () => {
  it("binds identity and event fields and leaks no local path", () => {
    const evidence = buildEvidence({ registration, delivery, receipt, observedAt: 123 });
    assert.equal(evidence.evidenceId, "ev-1");
    assert.equal(evidence.commandId, "cmd-1");
    assert.equal(evidence.correlationId, "corr-1");
    assert.equal(evidence.rolloutId, "rollout-thread-1");
    assert.equal(evidence.eventId, "event-cmd-1");
    assert.equal(evidence.eventHash, receipt.eventHash);
    assert.equal(evidence.eventComplete, true);
    assert.equal(JSON.stringify(evidence).includes(registration.homeRealPath), false);
    assert.equal(Object.hasOwn(evidence, "homeRealPath"), false);
  });

  it("returns existing evidence on identical retry, conflicts on rebinding", () => {
    const evidence = buildEvidence({ registration, delivery, receipt, observedAt: 1 });
    const retry = buildEvidence({ registration, delivery, receipt, observedAt: 2 });
    assert.equal(reconcileEvidence(evidence, retry).action, "return_existing");
    assert.equal(reconcileEvidence(evidence, retry).evidence.observedAt, 1);
    for (const rebound of [
      { ...retry, threadId: "thread-other" },
      { ...retry, correlationId: "corr-other" },
      { ...retry, eventHash: sha256Digest("forged") },
    ]) {
      assert.equal(reconcileEvidence(evidence, rebound).action, "conflict");
    }
    assert.equal(reconcileEvidence(null, evidence).action, "record");
  });
});

describe("outcome mapping for the sidecar", () => {
  it("maps every outcome and rejects unknown ones", () => {
    assert.equal(mapOutcome(Outcome.READY).attemptBurned, false);
    assert.equal(mapOutcome(Outcome.WAITING).kansoState, "deferred");
    assert.equal(mapOutcome(Outcome.SUBMITTED).kansoState, "submitted");
    assert.equal(mapOutcome(Outcome.SUBMITTED).retryable, false);
    assert.equal(mapOutcome(Outcome.IN_DOUBT).retryable, false);
    assert.equal(mapOutcome(Outcome.DELIVERED).attemptBurned, true);
    assert.throws(() => mapOutcome("steered"), /unknown wrapper outcome/);
  });

  it("keeps delivered separate from completed", () => {
    assert.deepEqual(classifyCompletion({ delivered: true, completion: "failed" }), {
      kansoState: "delivered",
      disposition: "completion_failed",
    });
    assert.equal(
      classifyCompletion({ delivered: true, completion: "approval_pending" }).disposition,
      "approval_pending",
    );
    assert.equal(classifyCompletion({ delivered: false }).kansoState, "in_doubt");
  });
});
