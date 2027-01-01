// Pool observe-only wire client against a fake HTTP server
// implementing the same wire schema: observe/check/fencing work,
// stale or mismatched leases fail closed, and no
// acquire/renew/release surface exists or is ever called.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  PoolObserveClient,
} from "../../src/launcher/pool-observe-client.mjs";
import { ENV, IDS, poolObservation } from "./fixtures.mjs";

async function fakePoolServer(t, handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const { status = 200, body } = handler(req);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return {
    calls,
    endpoint: `http://127.0.0.1:${server.address().port}`,
  };
}

function clientFor(endpoint, overrides = {}) {
  return new PoolObserveClient({
    endpoint,
    credentialRef: { kind: "env", name: "KANSO_POOL_TOKEN" },
    timeoutMs: 5000,
    maxObservationAgeMs: 30000,
    expected: {
      registrationId: IDS.registrationId,
      recipientId: IDS.recipientId,
      generation: 3,
      homeIdentity: "vol1:file42",
    },
    env: ENV,
    ...overrides,
  });
}

const checkRequest = {
  registrationId: IDS.registrationId,
  registrationGeneration: 3,
  sessionGeneration: 7,
  recipientId: IDS.recipientId,
  homeRef: "codex-home-a",
  purpose: "pre_intent",
  expectedOwnership: "external_owned",
  expectedLeaseScope: "inject_only",
  expectedPoolLeaseRef: null,
  expectedFencingEpoch: null,
};

test("observe + check + fencing over the wire, GET only", async (t) => {
  const { endpoint, calls } = await fakePoolServer(t, (req) => {
    assert.equal(req.headers.authorization, `Bearer ${ENV.KANSO_POOL_TOKEN}`);
    return { body: poolObservation() };
  });
  const client = clientFor(endpoint);
  const summary = await client.observe();
  assert.equal(summary.leaseState, "active");
  assert.equal(summary.stale, false);
  const ok = await client.check(checkRequest);
  assert.equal(ok.kind, "ok");
  assert.equal(ok.poolLeaseRef, "pool-lease-1");
  assert.equal(client.checkLease({
    leaseId: "pool-lease-1", epoch: 11,
    homeIdentity: "vol1:file42", registrationId: IDS.registrationId,
  }, "final_gate").ok, true);
  assert.equal(client.readiness({
    registrationId: IDS.registrationId, homeIdentity: "vol1:file42",
  }).ok, true);
  assert.equal(client.snapshot()[0].leased, true);
  assert.ok(calls.length >= 2);
  assert.ok(calls.every((c) => c.startsWith("GET /pool/observe")));
  // No mutation surface exists on the client at all.
  for (const m of ["acquire", "renew", "release", "transfer", "activate"]) {
    assert.equal(client[m], undefined, m);
  }
});

test("mismatched lease and stale quota fail closed", async (t) => {
  const wrong = poolObservation({ homeIdentity: "vol9:other" });
  const a = await fakePoolServer(t, () => ({ body: wrong }));
  await assert.rejects(clientFor(a.endpoint).observe(),
    (err) => err.code === "pool_lease_mismatch");
  const staleQuota = poolObservation();
  staleQuota.quota = { remainingPercent: 80, observedAtMs: 1, stale: true };
  const b = await fakePoolServer(t, () => ({ body: staleQuota }));
  await assert.rejects(clientFor(b.endpoint).observe(),
    (err) => err.code === "pool_quota_stale");
});

test("malformed wire response and HTTP failure fail closed", async (t) => {
  const a = await fakePoolServer(t, () => ({ body: { schemaVersion: 2 } }));
  await assert.rejects(clientFor(a.endpoint).observe(),
    (err) => err.code === "pool_response_invalid");
  const b = await fakePoolServer(t, () => ({ status: 503, body: {} }));
  await assert.rejects(clientFor(b.endpoint).observe(),
    (err) => err.code === "pool_unavailable");
  const unknown = await clientFor(b.endpoint).check(checkRequest);
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.reasonCode, "pool_unavailable");
});

test("cached observation goes stale and stops fencing", async (t) => {
  let nowMs = Date.now();
  const { endpoint } = await fakePoolServer(t, () => ({
    body: poolObservation({}, { now: () => nowMs }),
  }));
  const client = clientFor(endpoint, {
    now: () => nowMs, maxObservationAgeMs: 1000,
  });
  await client.observe();
  nowMs += 2000;
  const check = client.checkLease({
    leaseId: "pool-lease-1", epoch: 11,
    homeIdentity: "vol1:file42", registrationId: IDS.registrationId,
  });
  assert.equal(check.ok, false);
  assert.equal(check.code, "pool_observation_stale");
  assert.equal(client.summary().stale, true);
});

test("recheck with a different expected lease is fenced", async (t) => {
  const { endpoint } = await fakePoolServer(t, () => ({
    body: poolObservation(),
  }));
  const client = clientFor(endpoint);
  const result = await client.check({
    ...checkRequest, purpose: "recheck",
    expectedPoolLeaseRef: "pool-lease-other", expectedFencingEpoch: 11,
  });
  assert.equal(result.kind, "unknown");
  assert.equal(result.reasonCode, "pool_lease_fencing");
});
