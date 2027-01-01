// PR #133 review round 3, findings 1-2, plus the next
// round's finding 1: actual-shaped Pool profile source
// facts (stale / lastProbeAt / rateLimits as an ARRAY of
// limit sets, primary windowDurationMins 300 + secondary
// windowDurationMins 10080, usedPercent) through the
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
// Pool's real rateLimits shape: an array of limit sets.
const WINDOWS = [{
  primary: { windowDurationMins: 300, usedPercent: 20 },
  secondary: { windowDurationMins: 10080, usedPercent: 10 },
}];
const limitSet = (primary, secondary) => [{ primary, secondary }];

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
  assert.deepEqual(obs.rateLimits, {
    primary: { windowDurationMins: 300, usedPercent: 20,
      remainingPercent: 80 },
    secondary: { windowDurationMins: 10080, usedPercent: 10,
      remainingPercent: 90 },
  });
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
      rateLimits: limitSet(
        { windowDurationMins: 300, usedPercent: 100 },
        { windowDurationMins: 10080, usedPercent: 100 }) })],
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
    ["missing secondary", freshRecord(clock, { rateLimits: [{
      primary: { windowDurationMins: 300, usedPercent: 20 } }] })],
    ["empty limit sets", freshRecord(clock,
      { rateLimits: [] })],
    // Explicit wrong windowDurationMins in the real shape:
    // never renamed/defaulted into the required windows.
    ["wrong primary duration", freshRecord(clock,
      { rateLimits: limitSet(
        { windowDurationMins: 60, usedPercent: 20 },
        { windowDurationMins: 10080, usedPercent: 10 }) })],
    ["wrong both durations", freshRecord(clock,
      { rateLimits: limitSet(
        { windowDurationMins: 60, usedPercent: 20 },
        { windowDurationMins: 60, usedPercent: 10 }) })],
    ["swapped durations", freshRecord(clock,
      { rateLimits: limitSet(
        { windowDurationMins: 10080, usedPercent: 20 },
        { windowDurationMins: 300, usedPercent: 10 }) })],
    ["missing duration", freshRecord(clock,
      { rateLimits: limitSet(
        { usedPercent: 20 },
        { windowDurationMins: 10080, usedPercent: 10 }) })],
    // The old invented shapes never admit, even carrying
    // the real duration field or the right durations: the
    // reviewer's object with windowDurationMins 60/60, an
    // object with correct durations, and a flat window list.
    ["old object shape, 60/60", freshRecord(clock,
      { rateLimits: {
        primary: { windowDurationMins: 60, usedPercent: 20 },
        secondary: { windowDurationMins: 60, usedPercent: 10 },
      } })],
    ["old object shape, correct durations",
      freshRecord(clock, { rateLimits: {
        primary: { windowDurationMins: 300, usedPercent: 20 },
        secondary: { windowDurationMins: 10080,
          usedPercent: 10 },
      } })],
    ["old flat window list", freshRecord(clock,
      { rateLimits: [
        { windowMinutes: 300, usedPercent: 20 },
        { windowMinutes: 10080, usedPercent: 10 },
      ] })],
    ["malformed usedPercent", freshRecord(clock,
      { rateLimits: limitSet(
        { windowDurationMins: 300, usedPercent: "high" },
        { windowDurationMins: 10080, usedPercent: 10 }) })],
    // A matching-duration window with malformed usedPercent
    // in a second set poisons, not skipped for the healthy
    // duplicate in the first set.
    ["malformed duplicate window", freshRecord(clock,
      { rateLimits: [...structuredClone(WINDOWS),
        { primary: { windowDurationMins: 300,
            usedPercent: "high" }, secondary: null }] })],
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
      rateLimits[0][exhausted].usedPercent = 100;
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

test("F1: required windows selected across any limit sets",
  async () => {
    const clock = makeClock();
    // Split across sets, with a non-matching set first: the
    // exact name+duration windows are found wherever Pool
    // reported them.
    const split = await acquireObserved(clock,
      freshRecord(clock, { rateLimits: [
        { primary: { windowDurationMins: 60, usedPercent: 0 },
          secondary: null },
        { primary: { windowDurationMins: 300, usedPercent: 20 },
          secondary: null },
        { primary: null,
          secondary: { windowDurationMins: 10080,
            usedPercent: 10 } },
      ] }));
    assert.equal(split.tracker.observation().status,
      "available");
    assert.equal(split.tracker.observation().percent, 80);
    assert.equal((await split.authority.check(CLAIM)).kind,
      "ok");
    assert.equal(
      split.authority.checkLease(GATE, "final_gate").ok, true);

    // Duplicate required windows: the most used observation
    // governs, so a second set's exhausted primary blocks
    // even though the first set is healthy.
    const dup = await acquireObserved(clock,
      freshRecord(clock, { rateLimits: [
        ...structuredClone(WINDOWS),
        { primary: { windowDurationMins: 300,
            usedPercent: 100 }, secondary: null },
      ] }));
    assert.equal(dup.tracker.observation().status,
      "quota_exhausted");
    assert.equal(dup.tracker.observation().percent, 0);
    assert.equal((await dup.authority.check(CLAIM)).reasonCode,
      "quota_exhausted");
    assert.equal(
      dup.authority.checkLease(GATE, "final_gate").code,
      "quota_exhausted");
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
