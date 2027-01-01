// Lease ownership + serial delivery semantics (plan v0.5
// §2/§5/§6). Simulated only.
import assert from "node:assert/strict";
import test from "node:test";
import {
  LeaseOwnership, SerialDeliveryQueue, classifyDeliveryOutcome,
  issueDeliveryGrant, DELIVERY_GRANT_MAX_MS,
} from "../../src/runtime/index.mjs";
import { makeClock, makeLeaseClient } from "./harness.mjs";

async function heldLease(overrides = {}) {
  const clock = makeClock();
  const client = makeLeaseClient(clock, overrides);
  const failures = [];
  const lease = new LeaseOwnership({ client, now: clock.now,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onFailure: (code) => failures.push(code) });
  await lease.acquire({ agentId: "a", accountId: "acct",
    launchId: "l1", profileId: "tk-sim",
    homeIdentity: "home-hash-1" });
  await lease.activate({ registrationId: "reg-1",
    sessionGeneration: 7, registrationGeneration: 11 });
  return { clock, client, lease, failures };
}

test("lease renews throughout life at renewAfterSeconds", async () => {
  const { clock, client, lease } = await heldLease();
  clock.advance(60_000);
  clock.fireDue();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(client.calls.filter(([k]) => k === "renew").length, 1);
  assert.equal(lease.snapshot().renewals, 1);
  assert.equal(lease.snapshot().healthy, true);
  // Token never in snapshot.
  assert.equal(JSON.stringify(lease.snapshot())
    .includes("sim-token"), false);
});

test("renewal failure stops claims immediately", async () => {
  const { lease, failures } = await heldLease({ renewFails: true });
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 50 }), null);
  const result = await lease.renewOnce();
  assert.equal(result.ok, false);
  assert.deepEqual(failures, ["lease_renew_failed"]);
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 50 }),
    "lease_unhealthy");
});

test("quota zero/unknown blocks claim; no two children one lease", async () => {
  const { lease } = await heldLease();
  assert.equal(lease.claimBlocker({}), "quota_unknown");
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 0 }),
    "quota_exhausted");
  lease.attachChild("1:c1");
  lease.attachChild("1:c1"); // same child idempotent
  assert.throws(() => lease.attachChild("2:c2"),
    /lease_second_child_refused/);
});

test("release refused until quiescent + verified exit", async () => {
  const { client, lease } = await heldLease();
  await assert.rejects(lease.release({ childExited: true }),
    /lease_release_unsafe/);
  lease.markQuiescent();
  await assert.rejects(lease.release({ childExited: false }),
    /lease_release_unsafe/);
  assert.equal(client.calls.some(([k]) => k === "release"), false);
  const done = await lease.release({ childExited: true });
  assert.equal(done.ok, true);
  assert.equal(lease.snapshot(), null);
});

test("Ok(false) is proven-not-submitted, forwarded-unconfirmed in_doubt", () => {
  assert.equal(classifyDeliveryOutcome({ probeOkFalse: true }),
    "proven_not_submitted");
  assert.equal(classifyDeliveryOutcome({ frameForwarded: false }),
    "proven_not_submitted");
  assert.equal(classifyDeliveryOutcome({ frameForwarded: true }),
    "in_doubt");
  assert.equal(classifyDeliveryOutcome(
    { frameForwarded: true, turnConfirmed: true }), "submitted");
});

test("25s per-delivery grant cap retained, never extends", () => {
  assert.equal(DELIVERY_GRANT_MAX_MS, 25_000);
  const grant = issueDeliveryGrant(
    { validUntilMs: 1_000_000 + 3_600_000, nowMs: 1_000_000 });
  assert.equal(grant.ok, true);
  assert.equal(grant.grantMs, 25_000);
  const short = issueDeliveryGrant(
    { validUntilMs: 1_010_000, nowMs: 1_000_000 });
  assert.equal(short.grantValidUntilMs, 1_010_000);
  assert.equal(issueDeliveryGrant(
    { validUntilMs: 999_000, nowMs: 1_000_000 }).ok, false);
});

test("global in-flight 1, FIFO order, in_doubt blocks only its binding", async () => {
  const queue = new SerialDeliveryQueue({ maxPending: 8 });
  const order = [];
  const task = (name, outcome = "submitted") => async () => {
    order.push(`start:${name}`);
    await new Promise((r) => setTimeout(r, 5));
    order.push(`end:${name}`);
    return { ok: true, outcome };
  };
  const results = await Promise.all([
    queue.enqueue("b1", task("one", "in_doubt")),
    queue.enqueue("b1", task("two")),
    queue.enqueue("b2", task("three")),
  ]);
  assert.equal(queue.maxObservedInFlight, 1);
  assert.deepEqual(order,
    ["start:one", "end:one", "start:three", "end:three"]);
  assert.equal(results[1].code, "binding_blocked_in_doubt");
  assert.equal(results[2].ok, true);
  // Later enqueue on blocked binding refused without running.
  const late = await queue.enqueue("b1", task("four"));
  assert.equal(late.ok, false);
  assert.equal(order.includes("start:four"), false);
});

test("renewal vs release race: release waits, renewal defers", async () => {
  const clock = makeClock();
  let finishRenew;
  const client = makeLeaseClient(clock, {
    onRenew: (args) => new Promise((resolve) => {
      finishRenew = () => resolve({ ok: true,
        leaseId: args.leaseId, epoch: args.epoch,
        agentId: args.agentId, accountId: args.accountId,
        launchId: args.launchId, profileId: args.profileId,
        homeIdentity: args.homeIdentity,
        registrationId: args.registrationId,
        sessionGeneration: args.sessionGeneration,
        registrationGeneration: args.registrationGeneration,
        expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60 });
    }),
  });
  const lease = new LeaseOwnership({ client, now: clock.now,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  await lease.acquire({ agentId: "a", accountId: "acct",
    launchId: "l1", profileId: "tk-sim",
    homeIdentity: "home-hash-1" });
  await lease.activate({ registrationId: "reg-1",
    sessionGeneration: 7, registrationGeneration: 11 });
  await lease.quiesce({});
  const renewing = lease.renewOnce();
  const releasing = lease.release({ childExited: true });
  await Promise.resolve();
  // Release must not hit the wire while renewal is in flight.
  assert.equal(client.calls.some(([k]) => k === "release"), false);
  finishRenew();
  assert.equal((await renewing).ok, true);
  assert.equal((await releasing).ok, true);
  assert.equal(lease.snapshot(), null);
});
