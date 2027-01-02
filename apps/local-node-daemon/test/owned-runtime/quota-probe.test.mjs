// Slice B quota probe (plan v0.7 §5/§9.3): read-only
// account/read + account/rateLimits/read over a fake
// provider connection, fail-closed parse, one-owner home
// lock, freshness/skew gates. Simulated provider only; no
// real account, login or Windows claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createAppServerProbeConnection, parseRateLimitsRead,
  probeAccountQuota, quotaFrameGate, quotaGate,
} from "../../src/owned-runtime/quota-probe.mjs";

const T0 = 1_800_000_000_000;
const clock = (start = T0) => {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
};
const LIMITS = {
  rateLimits: {
    limitId: "codex", planType: "plus",
    primary: { usedPercent: 20, windowDurationMins: 300,
      resetsAt: 1_800_001_000 },
    secondary: { usedPercent: 10, windowDurationMins: 10080,
      resetsAt: 1_800_500_000 },
  },
};
const ACCOUNT = { account: { type: "chatgpt",
  email: "Owner@Example.com", planType: "plus" },
  requiresOpenaiAuth: true };

function fakeConnection({ account = ACCOUNT, limits = LIMITS,
  failOn = null } = {}) {
  const calls = [];
  return { calls,
    async initialize() { calls.push("initialize"); },
    async request(method) {
      calls.push(method);
      if (method === failOn) {
        throw Object.assign(new Error("boom"),
          { code: "provider_rpc_error" });
      }
      return method === "account/read" ? account : limits;
    } };
}
const base = (over = {}) => ({
  accountId: "acct-1", groupId: "grp-1",
  canonicalHomeKey: "/state/grp-1/accounts/acct-1",
  acquireHomeLock: async () => async () => {},
  ...over,
});

test("probe: fresh windows admit, identity hashed/redacted", async () => {
  const c = clock();
  const conn = fakeConnection();
  const snap = await probeAccountQuota(base({
    connection: conn, now: c.now }));
  assert.equal(snap.status, "available");
  assert.equal(snap.remainingPercent, 80);
  assert.equal(snap.probedAtMs, T0);
  assert.equal(snap.identityVerdict, "unregistered");
  assert.match(snap.providerIdentityHash, /^[0-9a-f]{64}$/);
  assert.equal(snap.identityRedacted,
    `id:${snap.providerIdentityHash.slice(0, 8)}`);
  assert.ok(!JSON.stringify(snap).includes("Example.com"));
  assert.deepEqual(conn.calls,
    ["initialize", "account/read", "account/rateLimits/read"]);
  assert.equal(quotaGate(snap, { nowMs: T0, accountId: "acct-1",
    groupId: "grp-1",
    canonicalHomeKey: "/state/grp-1/accounts/acct-1",
    providerIdentityHash: snap.providerIdentityHash }).ok, true);
});

test("probe: matching registered identity; mismatch quarantines", async () => {
  const c = clock();
  const first = await probeAccountQuota(base({
    connection: fakeConnection(), now: c.now }));
  const match = await probeAccountQuota(base({
    connection: fakeConnection(), now: c.now,
    expectedIdentityHash: first.providerIdentityHash }));
  assert.equal(match.identityVerdict, "match");
  assert.equal(match.status, "available");
  const other = fakeConnection({ account: { account: {
    type: "chatgpt", email: "other@example.com" },
    requiresOpenaiAuth: true } });
  const snap = await probeAccountQuota(base({
    connection: other, now: c.now,
    expectedIdentityHash: first.providerIdentityHash }));
  assert.equal(snap.status, "quarantined");
  assert.equal(snap.reason, "identity_mismatch");
  // Quota was never even read for a quarantined identity.
  assert.ok(!other.calls.includes("account/rateLimits/read"));
  assert.equal(quotaGate(snap, { nowMs: T0,
    accountId: "acct-1", groupId: "grp-1",
    canonicalHomeKey: snap.canonicalHomeKey }).code,
    "quarantined");
});

test("probe: login_required and unobservable identity refuse", async () => {
  const c = clock();
  const loggedOut = await probeAccountQuota(base({
    now: c.now, connection: fakeConnection({ account: {
      account: null, requiresOpenaiAuth: true } }) }));
  assert.equal(loggedOut.status, "login_required");
  const apiKey = await probeAccountQuota(base({
    now: c.now, connection: fakeConnection({ account: {
      account: { type: "apiKey" },
      requiresOpenaiAuth: false } }) }));
  assert.equal(apiKey.status, "quota_unknown");
  assert.equal(apiKey.reason, "identity_unobservable");
});

test("probe: home busy / lock failure refuse without reading", async () => {
  const c = clock();
  const conn = fakeConnection();
  const busy = await probeAccountQuota(base({ now: c.now,
    connection: conn, acquireHomeLock: async () => null }));
  assert.equal(busy.status, "quota_unknown");
  assert.equal(busy.reason, "home_busy");
  assert.deepEqual(conn.calls, []);
  const failed = await probeAccountQuota(base({ now: c.now,
    connection: conn,
    acquireHomeLock: async () => { throw new Error("x"); } }));
  assert.equal(failed.reason, "home_lock_failed");
});

test("probe: supervisor connection needs no probe lock", async () => {
  const c = clock();
  const snap = await probeAccountQuota(base({ now: c.now,
    connection: fakeConnection(),
    homeOwnership: "supervisor_connection",
    acquireHomeLock: null }));
  assert.equal(snap.status, "available");
});

test("probe: rpc failure and deadline become quota_unknown", async () => {
  const c = clock();
  const rpc = await probeAccountQuota(base({ now: c.now,
    connection: fakeConnection(
      { failOn: "account/rateLimits/read" }) }));
  assert.equal(rpc.status, "quota_unknown");
  assert.equal(rpc.reason, "provider_rpc_error");
  const slow = { async request() {
    c.advance(20_000); return ACCOUNT; } };
  const late = await probeAccountQuota(base({ now: c.now,
    connection: slow, deadlineMs: 15_000 }));
  assert.equal(late.status, "quota_unknown");
  assert.equal(late.reason, "probe_deadline_exceeded");
});

test("parse: missing/swapped/unknown windows fail closed", () => {
  const bad = [
    null, {}, { rateLimits: null },
    { rateLimits: { primary: LIMITS.rateLimits.primary } },
    // durations swapped between windows
    { rateLimits: {
      primary: { usedPercent: 1, windowDurationMins: 10080 },
      secondary: { usedPercent: 1, windowDurationMins: 300 } } },
    // wrong duration
    { rateLimits: {
      primary: { usedPercent: 1, windowDurationMins: 60 },
      secondary: LIMITS.rateLimits.secondary } },
    // malformed percent poisons
    { rateLimits: {
      primary: { usedPercent: 101, windowDurationMins: 300 },
      secondary: LIMITS.rateLimits.secondary } },
    // unknown extra shape
    { ...LIMITS, surprise: true },
    { rateLimits: { ...LIMITS.rateLimits, extra: 1 } },
    // one malformed set in the by-id map poisons the read
    { ...LIMITS, rateLimitsByLimitId: { x: { primary: null } } },
  ];
  for (const shape of bad) {
    assert.equal(parseRateLimitsRead(shape).status,
      "quota_unknown", JSON.stringify(shape));
  }
});

test("parse: exhausted in any set governs; most-used wins", () => {
  const exhausted = parseRateLimitsRead({ ...LIMITS,
    rateLimitsByLimitId: { other: {
      primary: { usedPercent: 100, windowDurationMins: 300 },
      secondary: { usedPercent: 0, windowDurationMins: 10080 },
    } } });
  assert.equal(exhausted.status, "exhausted");
  assert.equal(exhausted.remainingPercent, 0);
  const ok = parseRateLimitsRead(LIMITS);
  assert.equal(ok.status, "available");
  assert.equal(ok.windows.primary.remainingPercent, 80);
});

test("gate: stale, future skew, binding, exhausted refuse", async () => {
  const c = clock();
  const snap = await probeAccountQuota(base({
    connection: fakeConnection(), now: c.now }));
  const expected = { accountId: "acct-1", groupId: "grp-1",
    canonicalHomeKey: snap.canonicalHomeKey,
    providerIdentityHash: snap.providerIdentityHash };
  assert.equal(quotaGate(snap,
    { ...expected, nowMs: T0 + 600_000 }).ok, true);
  assert.equal(quotaGate(snap,
    { ...expected, nowMs: T0 + 600_001 }).code, "quota_stale");
  assert.equal(quotaFrameGate(snap,
    { ...expected, nowMs: T0 - 5_000 }), true);
  assert.equal(quotaGate(snap,
    { ...expected, nowMs: T0 - 5_001 }).code, "quota_unknown");
  assert.equal(quotaGate(snap, { ...expected, nowMs: T0,
    accountId: "acct-2" }).code, "snapshot_binding_mismatch");
  assert.equal(quotaGate(snap, { ...expected, nowMs: T0,
    providerIdentityHash: "f".repeat(64) }).code,
    "identity_mismatch");
  const exhausted = { ...snap, status: "exhausted" };
  assert.equal(quotaGate(exhausted,
    { ...expected, nowMs: T0 }).code, "quota_exhausted");
  assert.equal(quotaGate(null,
    { ...expected, nowMs: T0 }).code, "quota_unknown");
});

test("connection: NDJSON framing, allowlist refuses turns", async () => {
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const written = [];
  stdin.write = (s) => { written.push(JSON.parse(s)); };
  stdin.end = () => {};
  const conn = createAppServerProbeConnection({
    child: { stdin, stdout }, requestTimeoutMs: 1000 });
  const init = conn.initialize();
  assert.equal(written[0].method, "initialize");
  stdout.emit("data",
    `${JSON.stringify({ id: written[0].id,
      result: { userAgent: "codex/1" } })}\n`);
  await init;
  assert.equal(written[1].method, "initialized");
  // A turn can never be written through the probe connection.
  await assert.rejects(conn.request("turn/start", {}),
    /probe_method_refused/);
  await assert.rejects(conn.request("thread/start", {}),
    /probe_method_refused/);
  assert.equal(written.length, 2);
  const read = conn.request("account/rateLimits/read", {});
  const frame = written[2];
  // Split frame across chunks + a notification in between.
  const payload = JSON.stringify({ id: frame.id, result: LIMITS });
  stdout.emit("data", `${JSON.stringify(
    { method: "account/updated", params: {} })}\n`);
  stdout.emit("data", payload.slice(0, 10));
  stdout.emit("data", `${payload.slice(10)}\n`);
  assert.deepEqual(await read, LIMITS);
  conn.close();
});

test("connection: request deadline is finite and enforced", async () => {
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  stdin.write = () => {};
  stdin.end = () => {};
  const conn = createAppServerProbeConnection({
    child: { stdin, stdout }, requestTimeoutMs: 20 });
  const init = conn.initialize();
  stdout.emit("data", `${JSON.stringify({ id: 1, result: {} })}\n`);
  await init;
  // The fake transport holds no event-loop handle and the
  // connection's deadline timer is unref'd (production: the
  // real child's stdio keeps the loop alive), so the fixture
  // must keep the loop alive itself or the test is cancelled
  // before the bounded timeout can fire.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const started = Date.now();
    await assert.rejects(
      conn.request("account/read", {}, { deadlineMs: 20 }),
      /probe_deadline_exceeded/);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 15, `deadline fired early: ${elapsed}ms`);
    assert.ok(elapsed < 1_000, `deadline not bounded: ${elapsed}ms`);
  } finally {
    clearInterval(keepAlive);
    conn.close();
  }
});
