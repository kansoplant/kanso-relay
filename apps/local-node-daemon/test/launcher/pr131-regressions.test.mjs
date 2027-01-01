// PR #131 Codex findings 1-6 and 8-10 regression tests:
// evidence destination cannot destroy validated state, Pool
// zero-quota/freshness/session-generation/recheck pins, native
// live facts, Windows inspector wiring, strict registration +
// thread hash, dead-letter/fence validation, CLI blocker JSON /
// exit codes / redaction. Simulated data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { main } from "../../src/entrypoint.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { createLogger, metadataLine } from "../../src/relay/log.mjs";
import { buildProductionDependencies } from "../../src/launcher/builder.mjs";
import {
  checkJournalReadOnly, runPreflight, validateMailboxStatus,
} from "../../src/launcher/preflight.mjs";
import { PoolObserveClient } from "../../src/launcher/pool-observe-client.mjs";
import { safeBlockerCode } from "../../src/launcher/evidence.mjs";
import {
  ENV, FakeClock, FakeNativeTransport, IDS, MockRelay, fakeFetch,
  poolObservation, setupLauncher, simulatedDurabilityOverrides,
  simulatedWindowsInspector,
} from "./fixtures.mjs";

function harness(t, {
  mutate, registration, transportScript = {}, poolBody = null,
  relayScript = null, extraOverrides = {},
} = {}) {
  const setup = setupLauncher(t, { mutate, registration });
  const clock = new FakeClock();
  const relay = new MockRelay({ clock });
  relayScript?.(relay);
  const { fetchImpl, calls } = fakeFetch({ relay, poolBody, clock });
  const transports = [];
  const overrides = {
    ...simulatedDurabilityOverrides(setup.durability),
    nativeTransportFactory: (opts) => {
      const transport = new FakeNativeTransport(opts, transportScript);
      transports.push(transport);
      return transport;
    },
    ...extraOverrides,
  };
  const cfg = validateRelayConfig(
    JSON.parse(fs.readFileSync(setup.configPath, "utf8")), ENV);
  const preflight = (opts = {}) => runPreflight({
    cfg, configPath: setup.configPath, env: ENV, fetchImpl,
    now: clock.now, overrides, ...opts,
  });
  return { ...setup, clock, relay, calls, cfg, overrides, preflight, transports };
}

const approve = { approveOutstandingCheckWrite: true };

// --- Finding 1: evidence output cannot destroy validated state
test("F1 evidence colliding with protected state is refused pre-write", async (t) => {
  const h = harness(t);
  const anchor = path.join(h.root, "state", "journal.anchor.json");
  const anchorBefore = fs.readFileSync(anchor, "utf8");
  for (const target of [
    anchor,
    path.join(h.root, "state", "journal", "journal-000001.seg"),
    path.join(h.root, "state", "journal", "evidence.json"),
    h.configPath,
    path.join(h.root, "registration.json"),
    h.helperPath,
    path.join(h.root, "missing-dir", "evidence.json"),
  ]) {
    const { exitCode, evidence } = await h.preflight({
      ...approve, evidencePath: target,
    });
    assert.equal(exitCode, 2, target);
    assert.ok(evidence.blockers.includes("evidence_path_unsafe"), target);
    assert.equal(evidence.outstanding.called, false, target);
  }
  assert.equal(fs.readFileSync(anchor, "utf8"), anchorBefore);
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
});

test("F1 evidence link/hardlink aliases refused; plain file replaced atomically", async (t) => {
  const h = harness(t);
  const anchor = path.join(h.root, "state", "journal.anchor.json");
  const hard = path.join(h.root, "hard-evidence.json");
  fs.linkSync(anchor, hard);
  const hardResult = await h.preflight({ ...approve, evidencePath: hard });
  assert.ok(hardResult.evidence.blockers.includes("evidence_path_unsafe"));
  const link = path.join(h.root, "link-evidence.json");
  try {
    fs.symlinkSync(anchor, link);
    const linkResult = await h.preflight({ ...approve, evidencePath: link });
    assert.ok(linkResult.evidence.blockers.includes("evidence_path_unsafe"));
  } catch { /* symlink creation unsupported on this host */ }
  // Remove the aliases: a hardlinked anchor is itself a journal
  // protection breach (hardlink_count) on the next check.
  fs.unlinkSync(hard);
  try { fs.unlinkSync(link); } catch { /* never created */ }
  const dest = path.join(h.root, "evidence.json");
  fs.writeFileSync(dest, "old evidence");
  const before = fs.statSync(dest).ino;
  const { exitCode } = await h.preflight({ ...approve, evidencePath: dest });
  assert.equal(exitCode, 0);
  assert.notEqual(fs.statSync(dest).ino, before);
  assert.equal(JSON.parse(fs.readFileSync(dest, "utf8")).preFenceReady, true);
  assert.ok(!fs.readdirSync(h.root).some((n) => n.endsWith(".tmp")));
});

// --- Findings 2-4: Pool predicate
function poolClient(body, { now = null } = {}) {
  return new PoolObserveClient({
    endpoint: "http://127.0.0.1:4273",
    credentialRef: { kind: "env", name: "KANSO_POOL_TOKEN" },
    maxObservationAgeMs: 30000,
    expected: {
      registrationId: IDS.registrationId, recipientId: IDS.recipientId,
      generation: 3, sessionGeneration: 7, homeIdentity: "vol1:file42",
    },
    env: ENV,
    ...(now ? { now } : {}),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }),
  });
}
const leaseArgs = {
  leaseId: "pool-lease-1", epoch: 11,
  homeIdentity: "vol1:file42", registrationId: IDS.registrationId,
};
const checkRequest = {
  registrationId: IDS.registrationId, registrationGeneration: 3,
  sessionGeneration: 7, recipientId: IDS.recipientId,
  homeRef: "codex-home-a", purpose: "pre_intent",
  expectedOwnership: "external_owned", expectedLeaseScope: "inject_only",
  expectedPoolLeaseRef: null, expectedFencingEpoch: null,
};

test("F2 zero quota holds at final_gate, readiness and observe", async () => {
  const body = poolObservation();
  body.quota = { ...body.quota, remainingPercent: 0 };
  const client = poolClient(body);
  await assert.rejects(client.observe(),
    (err) => err.code === "pool_quota_exhausted");
  assert.equal(client.checkLease(leaseArgs, "final_gate").ok, false);
  assert.equal(client.checkLease(leaseArgs, "final_gate").code,
    "pool_quota_exhausted");
  assert.equal(client.checkLease(leaseArgs, "pre_intent").ok, false);
  assert.equal(client.readiness({
    registrationId: IDS.registrationId, homeIdentity: "vol1:file42",
  }).ok, false);
  const checked = await client.check(checkRequest);
  assert.equal(checked.kind, "unknown");
  assert.equal(checked.reasonCode, "pool_quota_exhausted");
});

test("F2/F4 quota freshness and future skew enforced on quota timestamp", async () => {
  const now = Date.now();
  const staleQuota = poolObservation({ observedAtMs: now });
  staleQuota.quota = {
    remainingPercent: 80, observedAtMs: now - 60_000, stale: false,
  };
  await assert.rejects(poolClient(staleQuota).observe(),
    (err) => err.code === "pool_quota_stale");
  const future = poolObservation({ observedAtMs: now + 60_000 });
  future.quota = { ...future.quota, observedAtMs: now + 60_000 };
  await assert.rejects(poolClient(future).observe(),
    (err) => err.code === "pool_observation_future");
  const expired = poolObservation();
  expired.lease = { ...expired.lease, expiresAtMs: now - 1 };
  await assert.rejects(poolClient(expired).observe(),
    (err) => err.code === "pool_lease_expired");
});

test("F3 sessionGeneration is authoritative, never echoed from request", async () => {
  const missing = poolObservation();
  delete missing.sessionGeneration;
  await assert.rejects(poolClient(missing).observe(),
    (err) => err.code === "pool_response_invalid");
  const wrong = await poolClient(poolObservation()).check({
    ...checkRequest, sessionGeneration: 987654,
  });
  assert.equal(wrong.kind, "unknown");
  assert.equal(wrong.reasonCode, "pool_lease_mismatch");
  const ok = await poolClient(poolObservation()).check(checkRequest);
  assert.equal(ok.kind, "ok");
  assert.equal(ok.sessionGeneration, 7);
});

test("F3 recheck without lease pins is unknown, never ok", async () => {
  const client = poolClient(poolObservation());
  for (const pins of [
    { expectedPoolLeaseRef: null, expectedFencingEpoch: null },
    { expectedPoolLeaseRef: "pool-lease-1", expectedFencingEpoch: null },
    { expectedPoolLeaseRef: null, expectedFencingEpoch: 11 },
  ]) {
    const result = await client.check({
      ...checkRequest, purpose: "recheck", ...pins,
    });
    assert.equal(result.kind, "unknown");
    assert.equal(result.reasonCode, "pool_lease_fencing");
  }
});

test("F4 preflight refuses stale/expired/zero Pool data, no server write", async (t) => {
  const h = harness(t, {
    poolBody: () => {
      const body = poolObservation({}, h.clock);
      body.observedAtMs = h.clock.now() - 60_000;
      body.lease = { ...body.lease, expiresAtMs: h.clock.now() - 1 };
      body.quota = {
        remainingPercent: 0,
        observedAtMs: h.clock.now() - 60_000, stale: false,
      };
      return body;
    },
  });
  const { exitCode, evidence } = await h.preflight(approve);
  assert.equal(exitCode, 2);
  assert.equal(evidence.preFenceReady, false);
  assert.ok(evidence.blockers.some((b) => b.startsWith("pool_")));
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
});

// --- Finding 5: native live facts
test("F5 rollout/process/env live facts all checked, collect-all", async (t) => {
  const cases = [
    [{ rollout: { approvalPending: true } }, "approval_pending"],
    [{ rollout: { hiddenWaiting: true } }, "hidden_waiting"],
    [{ rollout: { idle: false } }, "thread_busy"],
    [{ rollout: { eventComplete: false } }, "rollout_unreadable"],
    [{ envObserved: null }, "existing_process_env_unreadable"],
    [{ pid: 9999 }, "process_unverified"],
    [{ threadHomeIdentity: "vol9:other" }, "thread_home_mismatch"],
    [{ model: "model-b" }, "model_not_allowed"],
  ];
  for (const [script, code] of cases) {
    const h = harness(t, { transportScript: script });
    const { exitCode, evidence } = await h.preflight(approve);
    assert.equal(exitCode, 2, code);
    assert.ok(evidence.blockers.includes(code),
      `${code} in ${evidence.blockers}`);
    assert.deepEqual(h.transports[0].calls,
      ["loadedThreads", "readThread", "verifyProcess", "rolloutState"]);
    assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
  }
  // Env unknown does not mask the rollout check behind it.
  const h = harness(t, {
    transportScript: {
      envProvenance: "unknown", rollout: { approvalPending: true },
    },
  });
  const { evidence } = await h.preflight(approve);
  assert.ok(evidence.blockers.includes("env_provenance_unknown"));
  assert.ok(evidence.blockers.includes("approval_pending"));
});

test("F5 helper codexHome must agree with localConfig.homeRealPath", async (t) => {
  const h = harness(t, {
    mutate: (raw) => {
      raw.composition.localConfig.homeRealPath = "/local/homes/.codex-2";
    },
  });
  const built = buildProductionDependencies({
    cfg: h.cfg, configPath: h.configPath, capability: "run",
    env: ENV, overrides: h.overrides,
  });
  assert.ok(built.blockers.includes("helper_home_mismatch"));
});

// --- Finding 6: Windows inspector wiring
test("F6 journal check uses built inspector; no lock/write ports in preflight", async (t) => {
  const h = harness(t);
  h.durability.calls.length = 0;
  const { exitCode } = await h.preflight({
    ...approve, evidencePath: path.join(h.root, "evidence.json"),
  });
  assert.equal(exitCode, 0);
  assert.ok(h.durability.calls.some((c) => c.startsWith("inspectPath")));
  assert.ok(!h.durability.calls.some((c) =>
    /Lock|openAppend|publishAnchor/.test(c)), h.durability.calls.join(","));
  const built = buildProductionDependencies({
    cfg: h.cfg, configPath: h.configPath, capability: "run",
    env: ENV, overrides: h.overrides,
  });
  assert.equal(typeof built.inspector.inspect, "function");
  assert.equal(built.dependencies.inspector, built.inspector);
  assert.equal(built.dependencies.durabilityGuard.platform, "windows");
  // Windows without an inspector refuses instead of using the
  // unlinked placeholder; with the simulated inspector it passes.
  const noInspector = checkJournalReadOnly({
    cfg: h.cfg, configPath: h.configPath, platform: "win32",
    aclPolicy: { ownerSid: "S-1-5-21-1000-1000-1000-1001", allowSystem: false },
  });
  assert.deepEqual(noInspector, { ok: false, code: "native_unavailable" });
  const poisoned = simulatedWindowsInspector((p, facts) => ({
    ...facts,
    acl: { ...facts.acl, protectedDacl: false },
  }));
  const badAcl = checkJournalReadOnly({
    cfg: h.cfg, configPath: h.configPath, platform: "win32",
    inspector: poisoned,
    aclPolicy: { ownerSid: "S-1-5-21-1000-1000-1000-1001", allowSystem: false },
  });
  assert.equal(badAcl.ok, false);
  assert.match(badAcl.code, /^acl_/);
});

// --- Finding 8: strict registration + thread hash
test("F8 strict registration parsing rejects bad schema/provider", async (t) => {
  for (const registration of [
    { schemaVersion: 99 },
    { providerKind: "unknown" },
    { routeKind: "carrier_pigeon" },
    { surpriseField: true },
    { enabled: false },
  ]) {
    const h = harness(t, { registration });
    const { exitCode, evidence } = await h.preflight(approve);
    assert.equal(exitCode, 2, JSON.stringify(registration));
    assert.ok(evidence.blockers.some((b) =>
      b.includes("registration")), evidence.blockers.join(","));
    assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
  }
});

test("F8 server thread hash enforced; null-by-design explicit", async (t) => {
  const bound = harness(t, {
    relayScript: (relay) => { relay.providerThreadRef = "thread-1"; },
  });
  const okResult = await bound.preflight(approve);
  assert.equal(okResult.exitCode, 0);
  assert.equal(okResult.evidence.outstanding.threadHashMode, "hash_bound");
  const nullMode = harness(t);
  const nullResult = await nullMode.preflight(approve);
  assert.equal(nullResult.exitCode, 0);
  assert.equal(nullResult.evidence.outstanding.threadHashMode,
    "null_by_design");
  const wrong = harness(t, {
    relayScript: (relay) => { relay.providerThreadRef = "thread-other"; },
  });
  const wrongResult = await wrong.preflight(approve);
  assert.equal(wrongResult.exitCode, 2);
  assert.ok(wrongResult.evidence.blockers
    .includes("registration_server_mismatch"));
});

// --- Finding 9: dead letters + fence validation
test("F9 dead letters block; malformed fence invalid; released passes", async (t) => {
  const dead = harness(t, {
    relayScript: (relay) => {
      relay.entries.set("dead-1", { id: "dead-1", status: "dead_letter" });
    },
  });
  const deadResult = await dead.preflight(approve);
  assert.equal(deadResult.exitCode, 2);
  assert.ok(deadResult.evidence.blockers
    .includes("mailbox_dead_letter_not_zero"));
  assert.equal(deadResult.evidence.mailbox.deadLetter, 1);
  assert.equal(dead.relay.count("POST", "/node/outstanding-check"), 0);

  for (const fence of [
    { state: "weird", epoch: 1 },
    { state: "released", epoch: "one" },
    "sealed",
    { state: "released", epoch: 1, recipientAgentId: IDS.nodeId },
  ]) {
    const checked = validateMailboxStatus(
      { version: 1, fence, counts: { pending: 0, claimed: 0, deadLetter: 0 } },
      IDS.recipientId);
    assert.equal(checked.code, "mailbox_fence_status_invalid",
      JSON.stringify(fence));
    assert.equal(checked.summary, undefined);
  }
  const released = harness(t, {
    relayScript: (relay) => {
      relay.fence = {
        state: "released", epoch: 3, recipientAgentId: IDS.recipientId,
      };
    },
  });
  assert.equal((await released.preflight(approve)).exitCode, 0);
  const sealed = harness(t, {
    relayScript: (relay) => {
      relay.fence = {
        state: "sealed", epoch: 3, recipientAgentId: IDS.recipientId,
      };
    },
  });
  const sealedResult = await sealed.preflight(approve);
  assert.ok(sealedResult.evidence.blockers.includes("mailbox_fence_present"));
});

// --- Finding 10: CLI blocker JSON, exit codes, redaction
test("F10 real CLI logger emits blockers; failures stay in 0/2/3", async (t) => {
  const h = harness(t);
  const lines = [];
  const log = createLogger((line) => lines.push(JSON.parse(line)));
  const blocked = await main(["preflight", "--config", h.configPath], {
    env: ENV, log, launcherOverrides: h.overrides,
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/pool/observe") {
        return { ok: true, status: 200, json: async () => poolObservation() };
      }
      return h.relay.fetch(url, options);
    },
  });
  assert.equal(blocked, 2);
  const line = lines.at(-1);
  assert.deepEqual(line.blockers, ["outstanding_check_write_not_approved"]);
  assert.equal(line.exactRunReady, "not_evaluated");
  assert.equal(line.outstandingCheckCalled, false);

  // Builder factory throw becomes a blocker, not an exit-1 throw.
  const throwing = harness(t, {
    extraOverrides: {
      durabilityBindingFactory: () => {
        const e = new Error("boom"); e.code = "C:\\secret\\path"; throw e;
      },
    },
  });
  const thrown = await throwing.preflight(approve);
  assert.equal(thrown.exitCode, 2);
  assert.ok(thrown.evidence.blockers.includes("durability_unavailable"));
  assert.ok(!JSON.stringify(thrown.evidence).includes("secret"));
});

test("F10 raw error codes normalized; log drops unsafe blockers", async (t) => {
  assert.equal(safeBlockerCode({ code: "/etc/passwd" }, "fallback_code"),
    "fallback_code");
  assert.equal(safeBlockerCode({ code: "pool_unavailable" }, "x"),
    "pool_unavailable");
  const line = JSON.parse(metadataLine({
    event: "preflight", blockers: ["ok_code", "/etc/passwd", "Bearer abc"],
    exactRunReady: "not_evaluated", outstandingCheckCalled: true,
  }));
  assert.deepEqual(line.blockers, ["ok_code"]);
  assert.equal(line.exactRunReady, "not_evaluated");
  // Mailbox transport throwing a raw path code surfaces only the
  // stable fallback in evidence.
  const h = harness(t);
  const { evidence } = await runPreflight({
    cfg: h.cfg, configPath: h.configPath, env: ENV, now: h.clock.now,
    overrides: h.overrides, ...approve,
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/pool/observe") {
        return {
          ok: true, status: 200,
          json: async () => poolObservation({}, h.clock),
        };
      }
      return {
        ok: false, status: 500,
        json: async () => ({ error: { code: "C:\\Users\\secret" } }),
      };
    },
  });
  assert.ok(evidence.blockers.includes("mailbox_fence_unavailable"));
  assert.ok(!JSON.stringify(evidence).includes("secret"));
});

test("F10 redaction failure returns minimal safe evidence, writes nothing", async (t) => {
  const h = harness(t, {
    extraOverrides: {
      // Every credential resolves to the helper digest, which the
      // evidence would otherwise carry as sha256Pinned.
      resolveCredential: () => h.helperSha256,
    },
  });
  const evidencePath = path.join(h.root, "evidence.json");
  const { exitCode, evidence } = await h.preflight({
    ...approve, evidencePath,
  });
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.includes("evidence_redaction_failed"));
  assert.equal(evidence.helper, null);
  assert.ok(!JSON.stringify(evidence).includes(h.helperSha256));
  assert.equal(fs.existsSync(evidencePath), false);
  // The Pool credential value joins the redaction deny-list once
  // resolved, exactly like the agent/node tokens.
  const h2 = harness(t);
  const built = buildProductionDependencies({
    cfg: h2.cfg, configPath: h2.configPath, capability: "observe",
    env: ENV, overrides: h2.overrides, now: h2.clock.now,
    fetchImpl: async () => ({
      ok: true, status: 200, json: async () => poolObservation({}, h2.clock),
    }),
  });
  await built.poolClient.observe();
  assert.ok(built.secretValues.includes(ENV.KANSO_POOL_TOKEN));
});

test("F10 safe-shaped canary secret never re-emitted on redaction failure", async (t) => {
  // Codex repro: the fake Pool token IS a shape-valid blocker
  // code, and the mailbox error returns that same canary as its
  // raw error.code. safeBlockerCode passes it on shape alone, so
  // the tainted blocker list must not be copied into the safe
  // record — the canary must be absent from the returned
  // evidence, the evidence file and the real CLI logger output.
  const canary = "pool_canary_token_7f3a";
  assert.match(canary, /^[a-z][a-z0-9_]{0,63}$/);
  assert.equal(safeBlockerCode({ code: canary }, "fallback_code"), canary);
  const h = harness(t);
  const env = { ...ENV, KANSO_POOL_TOKEN: canary };
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/pool/observe") {
      return {
        ok: true, status: 200,
        json: async () => poolObservation({}, h.clock),
      };
    }
    return {
      ok: false, status: 500,
      json: async () => ({ error: { code: canary } }),
    };
  };
  const evidencePath = path.join(h.root, "evidence.json");
  const { exitCode, evidence } = await runPreflight({
    cfg: h.cfg, configPath: h.configPath, env, fetchImpl,
    now: h.clock.now, overrides: h.overrides,
    evidencePath, ...approve,
  });
  assert.equal(exitCode, 2);
  assert.deepEqual(evidence.blockers, ["evidence_redaction_failed"]);
  assert.ok(!JSON.stringify(evidence).includes(canary));
  assert.equal(fs.existsSync(evidencePath), false);

  // Same scenario through the real CLI + real logger: the raw
  // log line carries only the hard-coded reason, never the
  // canary, and no evidence file is written.
  const lines = [];
  const log = createLogger((line) => lines.push(line));
  const cliEvidencePath = path.join(h.root, "cli-evidence.json");
  const cliExit = await main(
    ["preflight", "--config", h.configPath,
      "--evidence", cliEvidencePath,
      "--approve-outstanding-check-write"],
    { env, log, launcherOverrides: h.overrides, fetchImpl });
  assert.equal(cliExit, 2);
  assert.ok(lines.length > 0);
  assert.ok(!lines.join("\n").includes(canary));
  assert.deepEqual(JSON.parse(lines.at(-1)).blockers,
    ["evidence_redaction_failed"]);
  assert.equal(fs.existsSync(cliEvidencePath), false);
});

test("F10 Pool canary deny-listed at build even if Pool never observes", async (t) => {
  // Pool construction fails, so observe() never runs; the
  // mailbox returns the shape-valid canary as raw error.code.
  // Builder must already deny-list it: redaction fails closed
  // to the hard-coded reason in evidence, file and logger.
  const canary = "pool_canary_token_9b1c";
  const h = harness(t, {
    extraOverrides: {
      poolClientFactory: () => {
        const e = new Error("boom"); e.code = canary; throw e;
      },
    },
  });
  const env = { ...ENV, KANSO_POOL_TOKEN: canary };
  const built = buildProductionDependencies({
    cfg: h.cfg, configPath: h.configPath, capability: "observe",
    env, overrides: h.overrides, now: h.clock.now,
  });
  assert.equal(built.poolClient, null);
  assert.ok(built.secretValues.includes(canary));
  const fetchImpl = async () => ({ ok: false, status: 500,
    json: async () => ({ error: { code: canary } }) });
  const evidencePath = path.join(h.root, "evidence.json");
  const { exitCode, evidence } = await runPreflight({
    cfg: h.cfg, configPath: h.configPath, env, fetchImpl,
    now: h.clock.now, overrides: h.overrides, evidencePath, ...approve,
  });
  assert.equal(exitCode, 2);
  assert.deepEqual(evidence.blockers, ["evidence_redaction_failed"]);
  assert.ok(!JSON.stringify(evidence).includes(canary));
  assert.equal(fs.existsSync(evidencePath), false);
  const lines = [];
  const log = createLogger((line) => lines.push(line));
  const cliExit = await main(
    ["preflight", "--config", h.configPath, "--evidence", evidencePath,
      "--approve-outstanding-check-write"],
    { env, log, launcherOverrides: h.overrides, fetchImpl });
  assert.equal(cliExit, 2);
  assert.ok(!lines.join("\n").includes(canary));
  assert.deepEqual(JSON.parse(lines.at(-1)).blockers,
    ["evidence_redaction_failed"]);
  assert.equal(fs.existsSync(evidencePath), false);
  // Pool credential unresolvable: fail closed, raw code uncollected.
  const noPool = { ...ENV }; delete noPool.KANSO_POOL_TOKEN;
  const failed = await runPreflight({
    cfg: h.cfg, configPath: h.configPath, env: noPool, fetchImpl,
    now: h.clock.now, overrides: h.overrides, ...approve,
  });
  assert.equal(failed.exitCode, 2);
  assert.ok(failed.evidence.blockers
    .includes("credential_reference_unresolved"));
  assert.ok(!JSON.stringify(failed.evidence).includes(canary));
});
