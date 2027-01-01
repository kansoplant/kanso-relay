// Slice A (Codex review round 2 findings 1-3): quota
// stale/unknown/exhausted/auth never becomes available, lease
// identity checked on renew/activate, strict tkN/launcher
// pair, profile->home mapping fail-closed pre-spawn, and
// durable rejected-lease recovery after a crash. Simulated
// Pool only; no real endpoint, credential or profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPoolLeaseClient }
  from "../../src/owned-runtime/pool-lease-client.mjs";
import { quotaBlockerFor }
  from "../../src/owned-runtime/pool-authority.mjs";
import { createQuotaObservation }
  from "../../src/owned-runtime/quota-observation.mjs";
import {
  validateOwnedRuntimeConfig, requestedFromOwnedConfig,
} from "../../src/owned-runtime/config.mjs";
import { LeaseOwnership } from "../../src/runtime/lease.mjs";
import {
  makeClock, makeSupervisor, requested,
} from "../runtime/harness.mjs";

const POOL = { endpoint: "http://127.0.0.1:9999/",
  credentialRef: { kind: "env", name: "POOL_TOKEN" },
  timeoutMs: 5000 };
const cfg = { ownedRuntime: { pool: POOL } };
const jsonRes = (body) => ({ ok: true, status: 200,
  json: async () => body });
function clientReturning(handler) {
  const calls = [];
  const client = createPoolLeaseClient({ cfg,
    fetchImpl: async (url, options) => {
      calls.push(url);
      return handler(url, options);
    },
    resolveCredential: () => "pool-secret",
    now: () => 1_700_000_000_000 });
  return { client, calls };
}

test("A1: profile inspect never invents available", async () => {
  const cases = [
    // [record, expected] with leaseId lease-9 expected.
    [{ profile: "tk7", status: "available" }, "unknown"],
    [{ profile: "tk7", status: "available",
       leaseId: "lease-other", leasePhase: "active" }, "unknown"],
    [{ profile: "tk7", status: "available",
       leaseId: "lease-9" }, "unknown"], // no phase
    [{ profile: "tk8", status: "in_use",
       leaseId: "lease-9", leasePhase: "active" }, "unknown"],
    [{ profile: "tk7", status: "in_use",
       leaseId: "lease-9", leasePhase: "released" }, "unknown"],
    [{ profile: "tk7", status: "quota_exhausted",
       leaseId: "lease-9", leasePhase: "active" },
     "quota_exhausted"],
    [{ profile: "tk7", status: "auth_required" },
     "auth_required"],
    [{ profile: "tk7", status: "in_use",
       leaseId: "lease-9", leasePhase: "reserved",
       stale: false,
       lastProbeAt: new Date(1_700_000_000_000).toISOString(),
       rateLimits: [{
         primary: { windowDurationMins: 300, usedPercent: 20 },
         secondary: { windowDurationMins: 10080,
           usedPercent: 10 },
       }] },
     "available"],
  ];
  for (const [record, expected] of cases) {
    const { client } = clientReturning(async () => jsonRes(record));
    const got = await client.profile("tk7", { leaseId: "lease-9" });
    assert.equal(got.status, expected, JSON.stringify(record));
  }
});

test("A1: stale/unknown/exhausted quota blockers, no synthesis", () => {
  const now = 1_000_000;
  const bound = { leaseId: "lease-1", profile: "tk3" };
  const obs = (over = {}) => ({ status: "available",
    percent: 80, observedAtMs: now, validUntilMs: now + 90_000,
    ...bound, ...over });
  assert.equal(quotaBlockerFor(obs(), now, bound), null);
  assert.equal(quotaBlockerFor(80, now, bound), "quota_unknown");
  assert.equal(quotaBlockerFor(obs({ leaseId: "lease-2" }),
    now, bound), "quota_unknown");
  assert.equal(quotaBlockerFor(obs({ profile: "tk4" }),
    now, bound), "quota_unknown");
  assert.equal(quotaBlockerFor(
    obs({ observedAtMs: now - 200_000,
      validUntilMs: now - 1 }), now, bound), "quota_stale");
  // Far-future validity does not freshen an old reading.
  assert.equal(quotaBlockerFor(
    obs({ observedAtMs: now - 200_000,
      validUntilMs: now + 86_400_000 }), now, bound),
    "quota_unknown");
  assert.equal(quotaBlockerFor(
    obs({ status: "quota_exhausted" }), now, bound),
    "quota_exhausted");
  assert.equal(quotaBlockerFor(
    obs({ status: "auth_required" }), now, bound),
    "auth_required");
  assert.equal(quotaBlockerFor(
    obs({ status: "unknown" }), now, bound), "quota_unknown");
  assert.equal(quotaBlockerFor(
    obs({ validUntilMs: undefined }), now, bound),
    "quota_unknown");
});

test("A1: renew/activate identity mismatch refuses", async () => {
  const renewBad = clientReturning(async () => jsonRes({
    lease: { leaseId: "lease-other", profile: "tk3",
      renewAfterSeconds: 30,
      expiresAt: new Date(1_700_000_240_000).toISOString() } }));
  await assert.rejects(renewBad.client.renew(
    { leaseId: "lease-9", token: "t", profile: "tk3" }),
    (e) => e.code === "lease_id_mismatch");
  const renewProfileBad = clientReturning(async () => jsonRes({
    lease: { leaseId: "lease-9", profile: "tk4",
      renewAfterSeconds: 30,
      expiresAt: new Date(1_700_000_240_000).toISOString() } }));
  await assert.rejects(renewProfileBad.client.renew(
    { leaseId: "lease-9", token: "t", profile: "tk3" }),
    (e) => e.code === "profile_mismatch");
  const activateBad = clientReturning(async () => jsonRes({
    lease: { leaseId: "lease-9", profile: "tk4" } }));
  await assert.rejects(activateBad.client.activate(
    { leaseId: "lease-9", token: "t", profile: "tk3",
      launchId: "l1" }),
    (e) => e.code === "profile_mismatch");
  const exhausted = clientReturning(async () => jsonRes({
    lease: { leaseId: "lease-9", profile: "tk3",
      status: "quota_exhausted", renewAfterSeconds: 30,
      expiresAt: new Date(1_700_000_240_000).toISOString() } }));
  await assert.rejects(exhausted.client.renew(
    { leaseId: "lease-9", token: "t", profile: "tk3" }),
    (e) => e.code === "quota_exhausted");
  // Absent identity is returned absent, never synthesized.
  const bare = clientReturning(async () => jsonRes({
    lease: { renewAfterSeconds: 30,
      expiresAt: new Date(1_700_000_240_000).toISOString() } }));
  const renewed = await bare.client.renew(
    { leaseId: "lease-9", token: "t", profile: "tk3" });
  assert.equal(renewed.leaseId, null);
  assert.equal(renewed.profile, null);
});

test("A1: wrapper clears on mismatched grant/inspect, old percent", async () => {
  const clock = makeClock();
  const source = { stale: false,
    lastProbeAtMs: clock.now(),
    rateLimits: {
      primary: { windowDurationMins: 300, usedPercent: 20,
        remainingPercent: 80 },
      secondary: { windowDurationMins: 10080, usedPercent: 10,
        remainingPercent: 90 } },
    quotaRemainingPercent: 80,
    quotaObservedAtMs: clock.now(),
    observationValid: true, quotaObservationValid: true };
  let inspected = { ok: true, profile: "tk3",
    requestedProfile: "tk3", rawStatus: "available",
    status: "available", leaseId: "lease-1",
    leasePhase: "active", ...source };
  const base = {
    acquire: async () => ({ ok: true, leaseId: "lease-1",
      token: "t", profile: "tk3", launcherProfile: 3,
      expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
      quotaRemainingPercent: null }),
    activate: async (a) => ({ ok: true, leaseId: a.leaseId,
      profile: a.profile }),
    renew: async (a) => ({ ok: true, leaseId: a.leaseId,
      profile: a.profile, launcherProfile: 3,
      expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
      quotaRemainingPercent: null }),
    quiesce: async (a) => ({ ok: true, leaseId: a.leaseId }),
    release: async (a) => ({ ok: true, leaseId: a.leaseId }),
    refresh: async () => ({ ok: true }),
    profile: async () => inspected,
  };
  const { tracker, leaseClient } = createQuotaObservation(
    { baseLeaseClient: base, now: clock.now });
  await leaseClient.acquire({});
  assert.equal(tracker.observation().status, "available");
  assert.equal(tracker.observation().leaseId, "lease-1");
  // Inspect naming another lease: unknown, not available.
  inspected = { ...inspected, leaseId: "lease-other" };
  await leaseClient.renew({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(tracker.observation().status, "unknown");
  // Old probe time stays old; fetch time never freshens it.
  inspected = { ok: true, profile: "tk3",
    requestedProfile: "tk3", rawStatus: "available",
    status: "available", leaseId: "lease-1",
    leasePhase: "active", ...source,
    lastProbeAtMs: clock.now() - 300_000,
    quotaObservedAtMs: clock.now() - 300_000 };
  await leaseClient.renew({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(quotaBlockerFor(tracker.observation(),
    clock.now(), { leaseId: "lease-1", profile: "tk3" }),
    "quota_stale");
  // Release clears the bound observation.
  inspected = { ok: true, profile: "tk3",
    requestedProfile: "tk3", rawStatus: "available",
    status: "available", leaseId: "lease-1",
    leasePhase: "active", ...source };
  await leaseClient.renew({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(tracker.observation().status, "available");
  await leaseClient.release({ leaseId: "lease-1", profile: "tk3" });
  assert.equal(tracker.observation(), null);
});

test("A2: malformed profile/launcher pairs settled, never held", async () => {
  const clock = makeClock();
  for (const [profile, launcherProfile] of [
    ["tk-sim", 3], ["tk03", 3], ["tk3 ", 3], ["TK3", 3],
    ["tk3", 4], ["tk3", "3"], ["tk3", null], ["tk3", 3.5],
    [null, null], ["tk0", 0],
  ]) {
    const releases = [];
    const client = {
      acquire: async () => ({ ok: true, leaseId: "lease-1",
        token: "t", profile, launcherProfile,
        expiresAtMs: clock.now() + 600_000,
        renewAfterSeconds: 60 }),
      activate: async (a) => ({ ok: true, leaseId: a.leaseId }),
      renew: async (a) => ({ ok: true, leaseId: a.leaseId }),
      release: async (a) => {
        releases.push(a);
        return { ok: true, leaseId: a.leaseId };
      },
    };
    const lease = new LeaseOwnership({ client, now: clock.now,
      setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    await assert.rejects(lease.acquire({ agentId: "a",
      accountId: "acct", launchId: "l1", profileId: null,
      homeIdentity: "home-1" }),
      (e) => e.code === "lease_acquire_failed",
      `${profile}/${launcherProfile}`);
    assert.equal(releases.length, 1);
    assert.equal(lease.snapshot(), null);
  }
});

const homeEntry = (n) => ({ accountId: `acct-${n}`,
  homeIdentity: `home-hash-${n}`,
  accountHomeIdentity: `acct-home-${n}`, homeRef: `home-${n}`,
  homeBareName: `.codex-${n}`, codexHome: `/sim/homes/.codex-${n}` });

test("A2: launch uses mapped home of leased profile", async () => {
  const h = makeSupervisor({ lease: { onAcquire: async () => ({
    ok: true, leaseId: "lease-1", token: "sim-token",
    profile: "tk2", launcherProfile: 2,
    expiresAtMs: h.clock.now() + 600_000,
    renewAfterSeconds: 60 }) },
    quotaProvider: () => ({ status: "available", percent: 80,
      leaseId: "lease-1", profile: "tk2",
      observedAtMs: h.clock.now(),
      validUntilMs: h.clock.now() + 90_000 }) });
  const req = requested({ profileId: undefined,
    profileHomes: { tk1: homeEntry(1), tk2: homeEntry(2) } });
  delete req.profileId;
  await h.supervisor.launch(req);
  assert.equal(h.child.spec.codexHome, "/sim/homes/.codex-2");
  assert.equal(h.child.spec.env.CODEX_HOME, "/sim/homes/.codex-2");
  assert.equal(h.supervisor.record.lease.profileId, "tk2");
  assert.equal(h.supervisor.record.lease.homeIdentity,
    "home-hash-2");
  assert.equal(h.supervisor.claimBlocker(), null);
  await h.supervisor.retire();
});

test("A2: missing home mapping fails pre-spawn, lease settled", async () => {
  const h = makeSupervisor({ lease: { onAcquire: async () => ({
    ok: true, leaseId: "lease-9", token: "sim-token",
    profile: "tk9", launcherProfile: 9,
    expiresAtMs: h.clock.now() + 600_000,
    renewAfterSeconds: 60 }) } });
  const req = requested({ profileHomes: { tk1: homeEntry(1) } });
  delete req.profileId;
  await assert.rejects(h.supervisor.launch(req),
    (e) => e.code === "profile_home_unmapped");
  assert.equal(h.child.spec, undefined);
  assert.ok(h.leaseClient.calls.some(
    ([k, a]) => k === "release" && a.leaseId === "lease-9"));
  assert.equal(h.supervisor.record.state, "failed");
  assert.equal(h.supervisor.record.settlement.unresolved, false);
});

test("A2: config profileHomes strict; requested carries mapping", () => {
  const base = { version: 1, stateRoot: "/sim/state",
    nodeId: "123e4567-e89b-42d3-a456-426614174000",
    accountId: "acct", profileId: null, homeIdentity: "home",
    accountHomeIdentity: "acct-home", homeRef: "home-a",
    workspaceRef: "ws-a", homeBareName: ".codex-2",
    codexHome: "/sim/.codex-2", cwd: "/sim/work",
    executable: "/sim/codex", model: "model-a",
    allowedModels: ["model-a"],
    policy: { sandbox: "readOnly", approval: "on-request",
      networkAccess: false, mcpServers: [] },
    providerVersionPin: "1.2.3" };
  const good = validateOwnedRuntimeConfig({ ...base,
    profileHomes: { tk2: { accountId: "acct",
      homeIdentity: "home", accountHomeIdentity: "acct-home",
      homeRef: "home-a", homeBareName: ".codex-2",
      codexHome: "/sim/.codex-2" } } });
  const req = requestedFromOwnedConfig(
    { recipientAgentId: "agent-1", ownedRuntime: good });
  assert.equal(req.profileHomes.tk2.codexHome, "/sim/.codex-2");
  for (const bad of [
    { "tk-sim": homeEntry(1) },
    { tk1: { ...homeEntry(1), extra: true } },
    { tk1: homeEntry(1), tk2: homeEntry(1) }, // shared home
    { tk1: { ...homeEntry(1), codexHome: "relative" } },
    {},
  ]) {
    assert.throws(() => validateOwnedRuntimeConfig(
      { ...base, profileHomes: bad }),
      /owned_runtime_config_invalid|relay_config_unknown_field/);
  }
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, profileId: "tk-sim" }),
    /owned_runtime_config_invalid/);
});

test("A3: rejected lease persisted; crash recovery reconciles", async () => {
  // Pool leases tk9 (unmapped), release refused: record must
  // persist the rejected lease, not a clean failed.
  const h = makeSupervisor({ lease: {
    onAcquire: async () => ({ ok: true, leaseId: "lease-9",
      token: "sim-token", profile: "tk9", launcherProfile: 9,
      expiresAtMs: h.clock.now() + 600_000,
      renewAfterSeconds: 60 }),
    onRelease: async () => ({ ok: false }) } });
  const req = requested({ profileHomes: { tk1: homeEntry(1) } });
  delete req.profileId;
  await assert.rejects(h.supervisor.launch(req),
    (e) => e.code === "profile_home_unmapped");
  assert.equal(h.child.spec, undefined);
  assert.equal(h.supervisor.record.state, "unresolved");
  const rejected = h.supervisor.record.settlement.rejectedLease;
  assert.equal(rejected.leaseId, "lease-9");
  assert.equal(rejected.profile, "tk9");
  assert.equal(rejected.reason, "profile_home_unmapped");
  assert.equal(JSON.stringify(h.supervisor.record)
    .includes("sim-token"), false);

  // Crash + restart: lock recovered by the new supervisor;
  // Pool inspect proves lease-9 gone, so launch proceeds and
  // acquires a fresh lease only after reconciliation.
  h.registry.releaseLock();
  let acquires = 0;
  const next = makeSupervisor({ dir: h.dir, clock: h.clock,
    leaseClient: {
      acquire: async () => { acquires += 1; return {
        ok: true, leaseId: "lease-2", token: "sim-token-2",
        profile: "tk1", launcherProfile: 1,
        expiresAtMs: h.clock.now() + 600_000,
        renewAfterSeconds: 60 }; },
      activate: async (a) => ({ ok: true, leaseId: a.leaseId,
        profile: a.profile }),
      renew: async (a) => ({ ok: true, leaseId: a.leaseId,
        profile: a.profile, launcherProfile: 1,
        expiresAtMs: h.clock.now() + 600_000,
        renewAfterSeconds: 60 }),
      release: async (a) => ({ ok: true, leaseId: a.leaseId }),
      refresh: async () => ({ ok: true }),
      // Genuine release: availability status is unknown
      // (expected lease gone), factual evidence is exact.
      profile: async (profile, { leaseId }) => ({
        ok: true, profile, requestedProfile: profile,
        status: "unknown", rawStatus: "available",
        leaseId: null, leasePhase: null, stale: false,
        lastProbeAtMs: h.clock.now(), rateLimits: null,
        quotaRemainingPercent: null,
        observationValid: true, _for: leaseId }),
    } });
  await next.supervisor.launch(requested());
  assert.equal(acquires, 1);
  assert.equal(next.supervisor.record.state, "active");
  const priors = next.registry.listLaunches()
    .filter((l) => l.launchId !== next.supervisor.record.launchId);
  assert.equal(priors[0].state, "failed");
  assert.equal(priors[0].settlement.rejectedLease, null);
  assert.equal(priors[0].settlement.reconciled, true);
  await next.supervisor.retire();
});

test("A3: still-held rejected lease blocks new acquire", async () => {
  const h = makeSupervisor({ lease: {
    onAcquire: async () => ({ ok: true, leaseId: "lease-9",
      token: "sim-token", profile: "tk9", launcherProfile: 9,
      expiresAtMs: h.clock.now() + 600_000,
      renewAfterSeconds: 60 }),
    onRelease: async () => ({ ok: false }) } });
  const req = requested({ profileHomes: { tk1: homeEntry(1) } });
  delete req.profileId;
  await assert.rejects(h.supervisor.launch(req),
    (e) => e.code === "profile_home_unmapped");
  h.registry.releaseLock();
  let acquires = 0;
  const next = makeSupervisor({ dir: h.dir, clock: h.clock,
    leaseClient: {
      acquire: async () => { acquires += 1; throw new Error("x"); },
      activate: async (a) => ({ ok: true, leaseId: a.leaseId }),
      renew: async (a) => ({ ok: true, leaseId: a.leaseId }),
      release: async (a) => ({ ok: true, leaseId: a.leaseId }),
      refresh: async () => ({ ok: true }),
      // Pool still names our rejected lease: unproven.
      profile: async (profile, { leaseId }) => ({
        ok: true, profile, requestedProfile: profile,
        status: "available", rawStatus: "in_use",
        leaseId, leasePhase: "reserved", stale: false,
        lastProbeAtMs: h.clock.now(), rateLimits: null,
        quotaRemainingPercent: null,
        observationValid: true }),
    } });
  await assert.rejects(next.supervisor.launch(requested()),
    /runtime_prior_launch_unresolved/);
  assert.equal(acquires, 0);
});
