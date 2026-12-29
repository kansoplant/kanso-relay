// Fault matrix F-06 (concurrent same command), F-07 (lease expiry
// at consume) and F-08 (grant missing field) at L3, plus the expiry
// boundary table the two permit systems disagree on.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { CodexBWrapper } from "../../src/codex-b/wrapper.mjs";
import {
  MockCodexSeam, makeDelivery, makeRegistration,
} from "../../src/codex-b/mock-seam.mjs";
import { validateRegistration } from "../../src/codex-b/binding.mjs";
import { permitBinding } from "../../src/codex-b/permit-authority.mjs";
import {
  IDS, LOCAL_CONFIG, PAYLOAD, Sidecar, T0, deferred,
  rehearsalBinding, setupRehearsal, until,
} from "./harness.mjs";
import {
  JournalPermitAuthority, wrapperDeliveryFor, wrapperRegistrationFor,
} from "./adapters.mjs";

const require = createRequire(import.meta.url);
const dist = (name) =>
  require(`../../../../packages/local-daemon/dist/${name}.js`);
const { mintSubmitPermit } = dist("submit-permit");
const { decidePoolLeaseLifecycle } = dist("pool-lease");

test("F-06a concurrent same command coalesces to exactly one send", async (t) => {
  const gate = deferred();
  const ctx = setupRehearsal(t, { seam: { sendGate: gate.promise } });
  const first = ctx.sidecar.runAttempt(ctx.binding);
  const second = ctx.sidecar.runAttempt({ ...ctx.binding });
  await until(() => ctx.sendCount() === 1, "send in flight");
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { status: "settled", disposition: "delivered" });
  assert.deepEqual(b, a);
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.s1.grantCount, 1);
  assert.equal(ctx.s1.canonicalCalls.length, 1);
  assert.equal(
    ctx.transitions().filter((name) => name === "intent_prepared").length, 1);
});

test("F-06b same command, different binding: conflict, one send", async (t) => {
  const gate = deferred();
  const ctx = setupRehearsal(t, { seam: { sendGate: gate.promise } });
  const first = ctx.sidecar.runAttempt(ctx.binding);
  const second = ctx.sidecar.runAttempt(
    rehearsalBinding({ attemptId: "att-2" }));
  const settled = Promise.allSettled([first, second]);
  await until(() => ctx.sendCount() === 1, "send in flight");
  gate.resolve();
  const [a, b] = await settled;
  assert.equal(a.status, "fulfilled");
  assert.equal(b.status, "rejected");
  assert.equal(b.reason.code, "command_id_conflict");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(
    ctx.transitions().filter((name) => name === "intent_prepared").length, 1);
});

test("F-06c two Sidecars, one journal: no race; lane serializes", async (t) => {
  const gate = deferred();
  const ctx = setupRehearsal(t, { seam: { sendGate: gate.promise } });
  const twin = new Sidecar({
    registration: ctx.registration,
    journal: ctx.journal,
    pool: ctx.pool,
    admission: ctx.s1,
    preflight: ctx.preflight,
    route: ctx.route,
    canonical: ctx.s1,
    nowMs: ctx.clock.now,
  });
  const first = ctx.sidecar.runAttempt(ctx.binding);
  const second = twin.runAttempt({ ...ctx.binding });
  await until(() => ctx.sendCount() === 1, "send in flight");
  gate.resolve();
  assert.deepEqual(await first, await second);
  assert.equal(ctx.sendCount(), 1);

  // Different commands on one lane serialize: the second intent is
  // journaled only after the first attempt settled.
  const laneCtx = setupRehearsal(t);
  const binding2 = rehearsalBinding({
    commandId: IDS.commandId2, attemptId: "att-2", messageId: "msg-2",
  });
  const [r1, r2] = await Promise.all([
    laneCtx.sidecar.runAttempt(laneCtx.binding),
    laneCtx.sidecar.runAttempt(binding2),
  ]);
  assert.equal(r1.status, "settled");
  assert.equal(r2.status, "settled");
  assert.equal(laneCtx.sendCount(), 2);
  assert.equal(laneCtx.seam.maxActiveSends, 1);
  const records = laneCtx.journal.allRecords;
  const settledFirst = records.findIndex(
    (r) => r.transition === "settled" && r.commandId === IDS.commandId);
  const intentSecond = records.findIndex(
    (r) => r.transition === "intent_prepared" &&
      r.commandId === IDS.commandId2);
  assert.ok(settledFirst < intentSecond);
});

test("F-06d second wrapper, same authority: guard joins, no resend", async (t) => {
  const ctx = setupRehearsal(t);
  assert.deepEqual(await ctx.run(), {
    status: "settled", disposition: "delivered",
  });
  const injectStarted = ctx.journal.allRecords.find(
    (r) => r.transition === "inject_started");
  const permitId = `journal-permit:${IDS.commandId}:${injectStarted.seq}`;
  const registration = wrapperRegistrationFor({
    registration: ctx.registration,
    poolLease: ctx.pool.lease,
    localConfig: LOCAL_CONFIG,
  });
  const delivery = wrapperDeliveryFor(ctx.binding, PAYLOAD);
  const secondWrapper = new CodexBWrapper({
    seam: ctx.seam, authority: ctx.authority, now: ctx.clock.now,
  });
  const joined = await secondWrapper.submit({
    registration, delivery, permitId,
  });
  assert.equal(joined.outcome, "submitted");
  assert.equal(ctx.sendCount(), 1);
  // Same command under a different binding is refused by the guard
  // without consuming anything.
  const refused = await secondWrapper.submit({
    registration,
    delivery: { ...delivery, correlationId: "corr:other" },
    permitId,
  });
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.code, "duplicate_command_guard");
  assert.equal(refused.provenNotSubmitted, true);
  assert.equal(ctx.sendCount(), 1);
});

test("F-06e negative control: two authorities bypass the guard", async () => {
  // Proves the wiring requirement, not a pass: composition MUST use
  // one JournalPermitAuthority (and one journal) per lane. Two
  // authorities with two permits send twice for one command.
  const seam = new MockCodexSeam();
  const registration = makeRegistration();
  const delivery = makeDelivery();
  const fakePermit = (seq) => ({
    facts: {
      commandId: delivery.commandId, injectStartedSeq: seq,
      validUntilMs: Date.now() + 60_000,
    },
    isConsumed: false,
    consume() { this.isConsumed = true; },
  });
  for (const seq of [4, 5]) {
    const authority = new JournalPermitAuthority({});
    const permitId = authority.bindJournalPermit({
      permit: fakePermit(seq),
      attemptBinding: {},
      wrapperBinding: permitBinding(registration, delivery),
      finalGate: async () => ({ ok: true, validUntilMs: Date.now() + 60_000 }),
    });
    const wrapper = new CodexBWrapper({ seam, authority });
    const observation = await wrapper.submit({
      registration, delivery, permitId,
    });
    assert.equal(observation.outcome, "submitted");
  }
  assert.equal(
    seam.calls.filter((call) => call.name === "sendIfLoaded").length, 2);
});

test("F-06f concurrent resumeCanonical settles exactly once", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.s1.confirmScript = ["unknown"];
  assert.deepEqual(await ctx.run(), {
    status: "canonical_pending", disposition: "delivered",
  });
  const [a, b] = await Promise.all([
    ctx.sidecar.resumeCanonical(IDS.commandId),
    ctx.sidecar.resumeCanonical(IDS.commandId),
  ]);
  assert.deepEqual(a, { status: "settled", disposition: "delivered" });
  assert.deepEqual(b, a);
  assert.equal(
    ctx.transitions().filter((n) => n === "canonical_confirmed").length, 1);
  assert.equal(ctx.transitions().filter((n) => n === "settled").length, 1);
  assert.equal(ctx.sendCount(), 1);
});

test("F-07a/b expiry boundaries differ and are pinned", () => {
  // Journal permit: expired when now >= validUntilMs, where
  // validUntilMs = min(permission, Pool lease expiry).
  const binding = rehearsalBinding();
  const mint = (permissionValidUntilMs, leaseExpiresAtMs) =>
    mintSubmitPermit({
      binding,
      admissionId: "adm-1",
      injectStarted: {
        transition: "inject_started",
        commandId: binding.commandId,
        registrationId: binding.registrationId,
        seq: 4,
        hash: "hash-4",
      },
      expectedLease: {
        poolLeaseRef: "pool-lease-1", fencingEpoch: 11,
        ownership: "external_owned", leaseScope: "inject_only",
        expiresAtMs: leaseExpiresAtMs,
      },
      permissionValidUntilMs,
    });
  for (const [permission, lease] of [[T0 + 10_000, T0 + 60_000],
    [T0 + 60_000, T0 + 10_000]]) {
    const atBoundary = mint(permission, lease);
    assert.equal(atBoundary.facts.validUntilMs, T0 + 10_000);
    atBoundary.consume(binding, T0 + 9_999);
    assert.equal(atBoundary.isConsumed, true);
    const pastBoundary = mint(permission, lease);
    assert.throws(
      () => pastBoundary.consume(binding, T0 + 10_000),
      (error) => error.code === "submit_permit_expired",
    );
    assert.equal(pastBoundary.isConsumed, false);
  }
  // Wrapper registration: expiresAt <= now is already expired.
  const registration = makeRegistration({
    poolLease: { leaseId: "lease-1", epoch: 1, expiresAt: T0 },
  });
  assert.deepEqual(validateRegistration(registration, T0), {
    ok: false, code: "pool_lease_expired",
  });
  registration.poolLease.expiresAt = T0 + 1;
  assert.deepEqual(validateRegistration(registration, T0), { ok: true });
});

test("F-07c permission expiry at consume: refused, settled, zero send", async (t) => {
  // Variant 1: clock jumps between gate exit and wrapper submit;
  // inspectPermit refuses with the journal code.
  const ctx = setupRehearsal(t);
  ctx.s1.setPermission({ allowed: true, validUntilMs: T0 + 10_000 });
  const original = ctx.route.submit.bind(ctx.route);
  ctx.route.submit = async (permit, binding) => {
    ctx.clock.advance(10_001);
    return original(permit, binding);
  };
  assert.deepEqual(await ctx.run(), {
    status: "settled", disposition: "failed_before_effect",
  });
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.route.observations[0].outcome, "refused");
  assert.equal(ctx.route.observations[0].code, "submit_permit_expired");
  assert.equal(ctx.route.observations[0].provenNotSubmitted, true);
  const outcome = ctx.journal.allRecords.find(
    (r) => r.transition === "outcome_recorded");
  assert.equal(outcome.detail.outcome, "refused_before_accept");
  assert.equal(outcome.detail.reasonCode, "submit_permit_expired");
  assert.ok(!ctx.transitions().includes("in_doubt"));
  const [record] = [...ctx.s1.evidenceById.values()];
  assert.equal(record.evidence.kind, "refused_before_inject");
  assert.equal(record.evidence.sideEffect, "none");

  // Variant 2: expiry during wrapper preflight awaits; the journal
  // permit consume itself throws and is mapped, not leaked as
  // submit_exception -> in_doubt.
  const ctx2 = setupRehearsal(t);
  ctx2.s1.setPermission({ allowed: true, validUntilMs: T0 + 10_000 });
  const loaded = ctx2.seam.loadedThreads.bind(ctx2.seam);
  ctx2.seam.loadedThreads = async (args) => {
    ctx2.clock.advance(10_001);
    return loaded(args);
  };
  assert.deepEqual(await ctx2.run(), {
    status: "settled", disposition: "failed_before_effect",
  });
  assert.equal(ctx2.sendCount(), 0);
  assert.equal(ctx2.route.observations[0].code, "inject_permission_expired");
  assert.ok(!ctx2.transitions().includes("in_doubt"));
});

test("F-07d lease expiry after submit: evidence path, lifecycle rules", async (t) => {
  // Claim-lease/permission expiry after submit does not recall the
  // side effect: receipt evidence still settles the attempt.
  const gate = deferred();
  const ctx = setupRehearsal(t, { seam: { sendGate: gate.promise } });
  ctx.pool.lease.expiresAtMs = T0 + 300_000;
  ctx.s1.setPermission({ allowed: true, validUntilMs: T0 + 60_000 });
  const running = ctx.run();
  await until(() => ctx.sendCount() === 1, "send in flight");
  ctx.clock.advance(120_000);
  gate.resolve();
  assert.deepEqual(await running, {
    status: "settled", disposition: "delivered",
  });
  assert.equal(ctx.sendCount(), 1);

  // Pool-lease expiry after submit blocks receipt observation in the
  // wrapper (validateRegistration checks lease expiry), so the
  // attempt lands in_doubt and reconciles only after lease renewal.
  // Flagged in ADR-0039: observation arguably should not need a live
  // inject lease.
  const gate2 = deferred();
  const ctx2 = setupRehearsal(t, { seam: { sendGate: gate2.promise } });
  const running2 = ctx2.run();
  await until(() => ctx2.sendCount() === 1, "send in flight");
  ctx2.clock.advance(120_000);
  gate2.resolve();
  assert.deepEqual(await running2, { status: "in_doubt" });
  assert.equal(ctx2.route.observations.at(-1).code, "pool_lease_expired");
  ctx2.pool.lease.expiresAtMs = ctx2.clock.now() + 60_000;
  const observed = await ctx2.route.observeReceipt(ctx2.binding);
  assert.equal(observed.outcome, "delivered");
  assert.deepEqual(
    await ctx2.sidecar.reconcileInDoubt(IDS.commandId, {
      kind: "exact_receipt",
      evidenceId: observed.evidence.evidenceId,
      receiptRef: observed.receipt.eventId,
    }),
    { status: "settled", disposition: "delivered" },
  );
  assert.equal(ctx2.sendCount(), 1);
  // R6 lifecycle: inject_only releases after settled (external owner
  // acts); session_processing keeps renewing while session is active
  // even after settled+ACK.
  const base = {
    ownership: "external_owned",
    poolLeaseRef: "pool-lease-1",
    fencingEpoch: 11,
    sessionActive: true,
    attemptSettled: true,
    attemptAcked: true,
  };
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, leaseScope: "inject_only" }),
    {
      action: "observe_only", actor: "sidecar",
      responsibleActor: "external_owner",
      reasonCode: "attempt_settled_inject_only",
    },
  );
  assert.deepEqual(
    decidePoolLeaseLifecycle({
      ...base, ownership: "sidecar_owned", leaseScope: "inject_only",
    }),
    {
      action: "release", actor: "sidecar",
      reasonCode: "attempt_settled_inject_only",
    },
  );
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, leaseScope: "session_processing" }),
    {
      action: "observe_only", actor: "sidecar",
      responsibleActor: "external_owner",
      reasonCode: "session_active_renew_duty",
    },
  );
});

test("F-08 grant missing field holds at adapter and at sidecar intake", async (t) => {
  const variants = [
    ["S1 binding leaseId deleted", (grant) => {
      delete grant.binding.leaseId;
    }, "admission_grant_binding_mismatch:claimLeaseId"],
    ["S1 injectPermission deleted", (grant) => {
      delete grant.injectPermission;
    }, "admission_grant_malformed"],
    ["S1 admittedAt garbage", (grant) => {
      grant.admittedAt = "not-a-date";
    }, "admission_grant_malformed"],
    ["S1 binding unknown local field", (grant) => {
      grant.binding.homeRef = "codex-home-a";
    }, "admission_grant_binding_mismatch:homeRef"],
  ];
  for (const [label, mutate, reasonCode] of variants) {
    const ctx = setupRehearsal(t);
    ctx.s1.grantMutator = mutate;
    assert.deepEqual(await ctx.run(), { status: "hold_unknown" }, label);
    assert.equal(ctx.sendCount(), 0, label);
    assert.equal(ctx.ackSpy.count, 0, label);
    assert.deepEqual(ctx.transitions(), [
      "journal_initialized", "intent_prepared", "admission_unknown",
    ], label);
    assert.equal(
      ctx.journal.allRecords.at(-1).detail.reasonCode, reasonCode, label);
  }
  // Journal-shape malformed grant bypassing the adapter (the
  // PREDICTED FAIL): sidecar intake holds, never throws or injects.
  const ctx = setupRehearsal(t, {
    admission: {
      requestAdmission: async (req) => ({
        kind: "granted",
        grant: {
          admissionId: "adm-1",
          admittedAtMs: T0,
          idempotentReplay: false,
          binding: { ...req.binding },
          // injectPermission missing entirely
        },
      }),
      recheckInjectPermission: async () => ({
        allowed: true, checkedAtMs: T0,
        validUntilMs: T0 + 60_000, denialCode: null,
      }),
    },
  });
  assert.deepEqual(await ctx.run(), { status: "hold_unknown" });
  assert.equal(ctx.sendCount(), 0);
  assert.equal(
    ctx.journal.allRecords.at(-1).detail.reasonCode,
    "admission_grant_malformed",
  );
});
