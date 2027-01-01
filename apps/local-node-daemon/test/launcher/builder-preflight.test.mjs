// Production builder + capability-limited preflight: wiring from
// config, fail-closed blockers (binding_changed,
// env_provenance_unknown, helper drift, credential references),
// outstanding-check disclosed-write discipline, evidence
// redaction, and exit codes 0/2/3 through the entrypoint.
// Simulated data only; no claim/submit/ACK/fence/CAS anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { main } from "../../src/entrypoint.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { buildProductionDependencies } from "../../src/launcher/builder.mjs";
import { runPreflight } from "../../src/launcher/preflight.mjs";
import { assertEvidenceRedacted } from "../../src/launcher/evidence.mjs";
import {
  ENV, FakeClock, FakeNativeTransport, IDS, MockRelay, fakeFetch,
  setupLauncher, simulatedDurabilityOverrides,
} from "./fixtures.mjs";

function harness(t, {
  mutate, registration, transportScript = {}, poolBody = null,
  provisionJournal = true,
} = {}) {
  const setup = setupLauncher(t, { mutate, registration, provisionJournal });
  const clock = new FakeClock();
  const relay = new MockRelay({ clock });
  const { fetchImpl, calls } = fakeFetch({ relay, poolBody, clock });
  const transports = [];
  const overrides = {
    ...simulatedDurabilityOverrides(setup.durability),
    nativeTransportFactory: (opts) => {
      const transport = new FakeNativeTransport(opts, transportScript);
      transports.push(transport);
      return transport;
    },
  };
  const cfg = validateRelayConfig(
    JSON.parse(fs.readFileSync(setup.configPath, "utf8")), ENV);
  const preflight = (opts = {}) => runPreflight({
    cfg, configPath: setup.configPath, env: ENV, fetchImpl,
    now: clock.now, overrides, ...opts,
  });
  return { ...setup, clock, relay, calls, cfg, overrides, preflight, transports };
}

test("builder wires run dependencies from config, no blockers", (t) => {
  const h = harness(t);
  const built = buildProductionDependencies({
    cfg: h.cfg, configPath: h.configPath, capability: "run",
    env: ENV, overrides: h.overrides,
  });
  assert.deepEqual(built.blockers, []);
  assert.equal(built.dependencies.poolAuthority.constructor.name,
    "PoolObserveClient");
  assert.equal(built.dependencies.nativeTransport.available, true);
  assert.equal(built.registration.registrationId, IDS.registrationId);
  assert.equal(built.env.KANSO_RELAY_AGENT_TOKEN, ENV.KANSO_RELAY_AGENT_TOKEN);
  assert.equal(built.observeClient, null);
});

test("observe capability has no claim/submit/ACK/fence ports", (t) => {
  const h = harness(t);
  const built = buildProductionDependencies({
    cfg: h.cfg, configPath: h.configPath, capability: "observe",
    env: ENV, overrides: h.overrides,
  });
  assert.deepEqual(Object.keys(built.observeClient).sort(),
    ["health", "mailboxFence", "outstandingCheck"]);
  for (const m of ["claimOne", "ack", "renew", "deferAttempt",
    "confirmDisposition", "submitEvidence", "requestAdmission"]) {
    assert.equal(built.observeClient[m], undefined, m);
  }
  assert.equal(built.dependencies, null);
});

test("preflight pass: exit 0, outstanding once, evidence clean", async (t) => {
  const h = harness(t);
  const evidencePath = path.join(h.root, "evidence.json");
  const { exitCode, evidence } = await h.preflight({
    approveOutstandingCheckWrite: true, evidencePath,
  });
  assert.equal(exitCode, 0);
  assert.equal(evidence.preFenceReady, true);
  assert.equal(evidence.exactRunReady, "not_evaluated");
  assert.deepEqual(evidence.blockers, []);
  assert.equal(evidence.outstanding.called, true);
  assert.equal(evidence.outstanding.count, 0);
  assert.equal(evidence.outstanding.routeEpoch, 2);
  assert.ok(evidence.journal.journalId);
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 1);
  assert.equal(h.relay.count("POST", "/queue/claim"), 0);
  assert.equal(h.relay.count("POST", "/queue/ack"), 0);
  assert.ok(h.calls.every((c) =>
    !/claim|ack|renew|mailbox-fence$/.test(c) ||
    c === "GET /queue/mailbox-fence"));
  const written = fs.readFileSync(evidencePath, "utf8");
  assert.deepEqual(JSON.parse(written).blockers, []);
  for (const secret of Object.values(ENV)) {
    assert.ok(!written.includes(secret), "evidence leaks a secret");
  }
  assert.ok(!written.includes(h.root), "evidence leaks a path");
  assert.ok(!written.includes("thread-1"), "evidence leaks raw thread ref");
});

test("without approval flag: outstanding not called, blocker", async (t) => {
  const h = harness(t);
  const { exitCode, evidence } = await h.preflight();
  assert.equal(exitCode, 2);
  assert.deepEqual(evidence.blockers,
    ["outstanding_check_write_not_approved"]);
  assert.equal(evidence.outstanding.called, false);
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
});

test("envProvenance unknown blocks, no waiver, no outstanding", async (t) => {
  const h = harness(t, { transportScript: { envProvenance: "unknown" } });
  const { exitCode, evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.includes("env_provenance_unknown"));
  assert.equal(evidence.helper.envProvenance, "unknown");
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
});

test("binding_changed fixture blocks; predecessor never inherited", async (t) => {
  const h = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.binding = {
        status: "binding_changed",
        predecessorRegistrationId:
          "99999999-9999-4999-8999-999999999999",
      };
    },
  });
  const { exitCode, evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.includes("binding_changed"));
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
  // Declaring the current registration as its own predecessor is
  // inheritance and blocks even with status approved.
  const h2 = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.binding = {
        status: "approved",
        predecessorRegistrationId: IDS.registrationId,
      };
    },
  });
  const built = buildProductionDependencies({
    cfg: h2.cfg, configPath: h2.configPath, capability: "run",
    env: ENV, overrides: h2.overrides,
  });
  assert.ok(built.blockers.includes("binding_changed"));
});

test("helper hash drift and unqualified helper fail closed", async (t) => {
  const h = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.helper.sha256 =
        `sha256:${"0".repeat(64)}`;
    },
  });
  const { evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.ok(evidence.blockers.includes("helper_hash_mismatch"));
  const h2 = harness(t, {
    mutate: (raw) => { raw.composition.launcher.helper.qualified = false; },
  });
  const built = buildProductionDependencies({
    cfg: h2.cfg, configPath: h2.configPath, capability: "run",
    env: ENV, overrides: h2.overrides,
  });
  assert.ok(built.blockers.includes("native_unqualified"));
});

test("registration cache mismatch and credential reference block", async (t) => {
  const h = harness(t, { registration: { providerThreadRef: "thread-2" } });
  const { evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.ok(evidence.blockers.includes("expected_binding_mismatch"));
  const h2 = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.credentials.nodeTokenRef = {
        kind: "dpapi-file", path: "/state/node-token.dpapi",
      };
    },
  });
  const built = buildProductionDependencies({
    cfg: h2.cfg, configPath: h2.configPath, capability: "observe",
    env: ENV, overrides: h2.overrides,
  });
  // DPAPI reference on a non-Windows host resolves nowhere.
  assert.ok(built.blockers.includes("credential_reference_unresolved"));
  assert.equal(built.observeClient, null);
});

test("missing journal blocks; preflight never provisions", async (t) => {
  const h = harness(t, { provisionJournal: false });
  const { exitCode, evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.some((b) =>
    b.includes("journal") || b.includes("anchor")));
  assert.equal(fs.existsSync(path.join(h.root, "state", "journal")), false);
});

test("evidence redaction guard rejects planted secrets", () => {
  assert.throws(
    () => assertEvidenceRedacted({ note: "agent-token" }, ["agent-token"]),
    (err) => err.code === "evidence_redaction_failed");
  assert.throws(
    () => assertEvidenceRedacted({ note: "Bearer abcdefgh12345678" }, []),
    (err) => err.code === "evidence_redaction_failed");
});

test("entrypoint preflight exit codes 0/2/3", async (t) => {
  const h = harness(t);
  const lines = [];
  const log = (f) => lines.push(f);
  const relayFetch = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/pool/observe") {
      const { poolObservation } = await import("./fixtures.mjs");
      return {
        ok: true, status: 200,
        json: async () => poolObservation({}),
      };
    }
    return h.relay.fetch(url, options);
  };
  const code = await main(
    ["preflight", "--config", h.configPath,
      "--approve-outstanding-check-write",
      "--evidence", path.join(h.root, "ev.json")],
    { env: ENV, fetchImpl: relayFetch, log, launcherOverrides: h.overrides });
  assert.equal(code, 0);
  assert.equal(lines.at(-1).event, "preflight");
  assert.equal(lines.at(-1).state, "pre_fence_ready");
  const blocked = await main(
    ["preflight", "--config", h.configPath],
    { env: ENV, fetchImpl: relayFetch, log, launcherOverrides: h.overrides });
  assert.equal(blocked, 2);
  const badPath = path.join(h.root, "bad.json");
  fs.writeFileSync(badPath, JSON.stringify({ version: 2, mode: "single_route" }));
  const invalid = await main(["preflight", "--config", badPath],
    { env: ENV, fetchImpl: relayFetch, log });
  assert.equal(invalid, 3);
  assert.equal(h.relay.count("POST", "/queue/claim"), 0);
});

test("disabled preflight makes no network or helper call", async (t) => {
  const h = harness(t, {
    mutate: (raw) => { raw.enabled = false; },
  });
  const { exitCode, evidence } = await h.preflight({
    approveOutstandingCheckWrite: true,
  });
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.includes("daemon_not_enabled"));
  assert.deepEqual(h.calls, []);
  assert.equal(h.transports[0].calls.length, 0);
});

test("entrypoint run with binding_changed holds before claim", async (t) => {
  const h = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.binding = { status: "binding_changed" };
    },
  });
  const lines = [];
  const code = await main(["run-once", "--config", h.configPath], {
    env: ENV,
    fetchImpl: async () => { throw new Error("no network expected"); },
    log: (f) => lines.push(f),
    launcherOverrides: h.overrides,
  });
  assert.equal(code, 1);
  assert.equal(lines.at(-1).code, "binding_changed");
  assert.equal(h.relay.count("POST", "/queue/claim"), 0);
});
