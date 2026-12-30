// Pool/quota logic tests (packet §4C, R1/R3). Simulated homes
// and quota only; no real account, home or credential.
import assert from "node:assert/strict";
import test from "node:test";

import { Pool } from "../../src/pool/index.mjs";

function makePool(overrides = {}) {
  let now = 1_000_000;
  const pool = new Pool({
    now: () => now,
    leaseTtlMs: 60_000,
    maxQuotaAgeMs: 300_000,
    minQuotaPercent: 10,
    maxRenewals: 2,
    ...overrides,
  });
  return { pool, advance: (ms) => { now += ms; }, now: () => now };
}

function home(overrides = {}) {
  return {
    homeIdentity: "home-a",
    homeBareName: ".codex-a",
    registrationId: "reg-1",
    recipientId: "agent-codex-1",
    generation: 1,
    threadId: "thread-1",
    ...overrides,
  };
}

const acquireArgs = (overrides = {}) => ({
  attemptId: "attempt-1",
  registrationId: "reg-1",
  recipientId: "agent-codex-1",
  generation: 1,
  ...overrides,
});

test("acquire selects the eligible home with most fresh quota", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 40, observedAt: now() } }));
  pool.registerHome(home({
    homeIdentity: "home-b", homeBareName: ".codex-b", threadId: "thread-2",
    quota: { remainingPercent: 80, observedAt: now() },
  }));
  const result = pool.acquire(acquireArgs());
  assert.equal(result.ok, true);
  assert.equal(result.lease.homeIdentity, "home-b");
  assert.equal(result.lease.epoch, 1);
});

test("quota-low, quota-stale and unknown quota defer without burning", () => {
  for (const quota of [
    { remainingPercent: 5, observedAt: 1_000_000 }, // low
    { remainingPercent: 90, observedAt: 1_000_000 - 300_001 }, // stale
    undefined, // unknown
  ]) {
    const { pool } = makePool();
    pool.registerHome(home(quota ? { quota } : {}));
    const result = pool.acquire(acquireArgs());
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "waiting");
    assert.equal(result.attemptBurned, false);
    assert.match(result.code, /^quota_(low|stale)$/);
  }
});

test("busy home defers a second attempt; attempt keeps its home", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  const first = pool.acquire(acquireArgs());
  assert.equal(first.ok, true);
  const again = pool.acquire(acquireArgs()); // same attempt: idempotent
  assert.equal(again.ok, true);
  assert.equal(again.lease.leaseId, first.lease.leaseId);
  const second = pool.acquire(acquireArgs({ attemptId: "attempt-2" }));
  assert.equal(second.ok, false);
  assert.equal(second.code, "pool_home_busy");
  assert.equal(second.attemptBurned, false);
});

test("successor registration inherits nothing (R1 Gate 0)", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  // tk9-style successor: different registration, same recipient.
  const successor = pool.acquire(acquireArgs({ registrationId: "reg-2" }));
  assert.equal(successor.ok, false);
  assert.equal(successor.code, "successor_not_qualified");
  assert.equal(successor.outcome, "refused");
  // Explicit inheritance claims are refused at registration time.
  for (const claim of [
    { inheritedFrom: "reg-1" },
    { tokenInherited: true },
    { registrationInherited: true },
  ]) {
    const result = pool.registerHome(home({
      homeIdentity: "home-c", registrationId: "reg-2", ...claim,
    }));
    assert.equal(result.ok, false);
    assert.equal(result.code, "successor_not_qualified");
  }
  // Rebinding a known home to the successor is refused too.
  const rebind = pool.registerHome(home({ registrationId: "reg-2" }));
  assert.equal(rebind.ok, false);
  assert.equal(rebind.code, "registration_mismatch");
});

test("fencing: stale epoch cannot renew, release or pass gates", () => {
  const { pool, now, advance } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  const first = pool.acquire(acquireArgs()).lease;
  assert.equal(pool.release({ leaseId: first.leaseId, epoch: first.epoch }).ok, true);
  const second = pool.acquire(acquireArgs({ attemptId: "attempt-2" })).lease;
  assert.equal(second.epoch, first.epoch + 1);
  for (const result of [
    pool.renew({ leaseId: first.leaseId, epoch: first.epoch }),
    pool.release({ leaseId: second.leaseId, epoch: first.epoch }),
    pool.checkLease({ leaseId: second.leaseId, epoch: first.epoch }, "final_gate"),
    pool.checkLease({
      leaseId: second.leaseId, epoch: second.epoch, registrationId: "reg-2",
    }, "pre_intent"),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.code, "pool_lease_fencing");
  }
  // Current holder is untouched by the stale release attempt.
  assert.equal(pool.checkLease(
    { leaseId: second.leaseId, epoch: second.epoch }, "final_gate",
  ).ok, true);
  advance(1);
});

test("lease expiry: no renew after expiry, gates defer", () => {
  const { pool, now, advance } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  const lease = pool.acquire(acquireArgs()).lease;
  advance(60_000); // exactly at expiry
  assert.equal(pool.renew({ leaseId: lease.leaseId, epoch: lease.epoch }).code,
    "pool_lease_expired");
  const gate = pool.checkLease(
    { leaseId: lease.leaseId, epoch: lease.epoch }, "final_gate");
  assert.equal(gate.ok, false);
  assert.equal(gate.code, "pool_lease_expired");
  assert.equal(gate.outcome, "waiting");
});

test("renewal is bounded by maxRenewals", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  const lease = pool.acquire(acquireArgs()).lease;
  assert.equal(pool.renew({ leaseId: lease.leaseId, epoch: lease.epoch }).ok, true);
  assert.equal(pool.renew({ leaseId: lease.leaseId, epoch: lease.epoch }).ok, true);
  const third = pool.renew({ leaseId: lease.leaseId, epoch: lease.epoch });
  assert.equal(third.ok, false);
});

test("pre-intent requires fresh sufficient quota; final gate keeps low-positive home", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  const lease = pool.acquire(acquireArgs()).lease;
  const args = { leaseId: lease.leaseId, epoch: lease.epoch };
  // Quota drops low after acquire: new intent defers, but the
  // in-flight attempt keeps its home at the final gate.
  pool.updateQuota("home-a", { remainingPercent: 5, observedAt: now() });
  assert.equal(pool.checkLease(args, "pre_intent").code, "quota_low");
  assert.equal(pool.checkLease(args, "final_gate").ok, true);
  // Fresh known-exhausted quota defers even the final gate.
  pool.updateQuota("home-a", { remainingPercent: 0, observedAt: now() });
  const gate = pool.checkLease(args, "final_gate");
  assert.equal(gate.ok, false);
  assert.equal(gate.code, "quota_exhausted");
  assert.equal(gate.attemptBurned, false);
  // Stale quota defers pre-intent (known-fresh rule, R3).
  pool.updateQuota("home-a", {
    remainingPercent: 90, observedAt: now() - 300_001,
  });
  assert.equal(pool.checkLease(args, "pre_intent").code, "quota_stale");
});

test("quota exhausted mid-turn: held, no resubmit to another home", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  pool.registerHome(home({
    homeIdentity: "home-b", homeBareName: ".codex-b", threadId: "thread-2",
    quota: { remainingPercent: 95, observedAt: now() },
  }));
  const lease = pool.acquire(acquireArgs({ homeIdentity: "home-a" })).lease;
  pool.recordCheckpoint({
    attemptId: "attempt-1", leaseId: lease.leaseId,
    epoch: lease.epoch, checkpoint: "ckpt-digest-1",
  });
  const held = pool.markQuotaExhaustedMidTurn({
    attemptId: "attempt-1", leaseId: lease.leaseId, epoch: lease.epoch,
  });
  assert.equal(held.ok, true);
  assert.equal(held.outcome, "held");
  // Same attempt cannot acquire the other home, release, or resubmit.
  assert.equal(pool.acquire(acquireArgs()).code, "resubmit_forbidden");
  assert.equal(pool.resubmitDecision({ attemptId: "attempt-1" }).code,
    "resubmit_forbidden");
  assert.equal(pool.release({ leaseId: lease.leaseId, epoch: lease.epoch }).code,
    "resubmit_forbidden");
  assert.equal(pool.checkLease(
    { leaseId: lease.leaseId, epoch: lease.epoch }, "final_gate",
  ).code, "resubmit_forbidden");
  // Held home is not acquirable by a new attempt either.
  const other = pool.acquire(acquireArgs({
    attemptId: "attempt-2", homeIdentity: "home-a",
  }));
  assert.equal(other.ok, false);
  // Only proven-not-injected (or operator disposition) frees it.
  const decision = pool.resubmitDecision({
    attemptId: "attempt-1", provenNotInjected: true,
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.action, "acquire_new");
  const reacquired = pool.acquire(acquireArgs());
  assert.equal(reacquired.ok, true);
  assert.equal(reacquired.lease.homeIdentity, "home-b"); // rotation by Pool
});

test("readiness reports successor, quota and busy before claim", () => {
  const { pool, now } = makePool();
  pool.registerHome(home({ quota: { remainingPercent: 90, observedAt: now() } }));
  assert.equal(pool.readiness({
    registrationId: "reg-2", homeIdentity: "home-a",
  }).code, "successor_not_qualified");
  assert.equal(pool.readiness({
    registrationId: "reg-1", homeIdentity: "home-a",
  }).ok, true);
  pool.acquire(acquireArgs());
  assert.equal(pool.readiness({
    registrationId: "reg-1", homeIdentity: "home-a",
  }).code, "pool_home_busy");
  const snap = pool.snapshot();
  assert.equal(snap[0].leased, true);
  assert.equal(snap[0].quotaFresh, true);
});
