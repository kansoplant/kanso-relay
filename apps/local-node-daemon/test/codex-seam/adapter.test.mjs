// Production adapter tests (packet §4C, R1/R3). The transport
// here is a clearly-named simulated seam (MockCodexSeam) standing
// in for the not-yet-linked native artifact; send counts prove
// every refused/deferred case submits zero times.
import assert from "node:assert/strict";
import test from "node:test";

import {
  MockCodexSeam, SidecarPermitAuthority, UPSTREAM_PIN,
  makeDelivery, makeReceipt, makeRegistration, permitBinding,
} from "../../src/codex-b/index.mjs";
import { CodexProductionAdapter } from "../../src/codex-seam/index.mjs";
import { Pool } from "../../src/pool/index.mjs";

const REGISTRATION_ID = "reg-1";

function simulatedTransport(options = {}) {
  const seam = new MockCodexSeam(options);
  seam.available = true;
  seam.describe = () => ({
    repository: UPSTREAM_PIN.repository,
    revision: UPSTREAM_PIN.revision,
    features: UPSTREAM_PIN.features,
    nativeLinked: false, // simulated: proves logic, not native
  });
  return seam;
}

const sends = (seam) =>
  seam.calls.filter((c) => c.name === "sendIfLoaded").length;

function setup({ transport, pool = null, now, registrationOverride = {} } = {}) {
  const registration = {
    ...makeRegistration(), registrationId: REGISTRATION_ID,
    ...registrationOverride,
  };
  const delivery = makeDelivery();
  const authority = new SidecarPermitAuthority();
  const adapter = new CodexProductionAdapter({
    authority,
    transport,
    pool,
    now,
    expectedBinding: {
      registrationId: REGISTRATION_ID,
      recipientId: registration.recipientId,
      generation: registration.generation,
      homeIdentity: registration.homeIdentity,
      homeBareName: registration.homeBareName,
      threadId: registration.threadId,
      workspaceCwd: registration.workspaceCwd,
      model: registration.model,
      policy: registration.policy,
    },
  });
  const permit = authority.issuePermit(
    permitBinding(registration, delivery)).permit;
  return { adapter, authority, registration, delivery, permit };
}

function pooledSetup({ quotaPercent = 90, transportOptions = {} } = {}) {
  let now = Date.now();
  const pool = new Pool({ now: () => now, minQuotaPercent: 10 });
  const base = makeRegistration();
  pool.registerHome({
    homeIdentity: base.homeIdentity,
    homeBareName: base.homeBareName,
    registrationId: REGISTRATION_ID,
    recipientId: base.recipientId,
    generation: base.generation,
    threadId: base.threadId,
    quota: { remainingPercent: quotaPercent, observedAt: now },
  });
  const lease = pool.acquire({
    attemptId: "attempt-1", registrationId: REGISTRATION_ID,
    recipientId: base.recipientId, generation: base.generation,
  }).lease;
  const seam = simulatedTransport(transportOptions);
  const ctx = setup({
    transport: seam, pool, now: () => now,
    registrationOverride: {
      poolLease: {
        leaseId: lease.leaseId, epoch: lease.epoch,
        expiresAt: lease.expiresAt,
      },
    },
  });
  return { ...ctx, pool, lease, seam, advance: (ms) => { now += ms; } };
}

test("happy path: verify ready, submit once Hide::Never, observe delivered", async () => {
  const seam = simulatedTransport();
  const { adapter, registration, delivery, permit } = setup({ transport: seam });
  assert.equal((await adapter.verify({ registration, delivery })).outcome, "ready");
  const submitted = await adapter.submit({ registration, delivery, permit });
  assert.equal(submitted.outcome, "submitted");
  assert.equal(sends(seam), 1);
  assert.equal(
    seam.calls.find((c) => c.name === "sendIfLoaded").args.hide, "Never");
  const observed = await adapter.observe({
    registration, delivery, beforeRollout: submitted.beforeRollout,
  });
  assert.equal(observed.outcome, "delivered");
  assert.equal(observed.evidence.commandId, delivery.commandId);
  assert.equal(observed.evidence.correlationId, delivery.correlationId);
  assert.equal(observed.evidence.payloadDigest, delivery.payloadDigest);
  assert.equal(observed.evidence.homeIdentity, registration.homeIdentity);
});

test("every binding field mismatch refuses with send count 0", async () => {
  const cases = [
    [{ registrationId: "reg-2" }, {}, "registration_mismatch"],
    [{ recipientId: "agent-other" }, {}, "recipient_mismatch"],
    [{ generation: 2 }, {}, "generation_mismatch"],
    [{ homeIdentity: "home-other" }, {}, "home_mismatch"],
    [{ homeBareName: ".codex-9" }, {}, "home_mismatch"],
    [{ threadId: "thread-9" }, {}, "thread_mismatch"],
    [{ workspaceCwd: "/local/other" }, {}, "workspace_mismatch"],
    [{ model: "model-b", allowedModels: ["model-b"] }, {}, "model_not_allowed"],
    [{ policy: { ...makeRegistration().policy, sandbox: "danger-full-access" } },
      {}, "policy_mismatch"],
    [{}, { recipientId: "agent-other" }, "recipient_mismatch"],
    [{}, { generation: 2 }, "generation_mismatch"],
  ];
  for (const [regOverride, delOverride, code] of cases) {
    const seam = simulatedTransport();
    const { adapter, registration, delivery, permit } =
      setup({ transport: seam });
    const result = await adapter.submit({
      registration: { ...registration, ...regOverride },
      delivery: { ...delivery, ...delOverride },
      permit,
    });
    assert.equal(result.outcome, "refused", code);
    assert.equal(result.code, code);
    assert.equal(result.provenNotSubmitted, true);
    assert.equal(sends(seam), 0, code);
  }
});

test("live thread drift (workspace/model/policy/home) refuses, 0 sends", async () => {
  const base = makeRegistration();
  const drifts = [
    { thread: { threadId: "thread-1", homeIdentity: "home-hash-2",
        workspaceCwd: "/elsewhere", model: base.model, policy: base.policy } },
    { thread: { threadId: "thread-1", homeIdentity: "home-hash-2",
        workspaceCwd: base.workspaceCwd, model: "model-b", policy: base.policy } },
    { thread: { threadId: "thread-1", homeIdentity: "home-hash-2",
        workspaceCwd: base.workspaceCwd, model: base.model,
        policy: { ...base.policy, networkAccess: true } } },
    { loaded: { homeIdentity: "home-other", threadIds: ["thread-1"] } },
    { loaded: { homeIdentity: "home-hash-2", threadIds: ["thread-9"] } },
  ];
  for (const options of drifts) {
    const seam = simulatedTransport(options);
    const { adapter, registration, delivery, permit } =
      setup({ transport: seam });
    const result = await adapter.submit({ registration, delivery, permit });
    assert.equal(result.outcome, "refused");
    assert.equal(sends(seam), 0);
  }
});

test("no native transport: fail-closed native_unavailable, never delivered", async () => {
  const { adapter, registration, delivery, permit } = setup({});
  assert.equal(adapter.health().nativeAvailable, false);
  assert.equal(adapter.health().code, "native_unavailable");
  const verified = await adapter.verify({ registration, delivery });
  assert.equal(verified.outcome, "refused");
  assert.equal(verified.code, "native_unavailable");
  const submitted = await adapter.submit({ registration, delivery, permit });
  assert.equal(submitted.outcome, "refused");
  assert.equal(submitted.code, "native_unavailable");
  assert.equal(submitted.provenNotSubmitted, true);
  const observed = await adapter.observe({ registration, delivery });
  assert.equal(observed.outcome, "in_doubt");
  assert.equal(observed.code, "native_unavailable");
});

test("busy and approval-pending defer waiting, permit stays issued", async () => {
  for (const [snapshot, code] of [
    [{ idle: false }, "thread_busy"],
    [{ idle: false, approvalPending: true }, "approval_pending"],
    [{ idle: true, hiddenWaiting: true }, "hidden_waiting"],
  ]) {
    let live = snapshot;
    const seam = simulatedTransport({ rollout: () => live });
    const { adapter, registration, delivery, permit } =
      setup({ transport: seam });
    const deferred = await adapter.submit({ registration, delivery, permit });
    assert.equal(deferred.outcome, "waiting", code);
    assert.equal(deferred.code, code);
    assert.equal(sends(seam), 0);
    live = { idle: true, hiddenWaiting: false, approvalPending: false };
    const submitted = await adapter.submit({ registration, delivery, permit });
    assert.equal(submitted.outcome, "submitted", code);
    assert.equal(sends(seam), 1);
  }
});

test("quota-low defers verify and submit before intent, 0 sends", async () => {
  const { adapter, registration, delivery, permit, seam, pool } =
    pooledSetup({ quotaPercent: 90 });
  pool.updateQuota(registration.homeIdentity, {
    remainingPercent: 5, observedAt: Date.now(),
  });
  const verified = await adapter.verify({ registration, delivery });
  assert.equal(verified.outcome, "waiting");
  assert.equal(verified.code, "quota_low");
  assert.equal(verified.attemptBurned, false);
  const submitted = await adapter.submit({ registration, delivery, permit });
  assert.equal(submitted.outcome, "waiting");
  assert.equal(submitted.code, "quota_low");
  assert.equal(sends(seam), 0);
  // Quota recovers: same permit still submits exactly once.
  pool.updateQuota(registration.homeIdentity, {
    remainingPercent: 90, observedAt: Date.now(),
  });
  assert.equal(
    (await adapter.submit({ registration, delivery, permit })).outcome,
    "submitted");
  assert.equal(sends(seam), 1);
});

test("final gate fencing: lease taken over mid-preflight refuses, 0 sends", async () => {
  const ctx = pooledSetup();
  const { adapter, registration, delivery, permit, pool, lease, seam } = ctx;
  // Simulate takeover during the wrapper's live checks: release +
  // reacquire bumps the fencing epoch after pre-intent passed.
  const original = seam.rolloutState.bind(seam);
  let taken = false;
  seam.rolloutState = async (args) => {
    if (!taken) {
      taken = true;
      pool.release({ leaseId: lease.leaseId, epoch: lease.epoch });
      pool.acquire({
        attemptId: "attempt-2", registrationId: REGISTRATION_ID,
        recipientId: registration.recipientId,
        generation: registration.generation,
      });
    }
    return original(args);
  };
  const result = await adapter.submit({ registration, delivery, permit });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "pool_lease_fencing");
  assert.equal(result.provenNotSubmitted, true);
  assert.equal(sends(seam), 0);
});

test("final gate await: Pool mutation during authority gate refuses, permit issued", async () => {
  const mutations = [
    ["takeover", ({ pool, lease, registration }) => {
      pool.release({ leaseId: lease.leaseId, epoch: lease.epoch });
      pool.acquire({
        attemptId: "attempt-2", registrationId: REGISTRATION_ID,
        recipientId: registration.recipientId,
        generation: registration.generation,
      });
    }, "pool_lease_fencing"],
    ["release", ({ pool, lease }) => {
      pool.release({ leaseId: lease.leaseId, epoch: lease.epoch });
    }, "pool_lease_fencing"],
    ["held quota-exhaustion", ({ pool, lease }) => {
      pool.markQuotaExhaustedMidTurn({
        attemptId: "attempt-1", leaseId: lease.leaseId, epoch: lease.epoch,
      });
    }, "resubmit_forbidden"],
    ["quota exhausted", ({ pool, registration }) => {
      pool.updateQuota(registration.homeIdentity, {
        remainingPercent: 0, observedAt: Date.now(),
      });
    }, "quota_exhausted"],
    ["expiry", ({ advance }) => advance(121_000), "pool_lease_expired"],
  ];
  for (const [name, mutate, code] of mutations) {
    const ctx = pooledSetup();
    const { adapter, authority, registration, delivery, permit, seam } = ctx;
    // The production authority finalGate is async (fresh permission
    // fetch): mutate the Pool while that await is in flight, after
    // pre-intent and wrapper preflight have already passed. The
    // composed gate must recheck the Pool after its last await.
    authority.finalGate = async () => {
      await Promise.resolve();
      mutate(ctx);
      return { ok: true, validUntilMs: Date.now() + 600_000 };
    };
    const result = await adapter.submit({ registration, delivery, permit });
    assert.equal(result.outcome, "refused", name);
    assert.equal(result.code, code, name);
    assert.equal(result.provenNotSubmitted, true, name);
    assert.equal(sends(seam), 0, name);
    // Permit was never delegated to consume: still issued.
    assert.equal(authority.inspectPermit({
      permitId: permit.permitId, binding: permit.binding,
    }).ok, true, name);
  }
});

test("consume boundary: takeover after final gate refuses, permit issued", async () => {
  const ctx = pooledSetup();
  const { adapter, authority, registration, delivery, permit, pool, lease, seam } = ctx;
  authority.finalGate = async () => {
    // Land the takeover in the gap between the composed final gate
    // resolving and the wrapper's synchronous consumePermit: the
    // double queueMicrotask runs after the composed gate's Pool
    // recheck but before consume, so only the consume-boundary
    // recheck can stop this send.
    queueMicrotask(() => queueMicrotask(() => {
      pool.release({ leaseId: lease.leaseId, epoch: lease.epoch });
      pool.acquire({
        attemptId: "attempt-2", registrationId: REGISTRATION_ID,
        recipientId: registration.recipientId,
        generation: registration.generation,
      });
    }));
    return { ok: true, validUntilMs: Date.now() + 600_000 };
  };
  const result = await adapter.submit({ registration, delivery, permit });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "pool_lease_fencing");
  assert.equal(result.provenNotSubmitted, true);
  assert.equal(sends(seam), 0);
  assert.equal(authority.inspectPermit({
    permitId: permit.permitId, binding: permit.binding,
  }).ok, true);
});

test("receipt mismatch is in_doubt, never delivered or resubmitted", async () => {
  const registration = { ...makeRegistration(), registrationId: REGISTRATION_ID };
  const delivery = makeDelivery();
  for (const overrides of [
    { commandId: "cmd-other" },
    { correlationId: "corr-other" },
    { payloadDigest: makeDelivery({ payload: "other" }).payloadDigest },
    { threadId: "thread-9" },
    { homeIdentity: "home-other" },
    { eventComplete: false },
  ]) {
    const receipt = makeReceipt({ registration, delivery, overrides });
    const seam = simulatedTransport({ receipt });
    const { adapter, permit } = setup({ transport: seam });
    const submitted = await adapter.submit({ registration, delivery, permit });
    assert.equal(submitted.outcome, "submitted");
    const observed = await adapter.observe({
      registration, delivery, beforeRollout: submitted.beforeRollout,
    });
    assert.equal(observed.outcome, "in_doubt", JSON.stringify(overrides));
    assert.match(observed.code, /^receipt_/);
    assert.equal(sends(seam), 1); // observe never resubmits
  }
});

test("observe with drifted binding is in_doubt, not refused/delivered", async () => {
  const seam = simulatedTransport();
  const { adapter, registration, delivery, permit } = setup({ transport: seam });
  const submitted = await adapter.submit({ registration, delivery, permit });
  const observed = await adapter.observe({
    registration: { ...registration, threadId: "thread-9" },
    delivery, beforeRollout: submitted.beforeRollout,
  });
  assert.equal(observed.outcome, "in_doubt");
  assert.equal(observed.code, "thread_mismatch");
});

test("denied capability or wrong pin transport is rejected at construction", () => {
  const registration = makeRegistration();
  const expectedBinding = {
    registrationId: REGISTRATION_ID,
    recipientId: registration.recipientId,
    generation: registration.generation,
    homeIdentity: registration.homeIdentity,
    homeBareName: registration.homeBareName,
    threadId: registration.threadId,
    workspaceCwd: registration.workspaceCwd,
    model: registration.model,
    policy: registration.policy,
  };
  const authority = new SidecarPermitAuthority();
  const steer = simulatedTransport();
  steer.steer = async () => {};
  assert.throws(
    () => new CodexProductionAdapter({ authority, transport: steer, expectedBinding }),
    /denied capability/);
  const wrongPin = simulatedTransport();
  wrongPin.describe = () => ({
    repository: UPSTREAM_PIN.repository, revision: "0".repeat(40),
    features: UPSTREAM_PIN.features, nativeLinked: true,
  });
  assert.throws(
    () => new CodexProductionAdapter({ authority, transport: wrongPin, expectedBinding }),
    /frozen pin/);
});
