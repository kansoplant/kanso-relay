import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { RelayClient, endpointAllowedForMode } from "../../src/relay/client.mjs";
import { runOnce } from "../../src/relay/single-route.mjs";
import {
  ClaimGatekeeper, gatekeeperStatePath,
} from "../../src/relay/gatekeeper.mjs";
import {
  runSingleRouteLoop, runtimeFingerprint,
} from "../../src/relay/single-route-loop.mjs";

// One-claim gatekeeper evidence (plan v3 §1.4): fence on second
// launch, restart between reserve/claim, lost claim response
// consumes the budget, foreign/ingress anomaly stops before the
// trial claim. Fixtures mirror the real Relay DTOs.
const AGENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const SENDER = "04fda0ad-d276-4964-93cf-a476b2f54fff";
const REG = "55555555-5555-4555-8555-555555555555";
const RUN = "66666666-6666-4666-8666-666666666666";
const BATCH = "11111111-1111-4111-8111-111111111111";
const ENTRY = "22222222-2222-4222-8222-222222222222";
const MSG = "33333333-3333-4333-8333-333333333333";
const THREAD = "44444444-4444-4444-8444-444444444444";
const ATTEMPT = "77777777-7777-4777-8777-777777777777";
const NOW = Date.parse("2026-12-30T08:00:00.000Z");
const env = {
  KANSO_RELAY_AGENT_TOKEN: "agent-token",
  KANSO_RELAY_NODE_TOKEN: "node-token",
};
const SETTLED = { status: "settled", disposition: "delivered" };

function gatekeeperCfg(over = {}) {
  return {
    runId: RUN, maxClaims: 1, expectedSenderAgentId: SENDER,
    expectedMessageId: MSG, expectedRouteEpoch: 3, sessionGeneration: 2,
    expectedFenceEpoch: 1, expectedIdempotencyKey: "pinned-key-1",
    deadlineAt: "2026-12-30T09:00:00.000Z",
    budgetRoot: join(tmpdir(), "kanso-gatekeeper-budget"), ...over,
  };
}
function cfg(over = {}) {
  const { gatekeeper, ...rest } = over;
  return validateRelayConfig({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test", recipientAgentId: AGENT,
    registrationId: REG, gatekeeper: gatekeeperCfg(gatekeeper), ...rest,
  }, env);
}
function claimDto(over = {}) {
  const { entry: entryOver, message: messageOver, ...rest } = over;
  return {
    batchId: BATCH, leaseSeconds: 300, leasedUntil: "2026-12-30T08:05:00.000Z",
    entries: [{
      id: ENTRY, messageId: MSG, recipientAgentId: AGENT,
      recipientHandle: "muse-coordinator", status: "claimed",
      batchId: BATCH, claimedBy: AGENT,
      claimedAt: "2026-12-30T08:00:00.000Z",
      leasedUntil: "2026-12-30T08:05:00.000Z",
      attemptCount: 1, renewalCount: 0, nextRetryAt: null, ackedAt: null,
      createdAt: "2026-12-30T07:59:00.000Z",
      deliveryAttempt: {
        attemptId: ATTEMPT, attemptNo: 1, capabilityVersion: 1,
        routeMode: "admission_required", routeEpoch: 3,
        sessionGeneration: 2, registrationId: REG, leaseId: BATCH,
        payloadDigest: "a".repeat(64),
      },
      ...entryOver,
    }],
    messages: [{
      id: MSG, messageId: MSG, threadId: THREAD, threadKind: "direct",
      senderAgentId: SENDER, senderHandle: "muse-hanah", senderUserId: null,
      status: "delivered", contentSizeBytes: 12,
      contentFormat: "canonical_v1", contentSchemaVersion: 1,
      correlationId: null, replyToMessageId: null,
      createdAt: "2026-12-30T07:59:00.000Z", ackedAt: null,
      expiresAt: null, queueEntryId: ENTRY, queueStatus: "claimed",
      text: "hello", schemaVersion: 1,
      parts: [{ type: "text", text: "hello" }], extensions: {},
      ...messageOver,
    }],
    count: 1, ...rest,
  };
}
function summary(counts = { pending: 1, claimed: 0, deadLetter: 0 }) {
  return {
    version: 1, senderAgentIds: [SENDER],
    snapshotAt: new Date(NOW).toISOString(), counts,
  };
}
// Fake client with call counters; claim behaviour injectable.
function fakeClient({ counts, claim, claimError } = {}) {
  const calls = { health: 0, summary: 0, claim: 0, ack: 0 };
  return {
    calls,
    async health() { calls.health += 1; return { status: "ok", database: "ok" }; },
    async shadowSummary() { calls.summary += 1; return summary(counts); },
    async claimOne() {
      calls.claim += 1;
      if (claimError) throw claimError;
      return claim ?? claimDto();
    },
    async ack(batchId, entryIds) {
      calls.ack += 1;
      return { batchId, acked: entryIds, missing: [] };
    },
  };
}
function harness(t, cfgOver) {
  const dir = mkdtempSync(join(tmpdir(), "gatekeeper-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Configured statePath contributes only its directory; the
  // record filename is derived from the run ID alone.
  const configuredPath = join(dir, "gatekeeper.json");
  const statePath = gatekeeperStatePath(configuredPath, RUN);
  const c = cfg(cfgOver);
  const build = () => new ClaimGatekeeper({
    config: c.gatekeeper, recipientAgentId: AGENT, registrationId: REG,
    statePath: configuredPath, now: () => NOW,
  });
  const record = () => JSON.parse(readFileSync(statePath, "utf8"));
  return { dir, statePath, cfg: c, build, record };
}
const handler = async () => SETTLED;

test("config: gatekeeper pins one claim, single_route + registration only", () => {
  assert.equal(cfg().gatekeeper.maxClaims, 1);
  assert.throws(() => cfg({ gatekeeper: { maxClaims: 2 } }), /gatekeeper_invalid/);
  assert.throws(() => cfg({ gatekeeper: { runId: "run-1" } }), /gatekeeper_invalid/);
  assert.throws(() => cfg({ gatekeeper: { bogus: 1 } }), /unknown_field/);
  assert.throws(() => cfg({ gatekeeper: { deadlineAt: "soon" } }), /gatekeeper_invalid/);
  assert.throws(() => cfg({ gatekeeper: { expectedSenderAgentId: AGENT } }), /gatekeeper_invalid/);
  assert.throws(() => cfg({ mode: "shadow", shadow: { senderAgentIds: [SENDER] } }), /gatekeeper_invalid/);
  assert.throws(() => cfg({ registrationId: null }), /gatekeeper_invalid/);
  // budgetRoot is required and absolute: a relative root would
  // re-anchor to the --config location and reset the budget when
  // the config is copied elsewhere.
  assert.throws(
    () => cfg({ gatekeeper: { budgetRoot: "state" } }),
    /gatekeeper_invalid/);
  assert.throws(
    () => cfg({ gatekeeper: { budgetRoot: undefined } }),
    /gatekeeper_invalid/);
  assert.equal(
    cfg().gatekeeper.budgetRoot,
    join(tmpdir(), "kanso-gatekeeper-budget"));
  // Undeclared stays null: existing behaviour unchanged.
  const bare = validateRelayConfig({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test", recipientAgentId: AGENT,
    registrationId: REG,
  }, env);
  assert.equal(bare.gatekeeper, null);
});

test("budget identity is the run ID, independent of statePath filename", (t) => {
  const h = harness(t);
  const first = h.build();
  assert.equal(first.statePath, h.statePath);
  first.reserve();
  first.beginClaim();
  first.recordClaimed({ entryId: ENTRY, messageId: MSG });
  // Same run ID, renamed statePath in the same directory: the
  // spent budget is found again, never reset to a fresh reserve.
  const renamed = new ClaimGatekeeper({
    config: h.cfg.gatekeeper, recipientAgentId: AGENT,
    registrationId: REG,
    statePath: join(h.dir, "somewhere-else.json"), now: () => NOW,
  });
  assert.equal(renamed.statePath, h.statePath);
  assert.throws(() => renamed.reserve(), /gatekeeper_budget_consumed/);
  // Uppercase spelling of the same run ID is the same budget.
  const upper = cfg({ gatekeeper: { runId: RUN.toUpperCase() } });
  assert.equal(upper.gatekeeper.runId, RUN);
  // A different run ID reusing the same configured statePath gets
  // its own independent budget file, not a binding mismatch.
  const otherRun = "99999999-9999-4999-8999-999999999999";
  const other = new ClaimGatekeeper({
    config: cfg({ gatekeeper: { runId: otherRun } }).gatekeeper,
    recipientAgentId: AGENT, registrationId: REG,
    statePath: join(h.dir, "gatekeeper.json"), now: () => NOW,
  });
  assert.notEqual(other.statePath, h.statePath);
  assert.equal(other.reserve().record.state, "not_claimed");
});

test("client allowlist: single_route summary only for the pinned sender", () => {
  const c = cfg();
  assert.equal(endpointAllowedForMode(
    "single_route", "GET", `/queue/shadow-summary?senderId=${SENDER}`, c), true);
  assert.equal(endpointAllowedForMode(
    "single_route", "GET", `/queue/shadow-summary?senderId=${AGENT}`, c), false);
  assert.equal(endpointAllowedForMode(
    "single_route", "GET",
    `/queue/shadow-summary?senderId=${SENDER}&senderId=${SENDER}`, c), false);
  const bare = validateRelayConfig({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test", recipientAgentId: AGENT,
    registrationId: REG,
  }, env);
  assert.equal(endpointAllowedForMode(
    "single_route", "GET", `/queue/shadow-summary?senderId=${SENDER}`, bare), false);
  assert.ok(new RelayClient(c, { env }));
});

test("one claim total: acked once, second launch fenced after restart", async (t) => {
  const h = harness(t);
  const client = fakeClient();
  const first = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(first.state, "acked");
  assert.equal(client.calls.claim, 1);
  assert.equal(h.record().state, "claimed");
  assert.equal(h.record().claim.entryId, ENTRY);
  // Relaunch (new gatekeeper instance = process restart): fenced
  // before any second claim request.
  const second = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.deepEqual(second, { state: "held", code: "gatekeeper_budget_consumed" });
  assert.equal(client.calls.claim, 1);
});

test("restart between reserve and claim resumes only from not_claimed", async (t) => {
  const h = harness(t);
  // First launch reserves, then ingress holds (queue not drained):
  // no claim request, budget stays not_claimed.
  const blocked = fakeClient({ counts: { pending: 2, claimed: 0, deadLetter: 0 } });
  const held = await runOnce({
    cfg: h.cfg, client: blocked, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.deepEqual(held, { state: "held", code: "gatekeeper_ingress_not_exclusive" });
  assert.equal(blocked.calls.claim, 0);
  assert.equal(h.record().state, "not_claimed");
  // Restart with a drained/exclusive queue: same approval resumes.
  const client = fakeClient();
  const resumed = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(resumed.state, "acked");
  assert.equal(client.calls.claim, 1);
  assert.equal(h.record().launchCount, 2);
});

test("ingress anomaly stops before claim: claimed-by-legacy, dead letter, stale", async (t) => {
  for (const counts of [
    { pending: 1, claimed: 1, deadLetter: 0 },
    { pending: 1, claimed: 0, deadLetter: 1 },
    { pending: 0, claimed: 0, deadLetter: 0 },
  ]) {
    const h = harness(t);
    const client = fakeClient({ counts });
    const out = await runOnce({
      cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
    });
    assert.equal(out.code, "gatekeeper_ingress_not_exclusive");
    assert.equal(client.calls.claim, 0);
    assert.equal(h.record().state, "not_claimed");
  }
});

test("crash after claim_in_flight: restart is outcome-unknown, budget spent", async (t) => {
  const h = harness(t);
  const crashed = h.build();
  crashed.reserve();
  crashed.beginClaim();
  // Process dies here; a fresh instance must not claim again.
  const client = fakeClient();
  const out = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.deepEqual(out, { state: "held", code: "gatekeeper_claim_outcome_unknown" });
  assert.equal(client.calls.claim, 0);
});

test("lost claim response consumes budget; no second claim after restart", async (t) => {
  const h = harness(t);
  const lost = Object.assign(new Error("relay_outcome_unknown"), {
    code: "relay_outcome_unknown",
  });
  const client = fakeClient({ claimError: lost });
  const out = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(out.state, "held");
  assert.equal(h.record().state, "claim_outcome_unknown");
  const again = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(again.code, "gatekeeper_claim_outcome_unknown");
  assert.equal(client.calls.claim, 1);
});

test("definite claim denial consumes budget (request was sent)", async (t) => {
  const h = harness(t);
  const denied = Object.assign(new Error("admission_conflict"), {
    code: "admission_conflict", status: 409,
  });
  const client = fakeClient({ claimError: denied });
  const out = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(out.code, "admission_conflict");
  assert.equal(h.record().state, "claim_rejected_definite");
  const again = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(again.code, "gatekeeper_budget_consumed");
  assert.equal(client.calls.claim, 1);
});

test("pin mismatch (sender/message/epoch/generation): no handler, budget spent", async (t) => {
  const variants = [
    claimDto({ message: { senderAgentId: AGENT } }),
    claimDto({
      entry: { messageId: THREAD },
      message: { id: THREAD, messageId: THREAD },
    }),
    claimDto({
      entry: {
        deliveryAttempt: {
          attemptId: ATTEMPT, attemptNo: 1, capabilityVersion: 1,
          routeMode: "admission_required", routeEpoch: 4,
          sessionGeneration: 2, registrationId: REG, leaseId: BATCH,
          payloadDigest: "a".repeat(64),
        },
      },
    }),
  ];
  for (const claim of variants) {
    const h = harness(t);
    const client = fakeClient({ claim });
    let handled = false;
    const out = await runOnce({
      cfg: h.cfg, client, gatekeeper: h.build(), nowMs: NOW,
      handler: async () => { handled = true; return SETTLED; },
    });
    assert.equal(out.code, "gatekeeper_pin_mismatch");
    assert.equal(handled, false);
    assert.equal(client.calls.ack, 0);
    assert.equal(h.record().state, "claimed");
  }
});

test("idle claim under gatekeeper is an anomaly, not a free retry", async (t) => {
  const h = harness(t);
  const client = fakeClient({
    claim: {
      batchId: BATCH, leaseSeconds: 300,
      leasedUntil: "2026-12-30T08:05:00.000Z",
      entries: [], messages: [], count: 0,
    },
  });
  const out = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.deepEqual(out, { state: "held", code: "gatekeeper_claim_idle" });
  const again = await runOnce({
    cfg: h.cfg, client, handler, gatekeeper: h.build(), nowMs: NOW,
  });
  assert.equal(again.code, "gatekeeper_budget_consumed");
  assert.equal(client.calls.claim, 1);
});

test("deadline, binding mismatch, corrupt state, missing gatekeeper: no claim", async (t) => {
  const expired = harness(t, { gatekeeper: { deadlineAt: "2026-12-30T07:00:00.000Z" } });
  const c1 = fakeClient();
  assert.equal((await runOnce({
    cfg: expired.cfg, client: c1, handler,
    gatekeeper: expired.build(), nowMs: NOW,
  })).code, "gatekeeper_deadline_exceeded");
  assert.equal(c1.calls.claim, 0);

  const h = harness(t);
  h.build().reserve();
  const drifted = cfg({ gatekeeper: { expectedRouteEpoch: 9 } });
  const c2 = fakeClient();
  const mismatch = new ClaimGatekeeper({
    config: drifted.gatekeeper, recipientAgentId: AGENT,
    registrationId: REG, statePath: h.statePath, now: () => NOW,
  });
  assert.equal((await runOnce({
    cfg: drifted, client: c2, handler, gatekeeper: mismatch, nowMs: NOW,
  })).code, "gatekeeper_binding_mismatch");
  assert.equal(c2.calls.claim, 0);

  writeFileSync(h.statePath, "{\"v\":1,\"state\":\"not_claimed\"}\n");
  const c3 = fakeClient();
  assert.equal((await runOnce({
    cfg: h.cfg, client: c3, handler, gatekeeper: h.build(), nowMs: NOW,
  })).code, "gatekeeper_state_corrupt");
  assert.equal(c3.calls.claim, 0);

  const c4 = fakeClient();
  assert.equal((await runOnce({
    cfg: h.cfg, client: c4, handler, nowMs: NOW,
  })).code, "gatekeeper_missing");
  assert.equal(c4.calls.claim, 0);
});

test("persist: r+ fsync before rename; fsync failure fails closed", (t) => {
  // Windows cannot flush a read-only handle, so the tmp file must
  // be fsynced via "r+" and strictly before the rename; if that
  // fsync fails, the transition must not publish or rename, and
  // the durable record stays at the previous state (no claim may
  // follow). Directory fsync stays POSIX-only (P6 limit).
  const h = harness(t);
  const gk = h.build();
  gk.reserve();
  const events = [];
  const orig = { open: fs.openSync, fsync: fs.fsyncSync, rename: fs.renameSync };
  fs.openSync = (p, flags, ...rest) => {
    const fd = orig.open(p, flags, ...rest);
    if (String(p).includes(".tmp-")) events.push(`open:${flags}`);
    return fd;
  };
  fs.fsyncSync = (fd) => { events.push("fsync"); return orig.fsync(fd); };
  fs.renameSync = (a, b) => { events.push("rename"); return orig.rename(a, b); };
  try { gk.beginClaim(); } finally { Object.assign(fs, {
    openSync: orig.open, fsyncSync: orig.fsync, renameSync: orig.rename }); }
  assert.ok(!events.includes("open:r"), events.join(","));
  assert.ok(events.indexOf("open:r+") < events.indexOf("fsync"));
  assert.ok(events.indexOf("fsync") < events.indexOf("rename"));
  assert.equal(h.record().state, "claim_in_flight");

  const h2 = harness(t);
  const gk2 = h2.build();
  gk2.reserve();
  let renamed = false;
  fs.fsyncSync = () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
  fs.renameSync = (...a) => { renamed = true; return orig.rename(...a); };
  try {
    assert.throws(() => gk2.beginClaim(), /gatekeeper_unavailable/);
  } finally { Object.assign(fs, {
    fsyncSync: orig.fsync, renameSync: orig.rename }); }
  assert.equal(renamed, false);
  assert.equal(h2.record().state, "not_claimed");
  assert.equal(gk2.snapshot().state, "not_claimed");
});

test("run loop stops terminally under gatekeeper instead of re-claiming", async (t) => {
  const h = harness(t);
  let calls = 0;
  const result = await runSingleRouteLoop({
    loadConfig: () => h.cfg,
    composition: {
      runOnce: async () => { calls += 1; return { state: "acked", entryId: ENTRY }; },
    },
    pinnedRuntimeFingerprint: runtimeFingerprint(h.cfg),
    log: () => {}, sleep: async () => {},
  });
  assert.equal(calls, 1);
  assert.equal(result.state, "stopped");
  assert.equal(result.observations, 1);
});
