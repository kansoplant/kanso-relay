// PR #133 findings 3-6 regression tests: single supervisor +
// restart reconciliation, failed-launch cleanup, Pool lease
// lifecycle, shared claim gate. Simulated only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LifecycleState as S, RuntimeRegistry, SerialDeliveryQueue,
  LeaseOwnership, createLaunchRecord, transitionRecord,
  validateRequested,
} from "../../src/runtime/index.mjs";
import {
  makeChild, makeClock, makeLeaseClient, makeSupervisor,
  requested,
} from "./harness.mjs";
import { registryOptionsForHost }
  from "../fixtures/windows-protector.mjs";

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const tick = () => new Promise((r) => setImmediate(r));

function craftPrior(dir, targetState, patch = {}) {
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = registry.acquireLock();
  let record = registry.mintLaunch({
    agentId: "agent-1", launchId: "prior-1", nowMs: 1000,
    buildRecord: ({ launchId, localSessionSequence }) =>
      createLaunchRecord({ launchId, localSessionSequence,
        requested: validateRequested(requested()),
        configDigest: "a".repeat(64), nowMs: 1000 }),
  });
  const pathStates = [S.LEASE_ACQUIRED, S.CHILD_CREATED,
    S.THREAD_ACKNOWLEDGED, S.REGISTERED, S.ACTIVE, S.RETIRING];
  for (const to of pathStates) {
    if (record.state === targetState) break;
    record = transitionRecord(record, to, {
      lease: { leaseId: "lease-prior", epoch: 3 },
      child: { pid: 777, creationIdentity: "prior-child" },
      registration: { registrationId: "reg-prior",
        sessionGeneration: 7, registrationGeneration: 11 },
      ...patch,
    }, 2000);
    registry.saveLaunch(record, 2000);
  }
  lock.release();
  // Simulate the crashed owner's stale lock file.
  fs.writeFileSync(path.join(dir, "supervisor.lock"),
    JSON.stringify({ pid: deadPid(), token: "stale" }));
  return record;
}
test("finding3: second supervisor never reaches active or lease", async () => {
  const h = makeSupervisor();
  await h.supervisor.launch(requested());
  const second = makeSupervisor({ dir: h.dir, clock: h.clock });
  await assert.rejects(second.supervisor.launch(requested()),
    /registry_supervisor_locked/);
  assert.equal(second.leaseClient.calls.length, 0);
  assert.equal(h.registry.snapshot().launches
    .filter((l) => l.state === "active").length, 1);
  // Recovery cannot steal from a live owner either.
  await assert.rejects(
    second.supervisor.recover({ priorSupervisorDead: true }),
    /registry_supervisor_locked/);
  await h.supervisor.retire();
});
test("finding3: registry writes require the lock; missing manifest over revisions is corrupt", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-reg-"));
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  assert.throws(() => registry.publish({ "registry.json": {} }),
    /registry_supervisor_locked/);
  const h = makeSupervisor();
  await h.supervisor.launch(requested());
  await h.supervisor.retire();
  fs.unlinkSync(path.join(h.dir, "manifest.json"));
  const reopened = new RuntimeRegistry(h.dir, registryOptionsForHost());
  assert.equal(reopened.read().ok, false);
  assert.equal(reopened.read().code, "registry_corrupt");
  reopened.acquireLock();
  assert.throws(() => reopened.mintLaunch({
    agentId: "agent-1", nowMs: 1,
    buildRecord: () => { throw new Error("must not build"); },
  }), /registry_corrupt/);
  reopened.releaseLock();
});
test("finding3: restart reconciles every crash boundary before mint", async () => {
  for (const boundary of [S.SPAWN_INTENT, S.LEASE_ACQUIRED,
    S.CHILD_CREATED, S.THREAD_ACKNOWLEDGED, S.REGISTERED,
    S.ACTIVE, S.RETIRING]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-reg-"));
    craftPrior(dir, boundary);
    const h = makeSupervisor({ dir });
    // Unproven death: no takeover.
    await assert.rejects(h.supervisor.recover({}),
      /registry_supervisor_locked/);
    const report = await h.supervisor.recover(
      { priorSupervisorDead: true });
    assert.equal(report.ok, false, boundary);
    assert.deepEqual(report.blocking, ["prior-1"]);
    assert.equal(h.registry.launch("prior-1").state, "unresolved");
    await assert.rejects(h.supervisor.launch(requested()),
      /runtime_prior_launch_unresolved/);
    assert.equal(h.leaseClient.calls.length, 0, boundary);
    const settled = await h.supervisor.recover({
      priorSupervisorDead: true,
      reconcile: async () => ({ childExited: true, leaseSettled: true }),
    });
    assert.equal(settled.ok, true, boundary);
    const status = await h.supervisor.launch(requested());
    assert.equal(status.localSessionSequence, 2, boundary);
    await h.supervisor.retire();
  }
});
test("finding4: invalid child handle retained, terminated, lease released", async () => {
  const child = { ...makeChild(), jobAssigned: false };
  const h = makeSupervisor({ child });
  await assert.rejects(h.supervisor.launch(requested()),
    /child_not_suspended_in_job/);
  assert.ok(child.calls.includes("terminateTree"));
  assert.ok(child.calls.includes("verifyExit"));
  assert.equal(h.supervisor.record.state, "failed");
  assert.equal(h.leaseClient.calls
    .some(([k]) => k === "release"), true);
  // Lock released after proven settlement: successor may launch.
  const next = makeSupervisor({ dir: h.dir, clock: h.clock });
  assert.equal((await next.supervisor.launch(requested()))
    .localSessionSequence, 2);
  await next.supervisor.retire();
});
test("finding4: unverified exit is unresolved, retire retries to failed", async () => {
  let exitOk = false;
  const child = { ...makeChild(), jobAssigned: false,
    async verifyExit() { this.calls.push("verifyExit"); return exitOk; } };

  const h = makeSupervisor({ child });
  await assert.rejects(h.supervisor.launch(requested()));
  assert.equal(h.supervisor.record.state, "unresolved");
  assert.equal(
    h.supervisor.record.settlement.intendedTerminal, "failed");
  assert.equal(h.leaseClient.calls
    .some(([k]) => k === "release"), false);
  const again = await h.supervisor.retire();
  assert.equal(again.ok, false);
  assert.equal(again.state, "unresolved");
  assert.ok(h.supervisor.record.settlement.attempts >= 2);
  exitOk = true;
  const done = await h.supervisor.retire();
  assert.deepEqual(done, { ok: true, state: "failed" });
  assert.equal(h.leaseClient.calls
    .some(([k]) => k === "release"), true);
  assert.deepEqual(await h.supervisor.retire(),
    { ok: true, alreadyClosed: true });
});
test("finding4: adapter throw with child, resume throw, receipt persist failure all clean up", async () => {
  const thrownChild = makeChild();
  const a = makeSupervisor({ childAdapter: {
    async createSuspended() {
      const e = new Error("native_failed"); e.child = thrownChild;
      throw e;
    } } });
  await assert.rejects(a.supervisor.launch(requested()));
  assert.ok(thrownChild.calls.includes("terminateTree"));
  assert.equal(a.supervisor.record.state, "failed");

  const b = makeSupervisor();
  b.child.resume = async () => { throw new Error("resume_failed"); };
  await assert.rejects(b.supervisor.launch(requested()));
  assert.ok(b.child.calls.includes("terminateTree"));
  assert.equal(b.supervisor.record.state, "failed");

  const c = makeSupervisor();
  const origSave = c.registry.saveLaunch.bind(c.registry);
  c.registry.saveLaunch = (record, nowMs) => {
    if (record.state === "child_created") {
      throw new Error("disk_full");
    }
    return origSave(record, nowMs);
  };
  await assert.rejects(c.supervisor.launch(requested()));
  assert.ok(c.child.calls.includes("terminateTree"));
  assert.ok(c.child.calls.includes("verifyExit"));
  assert.equal(c.supervisor.record.state, "failed");
});
test("finding5: profile mismatch settles exact lease, never launches", async () => {
  // Pool chooses the profile; a grant for another profile
  // than the daemon expects is released, not discarded and
  // not launched (PR #133 finding 5).
  const wrongProfile = makeSupervisor({ lease: {
    onAcquire: async () => ({
      ok: true, leaseId: "lease-1", token: "sim-token",
      profile: "tk9", launcherProfile: 9,
      expiresAtMs: 9_999_999, renewAfterSeconds: 60 }) } });
  await assert.rejects(wrongProfile.supervisor.launch(requested()),
    /lease_acquire_failed/);
  assert.equal(wrongProfile.child.spec, undefined);
  const releases = wrongProfile.leaseClient.calls
    .filter(([k]) => k === "release");
  assert.equal(releases.length, 1);
  assert.equal(releases[0][1].leaseId, "lease-1");
  assert.equal(releases[0][1].outcome, "launch_failed");
  assert.equal(wrongProfile.supervisor.record.state, "failed");

  // Malformed grant (no profile) with a receipt: also settled.
  const noProfile = makeSupervisor({ lease: {
    onAcquire: async () => ({
      ok: true, leaseId: "lease-2", token: "sim-token",
      profile: null, launcherProfile: null,
      expiresAtMs: 9_999_999, renewAfterSeconds: 60 }) } });
  await assert.rejects(noProfile.supervisor.launch(requested()),
    /lease_acquire_failed/);
  assert.equal(noProfile.child.spec, undefined);
  assert.ok(noProfile.leaseClient.calls
    .some(([k, a]) => k === "release" && a.leaseId === "lease-2"));

  const badActivation = makeSupervisor({ lease: {
    onActivate: async () => ({ ok: true, leaseId: "lease-other" }) } });
  await assert.rejects(badActivation.supervisor.launch(requested()),
    /lease_activation_failed/);
  assert.equal(badActivation.supervisor.record.state, "failed");
  assert.ok(badActivation.child.calls.includes("terminateTree"));
  assert.ok(badActivation.leaseClient.calls
    .some(([k]) => k === "release"));
});
test("finding5: renewal profile change fails; not-activated cannot claim", async () => {
  const clock = makeClock();
  const client = makeLeaseClient(clock, {
    onRenew: async (args) => ({ ok: true, leaseId: args.leaseId,
      profile: "tk-other", launcherProfile: null,
      expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60 }),
  });
  const failures = [];
  const lease = new LeaseOwnership({ client, now: clock.now,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onFailure: (c) => failures.push(c) });
  await lease.acquire({ agentId: "a", accountId: "acct",
    launchId: "l1", profileId: "tk1",
    homeIdentity: "home-hash-1" });
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 50 }),
    "lease_not_activated");
  await lease.activate({ registrationId: "reg-1",
    sessionGeneration: 7, registrationGeneration: 11 });
  assert.equal((await lease.renewOnce()).ok, false);
  assert.deepEqual(failures, ["lease_renew_failed"]);
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 50 }),
    "lease_unhealthy");
});

test("finding5: refused/ambiguous release retains ownership and renewal", async () => {
  const clock = makeClock();
  let releaseResult = { ok: false };
  const client = makeLeaseClient(clock,
    { onRelease: async () => releaseResult });
  const lease = new LeaseOwnership({ client, now: clock.now,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  await lease.acquire({ agentId: "a", accountId: "acct",
    launchId: "l1", profileId: "tk1",
    homeIdentity: "home-hash-1" });
  await lease.activate({ registrationId: "reg-1",
    sessionGeneration: 7, registrationGeneration: 11 });
  await lease.quiesce({});
  const refused = await lease.release({ childExited: true });
  assert.equal(refused.ok, false);
  assert.equal(refused.retained, true);
  assert.notEqual(lease.snapshot(), null);
  releaseResult = {}; // ambiguous: no ok/leaseId receipt
  assert.equal((await lease.release({ childExited: true })).ok,
    false);
  assert.notEqual(lease.snapshot(), null);
  // Renewal resumed during unresolved settlement.
  clock.advance(60_000); clock.fireDue(); await tick(); await tick();
  assert.ok(client.calls.some(([k]) => k === "renew"));
  releaseResult = { ok: true, leaseId: "lease-1" };
  assert.equal((await lease.release({ childExited: true })).ok,
    true);
  assert.equal(lease.snapshot(), null);
});

test("finding5: renewal failure fences and retires the session", async () => {
  const h = makeSupervisor({ lease: { renewFails: true } });
  await h.supervisor.launch(requested());
  h.clock.advance(60_000);
  h.clock.fireDue();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(h.supervisor.record.state, "closed");
  assert.ok(h.child.calls.includes("terminateTree"));
  assert.equal(h.supervisor.claimBlocker(), "not_active");
});

test("finding5/4: quiesce or release refusal in retire is unresolved, retry closes", async () => {
  let refuse = true;
  const clock = makeClock();
  const leaseClient = makeLeaseClient(clock, {
    onRelease: async (args) => refuse ? { ok: false }
      : { ok: true, leaseId: args.leaseId },
  });
  const h = makeSupervisor({ clock, leaseClient });
  await h.supervisor.launch(requested());
  const first = await h.supervisor.retire();
  assert.equal(first.ok, false);
  assert.equal(first.code, "lease_release_refused");
  assert.equal(h.supervisor.record.state, "unresolved");
  refuse = false;
  assert.deepEqual(await h.supervisor.retire(),
    { ok: true, state: "closed" });
});

test("finding6: in_doubt blocks claim gate and persists across restart", async () => {
  const h = makeSupervisor({ connectionOpts: {
    waitTurn: async () => { throw new Error("conn_lost"); } } });
  await h.supervisor.launch(requested());
  const r = await h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(r.outcome, "in_doubt");
  assert.equal(h.supervisor.claimBlocker(),
    "binding_blocked_in_doubt");
  assert.equal(h.supervisor.status().claimable, false);
  const persisted = h.registry.launch(h.supervisor.record.launchId);
  assert.equal(persisted.deliveryBlock.code, "turn_completion_lost");
  assert.equal(h.registry.isClaimable(persisted.launchId), false);
  // Simulated crash + restart cannot clear the uncertainty.
  fs.writeFileSync(path.join(h.dir, "supervisor.lock"),
    JSON.stringify({ pid: deadPid(), token: "stale" }));
  const next = makeSupervisor({ dir: h.dir, clock: h.clock });
  const report = await next.supervisor.recover(
    { priorSupervisorDead: true });
  assert.equal(report.ok, false);
  await assert.rejects(next.supervisor.launch(requested()),
    /runtime_prior_launch_unresolved/);
});

test("finding6: busy defers before claiming; queue backlog bounded", async () => {
  let finish;
  const h = makeSupervisor({ connectionOpts: {
    waitTurn: () => new Promise((r) => { finish = r; }) } });
  await h.supervisor.launch(requested());
  const first = h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  await tick(); await tick();
  assert.equal(h.supervisor.claimBlocker(), "delivery_in_flight");
  const second = await h.supervisor.deliver(
    { text: "y", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(second.code, "delivery_busy");
  assert.equal(second.deferred, true);
  assert.equal(second.outcome, "proven_not_submitted");
  finish({ status: "completed" });
  assert.equal((await first).outcome, "submitted");

  const queue = new SerialDeliveryQueue({ maxPending: 0 });
  const slow = queue.enqueue("b", async () => {
    await new Promise((r) => setTimeout(r, 10));
    return { ok: true, outcome: "submitted" };
  });
  const overflow = await queue.enqueue("b",
    async () => ({ ok: true, outcome: "submitted" }));
  assert.equal(overflow.code, "delivery_queue_full");
  assert.equal(overflow.deferred, true);
  await slow;
});

test("finding6: loaded-thread and child liveness are claim gates", async () => {
  const h = makeSupervisor();
  await h.supervisor.launch(requested());
  h.connection.loaded.clear();
  const r = await h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(r.outcome, "proven_not_submitted");
  assert.equal(r.blocker, "thread_not_loaded");
  assert.equal(h.connection.calls
    .some((c) => Array.isArray(c) && c[0] === "turnStart"), false);
  assert.equal(h.supervisor.claimBlocker(), "thread_not_loaded");

  const dead = makeSupervisor();
  await dead.supervisor.launch(requested());
  dead.child.alive = false;
  assert.equal(dead.supervisor.claimBlocker(), "child_not_live");
  const r2 = await dead.supervisor.deliver(
    { text: "x", validUntilMs: dead.clock.now() + 60_000 });
  assert.equal(r2.outcome, "proven_not_submitted");
});

test("finding6: quota rechecked at frame-write boundary", async () => {
  const stamped = (percent) => ({ status: "available",
    percent, leaseId: "lease-1", profile: "tk1",
    observedAtMs: h.clock.now(),
    validUntilMs: h.clock.now() + 90_000 });
  let quota = null;
  const h = makeSupervisor({ quotaProvider: () => quota });
  quota = stamped(80);
  await h.supervisor.launch(requested());
  const loaded = h.connection.loaded;
  h.connection.loadedThreads = async () => {
    quota = stamped(0); // drops before write
    return [...loaded];
  };
  const r = await h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(r.outcome, "proven_not_submitted");
  assert.equal(r.blocker, "quota_exhausted");
  assert.equal(h.connection.calls
    .some((c) => Array.isArray(c) && c[0] === "turnStart"), false);
});

test("integration: record profile is Pool-chosen, not requested", async () => {
  const h = makeSupervisor();
  const req = requested();
  delete req.profileId;
  await h.supervisor.launch(req);
  assert.equal(h.supervisor.record.state, "active");
  assert.equal(h.supervisor.record.lease.profileId, "tk1");
  assert.equal(h.supervisor.record.lease.launcherProfile, 1);
});

test("integration: ambiguous acquire persists unresolvedAcquire", async () => {
  let attempts = 0;
  const h = makeSupervisor({ lease: {
    onAcquire: async () => {
      attempts += 1;
      if (attempts <= 3) {
        const e = new Error("pool_unreachable");
        e.code = "pool_unreachable";
        throw e;
      }
      return { ok: true, leaseId: "lease-1", token: "sim-token",
        profile: "tk1", launcherProfile: 1,
        expiresAtMs: h.clock.now() + 600_000,
        renewAfterSeconds: 60 };
    } } });
  const req = requested();
  delete req.profileId;
  await assert.rejects(h.supervisor.launch(req),
    /lease_acquire_failed/);
  // No receipt yet: unresolved with the persisted requestId,
  // never a clean failed before reconciliation.
  assert.equal(h.supervisor.record.state, "unresolved");
  assert.equal(typeof h.supervisor.record.settlement
    .unresolvedAcquire.requestId, "string");
  const held = await h.supervisor.retire("retire");
  assert.equal(held.ok, false);
  assert.equal(h.supervisor.record.state, "unresolved");
  // Background reconciliation materializes + releases the
  // lease; only then may settlement close as failed.
  h.clock.advance(5_000);
  h.clock.fireDue();
  await tick(); await tick(); await tick();
  assert.ok(h.leaseClient.calls.some(
    ([k, a]) => k === "release" && a.leaseId === "lease-1"));
  const done = await h.supervisor.retire("retire");
  assert.equal(done.ok, true);
  assert.equal(h.supervisor.record.state, "failed");
  assert.equal(h.supervisor.record.settlement.unresolved, false);
  assert.equal(h.supervisor.record.settlement.unresolvedAcquire,
    null);
});
