// PR #133 review round 3, findings 1-2: actual-shaped Pool
// profile source facts (stale / lastProbeAt / rateLimits
// primary 300m + secondary 10080m usedPercent) through the
// REAL wire client, quota observation wrapper, claim check
// and final gate; and rejected-lease recovery in both
// directions through createPoolLeaseClient (never a mocked
// profile()). Simulated Pool only; no real endpoint,
// credential or profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPoolLeaseClient }
  from "../../src/owned-runtime/pool-lease-client.mjs";
import {
  OwnedPoolAuthority, quotaBlockerFor,
} from "../../src/owned-runtime/pool-authority.mjs";
import { createQuotaObservation }
  from "../../src/owned-runtime/quota-observation.mjs";
import { attemptRejectedLeaseSettlement }
  from "../../src/runtime/supervisor-recovery.mjs";
import { makeClock } from "../runtime/harness.mjs";

const POOL = { endpoint: "http://127.0.0.1:9999/",
  credentialRef: { kind: "env", name: "POOL_TOKEN" },
  timeoutMs: 5000 };
const cfg = { ownedRuntime: { pool: POOL } };
const jsonRes = (body) => ({ ok: true, status: 200,
  json: async () => body });
const WINDOWS = {
  primary: { windowMinutes: 300, usedPercent: 20 },
  secondary: { windowMinutes: 10080, usedPercent: 10 },
};

/** Real wire client over a mutable simulated Pool record. */
function wirePool(clock, record) {
  const state = { record };
  const client = createPoolLeaseClient({ cfg,
    fetchImpl: async (url) => {
      if (url.endsWith("/api/v1/refresh")) {
        return jsonRes({ ok: true });
      }
      if (url.includes("/api/v1/profiles/")) {
        return jsonRes(state.record);
      }
      if (url.endsWith("/api/v1/leases/acquire")) {
        return jsonRes({ lease: { leaseId: "lease-owned",
          leaseToken: "sim-token", profile: "tk3",
          launcherProfile: 3, renewAfterSeconds: 60,
          expiresAt: new Date(clock.now() + 600_000)
            .toISOString() } });
      }
      return jsonRes({ ok: true });
    },
    resolveCredential: () => "pool-secret",
    now: clock.now });
  return { client, state };
}

const freshRecord = (clock, over = {}) => ({
  profile: "tk3", status: "in_use", leaseId: "lease-owned",
  leasePhase: "active", stale: false,
  lastProbeAt: new Date(clock.now()).toISOString(),
  rateLimits: structuredClone(WINDOWS), ...over });

function authorityFor(clock, tracker) {
  const binding = { active: true, registrationId: "reg-1",
    registrationGeneration: 3, sessionGeneration: 7,
    recipientId: "agent-1", homeRef: "home-a",
    homeIdentity: "home-1" };
  return new OwnedPoolAuthority({
    getSupervisor: () => ({ status: () => ({ lease: {
      leaseId: "lease-owned", epoch: 1, profile: "tk3",
      healthy: true, expiresAtMs: clock.now() + 600_000 } }) }),
    getBinding: () => binding,
    quotaProvider: () => tracker.observation(),
    now: clock.now });
}
const CLAIM = { registrationId: "reg-1",
  registrationGeneration: 3, sessionGeneration: 7,
  recipientId: "agent-1", homeRef: "home-a",
  expectedOwnership: "owned",
  expectedLeaseScope: "session_processing",
  expectedPoolLeaseRef: "lease-owned", expectedFencingEpoch: 1 };
const GATE = { leaseId: "lease-owned", epoch: 1,
  homeIdentity: "home-1", registrationId: "reg-1" };

/** Acquire through wire client + wrapper; return surfaces. */
async function acquireObserved(clock, record) {
  const { client } = wirePool(clock, record);
  const { tracker, leaseClient } = createQuotaObservation(
    { baseLeaseClient: client, now: clock.now });
  await leaseClient.acquire({});
  return { client, tracker, authority: authorityFor(clock, tracker) };
}

test("F1: fresh source facts admit claim and final gate", async () => {
  const clock = makeClock();
  const { tracker, authority } = await acquireObserved(
    clock, freshRecord(clock));
  const obs = tracker.observation();
  assert.equal(obs.status, "available");
  assert.equal(obs.sourceChecked, true);
  assert.equal(obs.stale, false);
  assert.equal(obs.observedAtMs, clock.now());
  assert.equal(obs.lastProbeAtMs, clock.now());
  // Min remaining across windows: min(80, 90).
  assert.equal(obs.percent, 80);
  assert.equal(quotaBlockerFor(obs, clock.now(),
    { leaseId: "lease-owned", profile: "tk3" }), null);
  assert.equal((await authority.check(CLAIM)).kind, "ok");
  assert.equal(authority.checkLease(GATE, "final_gate").ok, true);
  assert.equal(authority.snapshot()[0].quotaFresh, true);
});

test("F1: stale/old/future/missing source never admits", async () => {
  const clock = makeClock();
  const cases = [
    // The reviewer's probe: stale + year-2000 probe + both
    // windows exhausted on our exact lease.
    ["reviewer probe", freshRecord(clock, { stale: true,
      lastProbeAt: "2000-01-01T00:00:00.000Z",
      rateLimits: {
        primary: { windowMinutes: 300, usedPercent: 100 },
        secondary: { windowMinutes: 10080, usedPercent: 100 },
      } })],
    ["stale flag", freshRecord(clock, { stale: true })],
    ["old probe", freshRecord(clock, {
      lastProbeAt: new Date(clock.now() - 3_600_000)
        .toISOString() })],
    ["future probe", freshRecord(clock, {
      lastProbeAt: new Date(clock.now() + 3_600_000)
        .toISOString() })],
    ["missing probe", freshRecord(clock,
      { lastProbeAt: undefined })],
    ["missing stale", freshRecord(clock, { stale: undefined })],
    ["missing windows", freshRecord(clock,
      { rateLimits: undefined })],
    ["missing secondary", freshRecord(clock, { rateLimits: {
      primary: { windowMinutes: 300, usedPercent: 20 } } })],
    ["wrong window", freshRecord(clock, { rateLimits: {
      primary: { windowMinutes: 60, usedPercent: 20 },
      secondary: { windowMinutes: 10080, usedPercent: 10 },
    } })],
    ["malformed usedPercent", freshRecord(clock, {
      rateLimits: {
        primary: { windowMinutes: 300, usedPercent: "high" },
        secondary: { windowMinutes: 10080, usedPercent: 10 },
      } })],
    ["lease mismatch", freshRecord(clock,
      { leaseId: "lease-other" })],
    ["profile mismatch", freshRecord(clock, { profile: "tk9" })],
    ["no phase", freshRecord(clock, { leasePhase: null })],
  ];
  for (const [name, record] of cases) {
    const { tracker, authority } = await acquireObserved(
      clock, record);
    const obs = tracker.observation();
    assert.notEqual(obs?.status, "available", name);
    assert.notEqual(quotaBlockerFor(obs, clock.now(),
      { leaseId: "lease-owned", profile: "tk3" }), null, name);
    assert.equal((await authority.check(CLAIM)).kind,
      "denied", name);
    assert.equal(authority.checkLease(GATE, "final_gate").ok,
      false, name);
    assert.equal(authority.snapshot()[0].quotaFresh,
      false, name);
  }
});

test("F1: each exhausted window blocks by name at both gates",
  async () => {
    const clock = makeClock();
    for (const exhausted of ["primary", "secondary"]) {
      const rateLimits = structuredClone(WINDOWS);
      rateLimits[exhausted].usedPercent = 100;
      const { tracker, authority } = await acquireObserved(
        clock, freshRecord(clock, { rateLimits }));
      assert.equal(tracker.observation().status,
        "quota_exhausted", exhausted);
      assert.equal(tracker.observation().percent, 0, exhausted);
      assert.equal(quotaBlockerFor(tracker.observation(),
        clock.now(), { leaseId: "lease-owned", profile: "tk3" }),
        "quota_exhausted", exhausted);
      assert.equal((await authority.check(CLAIM)).reasonCode,
        "quota_exhausted", exhausted);
      assert.equal(authority.checkLease(GATE, "final_gate").code,
        "quota_exhausted", exhausted);
    }
  });

test("F1: fetch time never freshens an old probe", async () => {
  const clock = makeClock();
  // Probe 80s old, renew cadence 60s + 30s grace: validity
  // ends 10s after fetch, counted from the probe — a fresh
  // fetch/refresh does not restart the window.
  const { tracker, authority } = await acquireObserved(clock,
    freshRecord(clock, {
      lastProbeAt: new Date(clock.now() - 80_000).toISOString(),
    }));
  const obs = tracker.observation();
  assert.equal(obs.observedAtMs, clock.now() - 80_000);
  assert.equal(obs.validUntilMs, clock.now() + 10_000);
  assert.equal(authority.checkLease(GATE, "final_gate").ok, true);
  clock.advance(10_001);
  assert.equal(authority.checkLease(GATE, "final_gate").code,
    "quota_stale");
  assert.equal((await authority.check(CLAIM)).kind, "denied");
});

test("F2: recovery through real client, both directions",
  async () => {
    const clock = makeClock();
    const prior = { child: null, settlement: {
      rejectedLease: { leaseId: "live-rejected-lease",
        profile: "tk3" } } };
    const settle = async (record) => {
      const { client } = wirePool(clock, record);
      return attemptRejectedLeaseSettlement(
        { leaseClient: client, now: clock.now }, prior);
    };
    // Reviewer's false-settlement probe: another profile,
    // another lease, stale — never proof.
    assert.equal(await settle({ profile: "tk9",
      status: "in_use", leaseId: "lease-other",
      leasePhase: "active", stale: true }), false);
    // Wrong profile even when fresh and complete.
    assert.equal(await settle(freshRecord(clock,
      { profile: "tk9", leaseId: "lease-other" })), false);
    // Exact profile but stale-marked no-lease: no proof.
    assert.equal(await settle(freshRecord(clock,
      { status: "available", leaseId: null, leasePhase: null,
        stale: true })), false);
    // Exact profile, unknown raw status, other lease: no.
    assert.equal(await settle(freshRecord(clock,
      { status: "disabled", leaseId: "lease-other" })), false);
    // Our rejected lease still named: no.
    assert.equal(await settle(freshRecord(clock,
      { leaseId: "live-rejected-lease" })), false);
    // Ancient probe time on an otherwise exact record: no.
    assert.equal(await settle(freshRecord(clock,
      { status: "available", leaseId: null, leasePhase: null,
        lastProbeAt: "2000-01-01T00:00:00.000Z" })), false);
    // Genuine release: exact fresh available, no lease.
    assert.equal(await settle(freshRecord(clock,
      { status: "available", leaseId: null,
        leasePhase: null })), true);
    // Bare exact no-lease record (no probe facts) also
    // settles: missing quota facts block quota, not the
    // factual absence Pool currently names.
    assert.equal(await settle({ profile: "tk3",
      status: "available", leaseId: null,
      leasePhase: null }), true);
    // A different lease now holds the exact profile: ours
    // is gone.
    assert.equal(await settle(freshRecord(clock,
      { leaseId: "lease-other" })), true);
  });

test("F2: profile() preserves observed identity and validity",
  async () => {
    const clock = makeClock();
    const { client } = wirePool(clock, { profile: "tk9",
      status: "in_use", leaseId: "lease-other",
      leasePhase: "active", stale: true,
      lastProbeAt: "2000-01-01T00:00:00.000Z",
      rateLimits: structuredClone(WINDOWS) });
    const got = await client.profile("tk3",
      { leaseId: "live-rejected-lease" });
    assert.equal(got.profile, "tk9"); // observed, not requested
    assert.equal(got.requestedProfile, "tk3");
    assert.equal(got.status, "unknown");
    assert.equal(got.rawStatus, "in_use");
    assert.equal(got.leaseId, "lease-other");
    assert.equal(got.stale, true);
    assert.equal(got.observationValid, false);
    assert.equal(got.quotaObservationValid, false);

    const { client: client2 } = wirePool(clock,
      freshRecord(clock, { status: "available", leaseId: null,
        leasePhase: null }));
    const free = await client2.profile("tk3",
      { leaseId: "live-rejected-lease" });
    // Availability-for-claim is unknown (expected lease does
    // not hold it); factual evidence reaches recovery intact.
    assert.equal(free.status, "unknown");
    assert.equal(free.rawStatus, "available");
    assert.equal(free.leaseId, null);
    assert.equal(free.observationValid, true);
    assert.equal(free.quotaObservationValid, true);
  });
