// PR #133 findings 1/5/6: real Pool wire shapes, acquire
// receipt settlement, response-loss reconciliation, quota
// freshness at renew/final gate. Simulated Pool only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPoolLeaseClient }
  from "../../src/owned-runtime/pool-lease-client.mjs";
import {
  OwnedPoolAuthority, createQuotaTracker, quotaBlockerFor,
} from "../../src/owned-runtime/pool-authority.mjs";
import { LeaseOwnership } from "../../src/runtime/lease.mjs";
import { createQuotaObservation }
  from "../../src/owned-runtime/quota-observation.mjs";
import { makeClock } from "../runtime/harness.mjs";

const UUID = "123e4567-e89b-42d3-a456-426614174000";
const tick = async () => { await Promise.resolve(); };

function poolCfg(pool) {
  return { ownedRuntime: { pool } };
}
const POOL = { endpoint: "http://127.0.0.1:9999/",
  credentialRef: { kind: "env", name: "POOL_TOKEN" },
  timeoutMs: 5000 };

function fetchStub(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options,
      body: options.body ? JSON.parse(options.body) : null });
    return handler(url, options, calls.length);
  };
  return { calls, fetchImpl };
}
const jsonRes = (body, { ok = true, status = 200 } = {}) => ({
  ok, status, json: async () => body });

test("finding1: acquire speaks real Pool API, Pool chooses profile", async () => {
  const { calls, fetchImpl } = fetchStub(async () => jsonRes({
    lease: { leaseId: "lease-9", leaseToken: "lease-secret",
      profile: "tk7", launcherProfile: 7, renewAfterSeconds: 45,
      expiresAt: new Date(1_700_000_120_000).toISOString() } }));
  const client = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl,
    resolveCredential: () => "pool-secret",
    now: () => 1_700_000_000_000 });
  const grant = await client.acquire({
    agentId: "agent-1", accountId: "acct-1", launchId: "l1",
    profileId: null, homeIdentity: "home-1", requestId: UUID });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url,
    "http://127.0.0.1:9999/api/v1/leases/acquire");
  assert.equal(calls[0].options.headers.authorization,
    "Bearer pool-secret");
  // Exact Pool request shape; binding never sent.
  assert.deepEqual(Object.keys(calls[0].body).sort(), [
    "consumerId", "excludeProfiles", "purpose", "requestId",
    "ttlSeconds"]);
  assert.equal(calls[0].body.requestId, UUID);
  assert.deepEqual(calls[0].body.excludeProfiles, []);
  assert.ok(calls[0].body.ttlSeconds > 0);
  assert.equal(grant.leaseId, "lease-9");
  assert.equal(grant.token, "lease-secret");
  assert.equal(grant.profile, "tk7");
  assert.equal(grant.launcherProfile, 7);
  assert.equal(grant.expiresAtMs, 1_700_000_120_000);
  assert.equal(grant.renewAfterSeconds, 45);
  // No quota field sent: unknown, not invented.
  assert.equal(grant.quotaRemainingPercent, null);
  assert.equal("epoch" in grant, false);
});

test("finding1: activate/renew/release/fail wire shapes, local quiesce", async () => {
  const { calls, fetchImpl } = fetchStub(async (url) => {
    if (url.endsWith("/renew")) {
      return jsonRes({ lease: { renewAfterSeconds: 30,
        expiresAt: new Date(1_700_000_240_000).toISOString(),
        quotaRemainingPercent: 55 } });
    }
    return jsonRes({ ok: true });
  });
  const client = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl,
    resolveCredential: () => "pool-secret",
    now: () => 1_700_000_000_000, uuid: () => UUID });
  await client.activate({ leaseId: "lease-9", token: "lease-secret",
    launchId: "launch-1", registrationId: "reg-1" });
  assert.equal(calls[0].url,
    "http://127.0.0.1:9999/api/v1/leases/lease-9/activate");
  assert.deepEqual(calls[0].body, { requestId: UUID,
    leaseToken: "lease-secret",
    terminalRef: "owned-runtime:launch-1" });

  const renewed = await client.renew(
    { leaseId: "lease-9", token: "lease-secret" });
  assert.equal(calls[1].url,
    "http://127.0.0.1:9999/api/v1/leases/lease-9/renew");
  assert.equal(calls[1].body.leaseToken, "lease-secret");
  assert.equal(renewed.quotaRemainingPercent, 55);
  assert.equal(renewed.expiresAtMs, 1_700_000_240_000);

  const before = calls.length;
  const q = await client.quiesce({ leaseId: "lease-9" });
  assert.equal(q.local, true);
  assert.equal(calls.length, before);

  await client.release({ leaseId: "lease-9", token: "lease-secret",
    outcome: "retire" });
  assert.equal(calls.at(-1).url,
    "http://127.0.0.1:9999/api/v1/leases/lease-9/release");
  assert.equal(calls.at(-1).body.outcome, "operator_stopped");

  await client.fail({ leaseId: "lease-9", token: "lease-secret",
    failureCode: "auth_required" });
  assert.equal(calls.at(-1).url,
    "http://127.0.0.1:9999/api/v1/leases/lease-9/fail");
  assert.equal(calls.at(-1).body.failureCode, "auth_failed");
});

test("finding1: Pool errors bounded; unconfigured never calls wire", async () => {
  const noEligible = fetchStub(async () => jsonRes(
    { error: { code: "NO_ELIGIBLE_PROFILE", detail: "secret" } },
    { ok: false, status: 409 }));
  const client = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl: noEligible.fetchImpl,
    resolveCredential: () => "pool-secret" });
  await assert.rejects(client.acquire({ requestId: UUID }),
    (e) => e.code === "no_eligible_profile");

  const down = fetchStub(async () => { throw new Error("timeout"); });
  const client2 = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl: down.fetchImpl,
    resolveCredential: () => "pool-secret" });
  await assert.rejects(client2.acquire({ requestId: UUID }),
    (e) => e.code === "pool_unreachable");

  const unconfigured = createPoolLeaseClient({
    cfg: poolCfg(null), fetchImpl: down.fetchImpl,
    resolveCredential: () => "pool-secret" });
  await assert.rejects(unconfigured.acquire({}),
    (e) => e.code === "pool_not_configured");
  assert.equal(down.calls.length, 1); // only client2 hit the wire

  const exhausted = fetchStub(async () => jsonRes(
    { lease: { status: "quota_exhausted" } }));
  const client3 = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl: exhausted.fetchImpl,
    resolveCredential: () => "pool-secret" });
  await assert.rejects(
    client3.renew({ leaseId: "l", token: "t" }),
    (e) => e.code === "quota_exhausted");
});

function leaseWith(client, clock) {
  return new LeaseOwnership({ client, now: clock.now,
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    uuid: () => UUID });
}
const BINDING = { agentId: "a", accountId: "acct", launchId: "l1",
  profileId: "tk3", homeIdentity: "home-1" };
const grantFor = (clock, over = {}) => ({ ok: true,
  leaseId: "lease-1", token: "sim-token", profile: "tk3",
  launcherProfile: 3, expiresAtMs: clock.now() + 600_000,
  renewAfterSeconds: 60, quotaRemainingPercent: 80, ...over });

test("finding5: mismatch release failure retains receipt unhealthy", async () => {
  const clock = makeClock();
  let releaseOk = false;
  const calls = [];
  const client = {
    acquire: async () => grantFor(clock,
      { profile: "tk9", launcherProfile: 9 }),
    activate: async () => ({ ok: true, leaseId: "lease-1" }),
    renew: async () => grantFor(clock),
    release: async (args) => {
      calls.push(args);
      return releaseOk ? { ok: true, leaseId: args.leaseId }
        : { ok: false };
    },
  };
  const lease = leaseWith(client, clock);
  await assert.rejects(lease.acquire(BINDING),
    (e) => e.code === "lease_acquire_failed" &&
      e.detail === "profile_mismatch");
  // Bounded settle attempts, then retained for settlement.
  assert.equal(calls.length, 3);
  assert.ok(calls.every((a) => a.leaseId === "lease-1" &&
    a.outcome === "launch_failed"));
  assert.equal(lease.snapshot().leaseId, "lease-1");
  assert.equal(lease.snapshot().healthy, false);
  assert.equal(lease.snapshot().profile, "tk9");
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 80 }),
    "lease_unhealthy");
  // Settlement retry path: local quiesce + release now succeeds.
  releaseOk = true;
  await lease.quiesce({});
  assert.equal((await lease.release({ childExited: true })).ok, true);
  assert.equal(lease.snapshot(), null);
});

test("finding5: lost acquire response replays same requestId", async () => {
  const clock = makeClock();
  const seen = [];
  let first = true;
  const client = {
    acquire: async (args) => {
      seen.push(args.requestId);
      if (first) {
        first = false;
        const e = new Error("pool_unreachable");
        e.code = "pool_unreachable";
        throw e;
      }
      return grantFor(clock);
    },
    activate: async () => ({ ok: true, leaseId: "lease-1" }),
    renew: async () => grantFor(clock),
    release: async (args) => ({ ok: true, leaseId: args.leaseId }),
  };
  const lease = leaseWith(client, clock);
  const snap = await lease.acquire(BINDING);
  assert.equal(snap.leaseId, "lease-1");
  assert.equal(snap.profile, "tk3");
  assert.equal(snap.epochSource, "local");
  assert.deepEqual(seen, [UUID, UUID]);
});

test("finding5: ambiguous acquire reconciles in background, releases", async () => {
  const clock = makeClock();
  const releases = [];
  let attempts = 0;
  const client = {
    acquire: async () => {
      attempts += 1;
      if (attempts <= 3) {
        const e = new Error("pool_unreachable");
        e.code = "pool_unreachable";
        throw e;
      }
      return grantFor(clock);
    },
    activate: async () => ({ ok: true, leaseId: "lease-1" }),
    renew: async () => grantFor(clock),
    release: async (args) => {
      releases.push(args);
      return { ok: true, leaseId: args.leaseId };
    },
  };
  const lease = leaseWith(client, clock);
  await assert.rejects(lease.acquire(BINDING),
    (e) => e.detail === "ambiguous_ownership");
  assert.equal(lease.snapshot(), null);
  assert.equal(lease.unresolvedAcquire.requestId, UUID);
  assert.equal(releases.length, 0);
  clock.advance(5_000);
  clock.fireDue();
  await tick(); await tick(); await tick();
  // Materialized lease released, never launched.
  assert.equal(releases.length, 1);
  assert.equal(releases[0].leaseId, "lease-1");
  assert.equal(lease.unresolvedAcquire, null);
});

test("finding5: definitive acquire refusal does not replay", async () => {
  const clock = makeClock();
  let attempts = 0;
  const client = {
    acquire: async () => {
      attempts += 1;
      const e = new Error("no_eligible_profile");
      e.code = "no_eligible_profile";
      throw e;
    },
    activate: async () => ({ ok: true, leaseId: "x" }),
    renew: async () => grantFor(clock),
    release: async (args) => ({ ok: true, leaseId: args.leaseId }),
  };
  const lease = leaseWith(client, clock);
  await assert.rejects(lease.acquire(BINDING),
    (e) => e.detail === "no_eligible_profile");
  assert.equal(attempts, 1);
  assert.equal(lease.unresolvedAcquire, null);
});

test("finding6: renew missing/null/invalid quota clears positive", () => {
  const clock = makeClock();
  const tracker = createQuotaTracker({ now: clock.now });
  tracker.observe({ quotaRemainingPercent: 80,
    renewAfterSeconds: 60 });
  assert.equal(tracker.value(), 80);
  // Renew without quota field: unknown immediately.
  tracker.observe({ renewAfterSeconds: 60 });
  assert.equal(tracker.value(), null);
  assert.equal(tracker.observation(), null);
  tracker.observe({ quotaRemainingPercent: 70,
    renewAfterSeconds: 60 });
  tracker.observe({ quotaRemainingPercent: null,
    renewAfterSeconds: 60 });
  assert.equal(tracker.value(), null);
  tracker.observe({ quotaRemainingPercent: 70,
    renewAfterSeconds: 60 });
  tracker.observe({ quotaRemainingPercent: "high",
    renewAfterSeconds: 60 });
  assert.equal(tracker.value(), null);
  // Failed observation clears too.
  tracker.observe({ quotaRemainingPercent: 70,
    renewAfterSeconds: 60 });
  tracker.clear();
  assert.equal(tracker.value(), null);
});

test("finding6: quota freshness, future skew and zero", () => {
  const clock = makeClock();
  const tracker = createQuotaTracker({ now: clock.now });
  tracker.observe({ quotaRemainingPercent: 80,
    renewAfterSeconds: 60 });
  clock.advance(89_000); // within cadence + grace
  assert.equal(tracker.value(), 80);
  clock.advance(2_000); // stale, never carried
  assert.equal(tracker.value(), null);
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    "quota_stale");
  // Future-dated beyond skew: invalid, clears.
  tracker.observe({ quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now() + 60_000,
    renewAfterSeconds: 60 });
  assert.equal(tracker.value(), null);
  // Old timestamp: age counts from observed time.
  tracker.observe({ quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now() - 200_000,
    renewAfterSeconds: 60 });
  assert.equal(tracker.value(), null);
  assert.equal(quotaBlockerFor(
    { percent: 0, observedAtMs: clock.now(),
      validUntilMs: clock.now() + 60_000 }, clock.now()),
    "quota_exhausted");
  assert.equal(quotaBlockerFor(null, clock.now()), "quota_unknown");
  assert.equal(quotaBlockerFor(
    { percent: 101, observedAtMs: clock.now() }, clock.now()),
    "quota_unknown");
});

test("finding6: final gate refuses unknown/stale/zero quota", async () => {
  const clock = makeClock();
  const tracker = createQuotaTracker({ now: clock.now });
  const binding = { active: true, registrationId: "reg-1",
    registrationGeneration: 3, sessionGeneration: 7,
    recipientId: "agent-1", homeRef: "home-a",
    homeIdentity: "home-1" };
  const authority = new OwnedPoolAuthority({
    getSupervisor: () => ({ status: () => ({ lease: {
      leaseId: "lease-1", epoch: 1, profile: "tk3",
      healthy: true, expiresAtMs: clock.now() + 600_000 } }) }),
    getBinding: () => binding,
    quotaProvider: () => tracker.observation(),
    now: clock.now });
  const gate = () => authority.checkLease({ leaseId: "lease-1",
    epoch: 1, homeIdentity: "home-1", registrationId: "reg-1" },
    "final_gate");
  // Unknown before any observation.
  assert.equal(gate().code, "quota_unknown");
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    profileStatus: "available", quotaRemainingPercent: 80,
    renewAfterSeconds: 60 });
  const ok = gate();
  assert.equal(ok.ok, true);
  // Validity capped by quota freshness.
  assert.ok(ok.validUntilMs <= clock.now() + 90_000);
  // Missing quota: final gate refuses at once.
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    quotaRemainingPercent: null, renewAfterSeconds: 60 });
  assert.equal(gate().code, "quota_unknown");
  const denied = await authority.check({
    registrationId: "reg-1", registrationGeneration: 3,
    sessionGeneration: 7, recipientId: "agent-1",
    homeRef: "home-a", expectedOwnership: "owned",
    expectedLeaseScope: "session_processing",
    expectedPoolLeaseRef: "lease-1", expectedFencingEpoch: 1 });
  assert.equal(denied.kind, "denied");
  assert.equal(denied.reasonCode, "quota_unknown");
  // Stale positive and zero refuse.
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    profileStatus: "available", quotaRemainingPercent: 80,
    renewAfterSeconds: 60 });
  clock.advance(91_000);
  assert.equal(gate().code, "quota_stale");
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    profileStatus: "available", quotaRemainingPercent: 0,
    renewAfterSeconds: 60 });
  assert.equal(gate().code, "quota_exhausted");
  assert.equal(authority.readiness({ registrationId: "reg-1",
    homeIdentity: "home-1" }).code, "quota_exhausted");
  assert.equal(authority.snapshot()[0].quotaFresh, false);
});

test("finding6: lease claim gate rejects stale observation", async () => {
  const clock = makeClock();
  const client = {
    acquire: async () => grantFor(clock),
    activate: async () => ({ ok: true, leaseId: "lease-1" }),
    renew: async () => grantFor(clock),
    release: async (args) => ({ ok: true, leaseId: args.leaseId }),
  };
  const lease = leaseWith(client, clock);
  await lease.acquire(BINDING);
  await lease.activate({ registrationId: "reg-1",
    sessionGeneration: 7, registrationGeneration: 11 });
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now(),
    quotaValidUntilMs: clock.now() + 60_000 }), null);
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now() - 200_000,
    quotaValidUntilMs: clock.now() - 1 }), "quota_stale");
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now() + 60_000 }), "quota_unknown");
  assert.equal(lease.claimBlocker({ quotaRemainingPercent: null }),
    "quota_unknown");
});


test("integration: refresh + profile status is the real quota contract", async () => {
  const { calls, fetchImpl } = fetchStub(async (url) => {
    if (url.endsWith("/api/v1/refresh")) return jsonRes({ ok: true });
    if (url.endsWith("/api/v1/profiles/tk7")) {
      return jsonRes({ profile: "tk7", status: "in_use",
        leaseId: "lease-9", leasePhase: "active", stale: false,
        lastProbeAt: new Date().toISOString(), rateLimits: [{
          primary: { windowDurationMins: 300, usedPercent: 20 },
          secondary: { windowDurationMins: 10080,
            usedPercent: 10 } }] });
    }
    return jsonRes({ ok: true });
  });
  const client = createPoolLeaseClient({
    cfg: poolCfg(POOL), fetchImpl,
    resolveCredential: () => "pool-secret" });
  await client.refresh();
  assert.equal(calls[0].url, "http://127.0.0.1:9999/api/v1/refresh");
  assert.equal(calls[0].options.method, "POST");
  const mine = await client.profile("tk7", { leaseId: "lease-9" });
  assert.equal(calls[1].options.method, "GET");
  assert.equal(mine.status, "available");
  assert.equal(mine.profile, "tk7");
  assert.equal(mine.observationValid, true);
  assert.equal(mine.quotaObservationValid, true);
  // Percent derives from the windows: min(80, 90) remaining.
  assert.equal(mine.quotaRemainingPercent, 80);
  const other = await client.profile("tk7", { leaseId: "lease-x" });
  assert.equal(other.status, "unknown");
  const anon = await client.profile("tk7");
  assert.equal(anon.status, "unknown");
  await assert.rejects(client.profile("tk-sim"),
    (e) => e.code === "invalid_profile");

  for (const status of ["available", "quota_exhausted",
    "auth_required", "disabled"]) {
    const stub = fetchStub(async () => jsonRes(
      { profile: { profile: "tk7", status } }));
    const c = createPoolLeaseClient({ cfg: poolCfg(POOL),
      fetchImpl: stub.fetchImpl,
      resolveCredential: () => "pool-secret" });
    const got = await c.profile("tk7", { leaseId: "lease-9" });
    // Bare available does not prove our lease; exhausted/
    // auth block by name; anything else is unknown.
    assert.equal(got.status,
      status === "available" || status === "disabled"
        ? "unknown" : status);
  }
});

test("integration: status primary, percent additional, freshness holds", () => {
  const clock = makeClock();
  const tracker = createQuotaTracker({ now: clock.now });
  tracker.observe({ profileStatus: "available",
    quotaRemainingPercent: null, renewAfterSeconds: 60 });
  assert.equal(tracker.observation().percent, null);
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    null);
  assert.equal(tracker.value(), null);
  tracker.observe({ profileStatus: "available",
    quotaRemainingPercent: 0, renewAfterSeconds: 60 });
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    "quota_exhausted");
  tracker.observe({ profileStatus: "available",
    quotaRemainingPercent: "high", renewAfterSeconds: 60 });
  assert.equal(tracker.observation(), null);
  for (const [status, code] of [
    ["quota_exhausted", "quota_exhausted"],
    ["auth_required", "auth_required"],
    ["unknown", "quota_unknown"],
    ["disabled", "quota_unknown"],
  ]) {
    tracker.observe({ profileStatus: status,
      quotaRemainingPercent: 80, renewAfterSeconds: 60 });
    assert.equal(
      quotaBlockerFor(tracker.observation(), clock.now()), code);
  }
  tracker.observe({ profileStatus: "available",
    renewAfterSeconds: 60 });
  clock.advance(91_000);
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    "quota_stale");
});

test("integration: observation wrapper inspects after acquire/renew", async () => {
  const clock = makeClock();
  const seen = [];
  let profileStatus = "available";
  let inspectFails = false;
  const base = {
    acquire: async () => ({ ok: true, leaseId: "lease-1",
      token: "t", profile: "tk3", launcherProfile: 3,
      expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
      quotaRemainingPercent: null }),
    activate: async (a) => ({ ok: true, leaseId: a.leaseId }),
    renew: async (a) => {
      if (profileStatus === "quota_exhausted") {
        const e = new Error("quota_exhausted");
        e.code = "quota_exhausted";
        throw e;
      }
      return { ok: true, leaseId: a.leaseId, profile: "tk3",
        expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
        quotaRemainingPercent: null };
    },
    quiesce: async (a) => ({ ok: true, leaseId: a.leaseId }),
    release: async (a) => ({ ok: true, leaseId: a.leaseId }),
    refresh: async () => { seen.push("refresh"); return { ok: true }; },
    profile: async (profile, { leaseId }) => {
      seen.push(["profile", profile, leaseId]);
      if (inspectFails) throw new Error("pool_unreachable");
      return { ok: true, profile, requestedProfile: profile,
        status: profileStatus, rawStatus: profileStatus, leaseId,
        leasePhase: "active", stale: false,
        lastProbeAtMs: clock.now(), quotaRemainingPercent: 80,
        quotaObservedAtMs: clock.now(), observationValid: true,
        quotaObservationValid: true, rateLimits: {
          primary: { windowDurationMins: 300, usedPercent: 20,
            remainingPercent: 80 },
          secondary: { windowDurationMins: 10080, usedPercent: 10,
            remainingPercent: 90 } } };
    },
  };
  const { tracker, leaseClient } = createQuotaObservation(
    { baseLeaseClient: base, now: clock.now });
  await leaseClient.acquire({});
  assert.deepEqual(seen,
    ["refresh", ["profile", "tk3", "lease-1"]]);
  assert.equal(tracker.observation().status, "available");
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    null);
  inspectFails = true;
  await leaseClient.renew({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(tracker.observation(), null);
  inspectFails = false;
  profileStatus = "auth_required";
  await leaseClient.renew({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    "auth_required");
  profileStatus = "quota_exhausted";
  await assert.rejects(
    leaseClient.renew({ leaseId: "lease-1", profile: "tk3" }),
    (e) => e.code === "quota_exhausted");
  assert.equal(quotaBlockerFor(tracker.observation(), clock.now()),
    "quota_exhausted");
});

test("integration: final gate admits available status, no percent", async () => {
  const clock = makeClock();
  const tracker = createQuotaTracker({ now: clock.now });
  const binding = { active: true, registrationId: "reg-1",
    registrationGeneration: 3, sessionGeneration: 7,
    recipientId: "agent-1", homeRef: "home-a",
    homeIdentity: "home-1" };
  const authority = new OwnedPoolAuthority({
    getSupervisor: () => ({ status: () => ({ lease: {
      leaseId: "lease-1", epoch: 1, profile: "tk3",
      healthy: true, expiresAtMs: clock.now() + 600_000 } }) }),
    getBinding: () => binding,
    quotaProvider: () => tracker.observation(),
    now: clock.now });
  const gate = () => authority.checkLease({ leaseId: "lease-1",
    epoch: 1, homeIdentity: "home-1", registrationId: "reg-1" },
    "final_gate");
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    profileStatus: "available",
    quotaRemainingPercent: null, renewAfterSeconds: 60 });
  assert.equal(gate().ok, true);
  assert.equal(authority.snapshot()[0].profileStatus, "available");
  assert.equal(authority.snapshot()[0].quotaRemainingPercent, null);
  assert.equal(authority.snapshot()[0].leased, true);
  tracker.observe({ leaseId: "lease-1", profile: "tk3",
    profileStatus: "auth_required",
    renewAfterSeconds: 60 });
  assert.equal(gate().code, "auth_required");
  assert.equal(authority.readiness({ registrationId: "reg-1",
    homeIdentity: "home-1" }).code, "auth_required");
});
