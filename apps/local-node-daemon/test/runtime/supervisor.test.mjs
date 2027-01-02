// Supervisor launch/deliver/retire end to end, simulated
// (plan v0.5 §2/§4/§5/§6).
import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeSupervisor }
  from "../../src/runtime/index.mjs";
import { makeSupervisor, requested } from "./harness.mjs";

test("launch: durable order to active, generations verbatim, claimable", async () => {
  const h = makeSupervisor();
  // Receipt persisted before resume: registry already at
  // child_created when resume() runs.
  const origResume = h.child.resume.bind(h.child);
  let stateAtResume = null;
  h.child.resume = async () => {
    stateAtResume = h.registry.snapshot().launches[0].state;
    return origResume();
  };
  const status = await h.supervisor.launch(requested());
  assert.equal(stateAtResume, "child_created");
  assert.equal(status.state, "active");
  assert.equal(status.claimable, true);
  assert.equal(status.localSessionSequence, 1);
  assert.deepEqual(status.registration, {
    registrationId: "reg-sim-1", sessionGeneration: 7,
    registrationGeneration: 11 });
  assert.equal(status.accepted.proofType, "owned_launch_ack");
  assert.equal(status.accepted.effectiveSettings, "not_observed");
  assert.equal(status.requested.model, "sim-model");
  // Exactly one thread/start; env scrubbed; lease acquired first.
  assert.equal(h.connection.calls
    .filter((c) => c === "threadStart").length, 1);
  assert.equal(JSON.stringify(h.child.spec.env)
    .includes("must-not-ride"), false);
  assert.equal(h.leaseClient.calls[0][0], "acquire");
  // Reservation child-created mark recorded before resume,
  // epoch from the registry grant, never a constant.
  assert.ok(h.leaseClient.calls
    .some(([k, a]) => k === "markChildCreated" && a.epoch === 3));
  assert.equal(status.lease.epoch, 3);
  assert.equal(status.lease.accountId, "acct-1");
  assert.equal(h.registry.isClaimable(status.launchId), true);
  // History is the full ordered path.
  assert.deepEqual(h.supervisor.record.history.map((x) => x.state),
    ["spawn_intent", "account_reserved", "child_created",
     "thread_acknowledged", "registered", "active"]);
});

test("deliver: grant capped 25s, turn on anchor connection, approval via broker", async () => {
  const h = makeSupervisor({
    connectionOpts: {
      waitTurn: async () => {
        const held = h.connection.emitServerRequest({
          id: 7, method: "item/fileChange/requestApproval",
          params: { threadId: "thread-sim-1", turnId: "turn-sim-1" },
        });
        assert.equal(held.held, true);
        const decided = h.supervisor.broker.decide({
          reference: held.reference, decision: "decline",
          authenticated: true });
        assert.equal(decided.ok, true);
        return { status: "completed" };
      },
    },
  });
  await h.supervisor.launch(requested());
  const result = await h.supervisor.deliver({
    text: "sim message", validUntilMs: h.clock.now() + 3_600_000 });
  assert.equal(result.outcome, "submitted");
  const turnStart = h.connection.calls
    .find((c) => Array.isArray(c) && c[0] === "turnStart")[1];
  assert.equal(turnStart.grantValidUntilMs - h.clock.now(), 25_000);
  assert.deepEqual(h.connection.calls
    .find((c) => Array.isArray(c) && c[0] === "respond"),
    ["respond", 7, { decision: "decline" }]);
});

test("deliver Ok(false) proven-not-submitted; in_doubt blocks binding", async () => {
  const okFalse = makeSupervisor({ connectionOpts: {
    turnStart: async () => ({ ok: false, frameForwarded: false }),
  } });
  await okFalse.supervisor.launch(requested());
  const r1 = await okFalse.supervisor.deliver(
    { text: "x", validUntilMs: okFalse.clock.now() + 60_000 });
  assert.equal(r1.outcome, "proven_not_submitted");

  const doubt = makeSupervisor({ connectionOpts: {
    waitTurn: async () => { throw new Error("conn_lost"); },
  } });
  await doubt.supervisor.launch(requested());
  const r2 = await doubt.supervisor.deliver(
    { text: "x", validUntilMs: doubt.clock.now() + 60_000 });
  assert.equal(r2.outcome, "in_doubt");
  const r3 = await doubt.supervisor.deliver(
    { text: "y", validUntilMs: doubt.clock.now() + 60_000 });
  assert.equal(r3.code, "binding_blocked_in_doubt");
});

test("foreign server, unloaded thread, bad registration settle failed + lease released", async () => {
  for (const overrides of [
    { connectionOpts: { foreignServer: true } },
    { connectionOpts: { threadLoaded: false } },
    { registrar: async () => ({ registrationId: "r" }) },
  ]) {
    const h = makeSupervisor(overrides);
    await assert.rejects(h.supervisor.launch(requested()));
    assert.equal(h.supervisor.record.state, "failed");
    assert.equal(h.supervisor.status().claimable, false);
    if (!overrides.lease) {
      assert.equal(h.leaseClient.calls
        .some(([k]) => k === "release"), true);
      assert.ok(h.child.calls.includes("terminateTree"));
    }
  }
  // A generic acquire failure is ambiguous ownership (no
  // receipt, no definitive refusal): the record stays
  // unresolved with unresolvedAcquire persisted, never a
  // clean failed before reconciliation.
  const ambiguous = makeSupervisor({ lease: { acquireFails: true } });
  await assert.rejects(ambiguous.supervisor.launch(requested()));
  assert.equal(ambiguous.supervisor.record.state, "unresolved");
  assert.ok(ambiguous.supervisor.record.settlement
    .unresolvedAcquire.requestId);
  assert.equal(ambiguous.supervisor.status().claimable, false);
});

test("ambiguous thread/start resolved from loaded list, never second start", async () => {
  const h = makeSupervisor({ connectionOpts: {
    threadStartError: "thread_start_ambiguous",
    ambiguousThreadId: "thread-amb-1",
  } });
  const status = await h.supervisor.launch(requested());
  assert.equal(status.state, "active");
  assert.equal(h.connection.calls
    .filter((c) => c === "threadStart").length, 1);

  const lost = makeSupervisor({ connectionOpts: {
    threadStartError: "thread_start_ambiguous",
  } });
  await assert.rejects(lost.supervisor.launch(requested()),
    /thread_start_failed/);
  assert.equal(lost.supervisor.record.state, "failed");
});

test("retire order: stop claims, close thread, terminate, verify, release lease", async () => {
  const h = makeSupervisor();
  await h.supervisor.launch(requested());
  const result = await h.supervisor.retire("done");
  assert.equal(result.ok, true);
  assert.deepEqual(h.supervisor.events,
    ["stop_claims", "drain_in_flight", "close_thread",
     "terminate_child", "verify_exit", "quiesce_lease",
     "release_lease"]);
  assert.equal(h.supervisor.record.state, "closed");
  assert.equal(h.leaseClient.calls.at(-1)[0], "release");
  // Release carries the verified-exit proof to the registry.
  assert.deepEqual(h.leaseClient.calls.at(-1)[1].exitProof,
    { verified: true });
});

test("unverified exit lands unresolved and holds lease (no successor overlap)", async () => {
  const h = makeSupervisor({ childOpts: { exitVerifiable: false } });
  await h.supervisor.launch(requested());
  const result = await h.supervisor.retire();
  assert.equal(result.ok, false);
  assert.equal(result.code, "child_exit_unverified");
  assert.equal(h.supervisor.record.state, "unresolved");
  assert.equal(h.supervisor.record.settlement.unresolved, true);
  assert.equal(h.supervisor.record.settlement.intendedTerminal,
    "closed");
  assert.equal(h.leaseClient.calls
    .some(([k]) => k === "release"), false);
});

test("anchor loss stops claims; quota unknown stops claims", async () => {
  const h = makeSupervisor();
  await h.supervisor.launch(requested());
  h.connection.emitClose();
  assert.equal(h.supervisor.claimBlocker(), "claims_stopped");
  const r = await h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(r.outcome, "proven_not_submitted");

  const noQuota = makeSupervisor({ quotaProvider: () => null });
  await noQuota.supervisor.launch(requested());
  assert.equal(noQuota.supervisor.claimBlocker(), "quota_unknown");
});

test("default production supervisor (no child adapter) fails closed", async () => {
  const h = makeSupervisor();
  const supervisor = new RuntimeSupervisor({
    registry: h.registry, leaseClient: h.leaseClient,
    // childAdapter omitted: default must refuse, never plain-spawn.
    connectionFactory: async () => h.connection,
    registrar: async () => ({ registrationId: "r",
      sessionGeneration: 1, registrationGeneration: 1 }),
    journal: { append() {} }, now: h.clock.now,
    setTimer: h.clock.setTimer, clearTimer: h.clock.clearTimer,
  });
  await assert.rejects(supervisor.launch(requested()),
    /child_adapter_unavailable/);
  assert.equal(supervisor.record.state, "failed");
  assert.equal(h.connection.calls.includes("threadStart"), false);
});
