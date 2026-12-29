// Fault matrix F-03 (late receipt after fencing/revoke), F-04
// (total journal loss) and F-05 (invalidation during await) at L3.
// Server CAS/guard assertions remain L4 (PostgreSQL); here the fake
// proves local ordering, zero-send and hold behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SeamError } from "../../src/codex-b/contract.mjs";
import {
  IDS, Journal, T0, classifyRecovery, deferred, setupRehearsal, until,
} from "./harness.mjs";
import {
  evidenceIdFor, wrapperDeliveryFor, wrapperRegistrationFor,
} from "./adapters.mjs";
import { LOCAL_CONFIG, PAYLOAD } from "./harness.mjs";

test("F-03 late receipt after revoke appends to original attempt only", async (t) => {
  const ctx = setupRehearsal(t, {
    seam: { sendError: new SeamError("submit_ambiguous") },
  });
  assert.deepEqual(await ctx.run(), { status: "in_doubt" });
  // Registration revoked + route fenced after the ambiguous submit:
  // live permission is denied, historical grant still reconciles.
  ctx.s1.setPermission({ allowed: false, denialCode: "registration_revoked" });
  const recheck = await ctx.s1.recheckInjectPermission({
    binding: {}, admissionId: "adm-1", journalAnchor: {},
  });
  assert.equal(recheck.allowed, false);
  assert.equal(recheck.denialCode, "registration_revoked");

  const observed = await ctx.route.observeReceipt(ctx.binding);
  assert.equal(observed.outcome, "delivered");
  const settled = await ctx.sidecar.reconcileInDoubt(IDS.commandId, {
    kind: "exact_receipt",
    evidenceId: observed.evidence.evidenceId,
    receiptRef: observed.receipt.eventId,
  });
  assert.deepEqual(settled, { status: "settled", disposition: "delivered" });
  assert.equal(ctx.sendCount(), 1);
  // Evidence carries the ORIGINAL binding generations/epoch.
  const [record] = [...ctx.s1.evidenceById.values()];
  assert.equal(record.evidence.kind, "accepted_to_session");
  assert.equal(record.evidence.sessionGeneration, 7);
  assert.equal(record.evidence.routeEpoch, 2);
  assert.equal(record.evidence.evidenceId, evidenceIdFor(IDS.commandId));

  // Conflicting late evidence for the same evidenceId never
  // overwrites the canonical fact; it holds as a conflict.
  const verdict = await ctx.s1.confirm({
    binding: {
      commandId: IDS.commandId,
      registrationId: IDS.registrationId,
      sessionGeneration: 7,
      routeEpoch: 2,
      accountHomeIdentity: "acct-home-a",
      payloadDigest: ctx.binding.payloadDigest,
    },
    admissionId: "adm-1",
    disposition: "failed_before_effect",
    outcome: "refused_before_accept",
    evidenceId: evidenceIdFor(IDS.commandId),
    receiptRef: null,
    reasonCode: "duplicate_command_guard",
    journalAnchor: {},
  });
  assert.equal(verdict, "unknown");
  assert.equal(ctx.s1.conflicts.length, 1);
  assert.equal(record.evidence.kind, "accepted_to_session");
  assert.equal(ctx.sendCount(), 1);
});

test("F-03 receipt bound to another thread is in_doubt, not proof", async (t) => {
  const ctx = setupRehearsal(t, {
    seam: { sendError: new SeamError("submit_ambiguous") },
  });
  assert.deepEqual(await ctx.run(), { status: "in_doubt" });
  const registration = wrapperRegistrationFor({
    registration: ctx.registration,
    poolLease: ctx.pool.lease,
    localConfig: LOCAL_CONFIG,
  });
  const wrongThread = { ...registration, threadId: "thread-other" };
  const observed = await ctx.wrapper.observe({
    registration: wrongThread,
    delivery: wrapperDeliveryFor(ctx.binding, PAYLOAD),
    beforeRollout: ctx.route.lastBeforeRollout,
  });
  assert.equal(observed.outcome, "in_doubt");
  // Journal untouched: unverified proof is never reconciled.
  assert.equal(ctx.transitions().at(-1), "in_doubt");
  assert.equal(ctx.s1.canonicalCalls.length, 0);
  assert.equal(ctx.ackSpy.count, 0);
});

test("F-04 total journal loss fails closed, counters stay at zero", async (t) => {
  const variants = [
    ["journal dir deleted, anchor remains", (ctx) => {
      fs.rmSync(ctx.journalDir, { recursive: true, force: true });
    }, "journal_missing"],
    ["anchor deleted, journal remains", (ctx) => {
      fs.rmSync(ctx.anchorPath, { force: true });
    }, "journal_continuity_anchor_missing"],
    ["both deleted, normal open", (ctx) => {
      fs.rmSync(ctx.journalDir, { recursive: true, force: true });
      fs.rmSync(ctx.anchorPath, { force: true });
    }, "journal_missing"],
  ];
  for (const [label, destroy, code] of variants) {
    const ctx = setupRehearsal(t, {
      seam: { sendError: new SeamError("submit_ambiguous") },
    });
    assert.deepEqual(await ctx.run(), { status: "in_doubt" }, label);
    const before = {
      send: ctx.sendCount(),
      admission: ctx.s1.admissionRequests.length,
      canonical: ctx.s1.canonicalCalls.length,
      ack: ctx.ackSpy.count,
      grants: ctx.s1.grantCount,
    };
    const lostJournalId = ctx.journal.journalId;
    ctx.journal.close();
    destroy(ctx);
    assert.throws(
      () => Journal.open(ctx.journalOptions),
      (error) => error.code === code,
      label,
    );
    if (label.startsWith("both deleted")) {
      // A brand-new pair may be provisioned by an operator, but it is
      // a NEW journal identity, never a recovery of the lost one.
      const fresh = Journal.open({
        ...ctx.journalOptions, provisionNewJournal: true,
      });
      assert.notEqual(fresh.journalId, lostJournalId, label);
      fresh.close();
    } else {
      // Provisioning over the remains is refused: no fresh journal
      // is minted to walk around the loss.
      assert.throws(
        () => Journal.open({
          ...ctx.journalOptions, provisionNewJournal: true,
        }),
        (error) => typeof error.code === "string",
        label,
      );
    }
    assert.equal(ctx.sendCount(), before.send, label);
    assert.equal(ctx.s1.admissionRequests.length, before.admission, label);
    assert.equal(ctx.s1.canonicalCalls.length, before.canonical, label);
    assert.equal(ctx.ackSpy.count, before.ack, label);
    assert.equal(ctx.s1.grantCount, before.grants, label);
  }
  // not_started needs registered continuity AND authoritative
  // outstanding=none AND no granted admission; S1 has neither
  // endpoint yet, so every reachable combination holds (F-04 gap).
  const table = [
    [{ serverAdmission: "none", continuity: "registered", authoritativeOutstanding: "none" }, "not_started"],
    [{ serverAdmission: "granted", continuity: "registered", authoritativeOutstanding: "none" }, "hold_unknown"],
    [{ serverAdmission: "none", continuity: "unknown", authoritativeOutstanding: "none" }, "hold_unknown"],
    [{ serverAdmission: "none", continuity: "registered", authoritativeOutstanding: "unknown" }, "hold_unknown"],
    [{ serverAdmission: "unknown", tornTailAfter: false }, "hold_unknown"],
  ];
  for (const [context, expected] of table) {
    assert.equal(
      classifyRecovery(null, { tornTailAfter: false, ...context }), expected);
  }
});

// Shared F-05 expectation: zero send, abort journaled, canonical
// hold because aborted_before_effect has no S1 evidence kind yet.
async function assertAbortedHold(ctx, reasonCode) {
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.ackSpy.count, 0);
  assert.deepEqual(ctx.transitions(), [
    "journal_initialized", "intent_prepared", "admission_granted",
    "aborted_before_effect",
  ]);
  const abort = ctx.journal.allRecords.at(-1);
  assert.equal(abort.detail.reasonCode, reasonCode);
  assert.equal(ctx.s1.holds.length, 1);
  assert.equal(
    ctx.s1.holds[0].reasonCode,
    "canonical_disposition_unmappable:aborted_before_effect",
  );
  // Resume cannot fabricate a mapping either; the hold persists.
  assert.deepEqual(await ctx.sidecar.resumeCanonical(IDS.commandId), {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.ackSpy.count, 0);
}

test("F-05a permission revoked during Pool recheck: zero send", async (t) => {
  const ctx = setupRehearsal(t);
  const gate = deferred();
  ctx.pool.script.recheck = async (req, pool) => {
    await gate.promise;
    return pool.ok(req);
  };
  const running = ctx.run();
  await until(
    () => ctx.pool.calls.some((call) => call.purpose === "recheck"),
    "pool recheck in flight",
  );
  ctx.s1.setPermission({ allowed: false, denialCode: "registration_revoked" });
  gate.resolve();
  assert.deepEqual(await running, {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(ctx, "inject_permission_denied:registration_revoked");
});

test("F-05b permission expiry during preflight await: zero send", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.s1.setPermission({ allowed: true, validUntilMs: T0 + 60_000 });
  const gate = deferred();
  ctx.preflight.script = async (req) => {
    await gate.promise;
    return {
      registrationId: req.binding.registrationId,
      registrationGeneration: req.binding.registrationGeneration,
      sessionGeneration: req.binding.sessionGeneration,
      providerThreadRef: req.binding.providerThreadRef,
      homeIdentityLocal: req.binding.homeIdentityLocal,
      modelOk: true, policyOk: true, processOk: true, threadOk: true,
      idle: true, integrityOk: true, observedAtMs: ctx.clock.now(),
    };
  };
  const running = ctx.run();
  await until(() => ctx.preflight.calls.length === 1, "preflight in flight");
  ctx.clock.advance(56_000);
  gate.resolve();
  assert.deepEqual(await running, {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(ctx, "inject_permission_expired");
});

test("F-05c Pool lease expiry during recheck await: zero send", async (t) => {
  const ctx = setupRehearsal(t);
  const gate = deferred();
  ctx.pool.script.recheck = async (req, pool) => {
    await gate.promise;
    return pool.ok(req);
  };
  const running = ctx.run();
  await until(
    () => ctx.pool.calls.some((call) => call.purpose === "recheck"),
    "pool recheck in flight",
  );
  ctx.clock.advance(61_000);
  gate.resolve();
  assert.deepEqual(await running, {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(ctx, "pool_lease_stale");
});

test("F-05d short-lived or malformed recheck permission: zero send", async (t) => {
  const shortCtx = setupRehearsal(t);
  shortCtx.s1.recheckScript = async () => ({
    allowed: true,
    checkedAtMs: shortCtx.clock.now(),
    validUntilMs: shortCtx.clock.now() + 1_000,
    denialCode: null,
  });
  assert.deepEqual(await shortCtx.run(), {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(shortCtx, "inject_permission_expired");

  const malformedCtx = setupRehearsal(t);
  malformedCtx.s1.recheckScript = async () => ({
    allowed: "yes", checkedAtMs: NaN, validUntilMs: null, denialCode: null,
  });
  assert.deepEqual(await malformedCtx.run(), {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(malformedCtx, "inject_permission_unknown");
});

test("F-05e Pool recheck returns a different lease: zero send", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.pool.script.recheck = async (req, pool) =>
    pool.ok(req, { poolLeaseRef: "pool-lease-2", fencingEpoch: 12 });
  assert.deepEqual(await ctx.run(), {
    status: "canonical_pending", disposition: "aborted_before_effect",
  });
  await assertAbortedHold(ctx, "pool_lease_stale");
});

test("F-05f revoke after inject_started cannot recall the send", async (t) => {
  const gate = deferred();
  const ctx = setupRehearsal(t, { seam: { sendGate: gate.promise } });
  const running = ctx.run();
  await until(() => ctx.sendCount() === 1, "send in flight");
  ctx.s1.setPermission({ allowed: false, denialCode: "registration_revoked" });
  gate.resolve();
  assert.deepEqual(await running, {
    status: "settled", disposition: "delivered",
  });
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.ackSpy.count, 1);
});
