// Worker D integration: supervisor reservation contract,
// default quota probe (qualified=false, claimable locked),
// account CLI over config v2 through the entrypoint.
// Simulated only: temp dirs, fake child adapter, no real
// account, login, home credential or process.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../../src/entrypoint.mjs";
import { createOwnedRuntime } from "../../src/owned-runtime/wiring.mjs";
import { createDefaultQuotaProbe }
  from "../../src/owned-runtime/default-quota-probe.mjs";
import { AccountGroupRegistry }
  from "../../src/owned-runtime/account-group-registry.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { SIM_POLICY } from "./simulated-child.mjs";
import { isolateMachineCatalog }
  from "../fixtures/machine-catalog-profile.mjs";

const RECIPIENT = "11111111-1111-4111-8111-111111111111";
const NODE_ID = "22222222-2222-4222-8222-222222222222";
const env = { KANSO_RELAY_AGENT_TOKEN: "sim-agent-token",
  KANSO_RELAY_NODE_TOKEN: "sim-node-token" };

function fixture(t) {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "acct-integration-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  isolateMachineCatalog(t);
  const groupRoot = path.join(dir, "group-a");
  const home = path.join(groupRoot, "accounts", "acct-a");
  fs.mkdirSync(home, { recursive: true });
  const raw = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: RECIPIENT,
    ownedRuntime: {
      version: 2, stateRoot: path.join(dir, "state"),
      nodeId: NODE_ID, accountId: "acct-a",
      accountGroups: [{ groupId: "group-a", label: "A",
        binding: RECIPIENT, stateRoot: groupRoot, enabled: true,
        accounts: [{ accountId: "acct-a", label: "sim a",
          home, enabled: true }] }],
      homeIdentity: "vol1:file42",
      accountHomeIdentity: "acct-home-a",
      homeRef: "codex-home-a", workspaceRef: "side-project",
      homeBareName: ".codex-2", codexHome: home,
      cwd: dir, executable: "/sim/codex",
      model: "model-a", allowedModels: ["model-a"],
      policy: SIM_POLICY,
      providerVersionPin: "codex-1.2.3+sha256:abc",
      approveOutstandingCheckWrite: false,
    },
  };
  const configPath = path.join(dir, "config.json");
  // Operator config is owner-only: CLI commits publish
  // through the protected-path guard.
  fs.writeFileSync(configPath, JSON.stringify(raw, null, 2),
    { mode: 0o600 });
  return { dir, groupRoot, home, raw, configPath };
}

test("entrypoint account/group CLI over config v2, redacted", async (t) => {
  const fx = fixture(t);
  const out = [];
  const run = (argv) => main(argv, { env, log: () => {},
    writeOutput: () => {}, writeText: (v) => out.push(v) });

  assert.equal(await run(["account", "status",
    "--config", fx.configPath, "--json"]), 0);
  const status = JSON.parse(out.join(""));
  assert.equal(status.groups[0].accounts[0].accountId, "acct-a");
  assert.equal(status.groups[0].accounts[0].status,
    "login_required");
  assert.equal(status.groups[0].accounts[0].claimableQuota, false);
  assert.equal(JSON.stringify(status).includes(fx.home), false);

  out.length = 0;
  const groupBRoot = path.join(fx.dir, "group-b");
  assert.equal(await run(["group", "add", "--config",
    fx.configPath, "--label", "Project B", "--binding",
    "relay-b", "--state-root", groupBRoot]), 0);
  const groupB = out.join("").split(/\s+/)[0];
  assert.ok(groupB.startsWith("grp-"));
  assert.ok(fs.existsSync(groupBRoot));

  out.length = 0;
  assert.equal(await run(["account", "add", "--config",
    fx.configPath, "--group", groupB, "--label", "sim b"]), 0);
  assert.match(out.join(""), /login_required/);
  const committed = JSON.parse(
    fs.readFileSync(fx.configPath, "utf8"));
  const groups = committed.ownedRuntime.accountGroups;
  assert.equal(groups.length, 2);
  const added = groups[1].accounts[0];
  assert.ok(added.home.startsWith(groupBRoot));
  assert.ok(fs.existsSync(added.home));
  // Group A declaration untouched by group B changes.
  assert.deepEqual(groups[0].accounts.map((a) => a.accountId),
    ["acct-a"]);
  // Whole config still validates after CLI commits.
  validateRelayConfig(committed, env);

  out.length = 0;
  assert.equal(await run(["account", "disable", "--config",
    fx.configPath, "--account", added.accountId]), 0);
  const afterDisable = JSON.parse(
    fs.readFileSync(fx.configPath, "utf8"));
  assert.equal(afterDisable.ownedRuntime
    .accountGroups[1].accounts[0].enabled, false);

  out.length = 0;
  assert.equal(await run(["account", "remove", "--config",
    fx.configPath, "--account", added.accountId]), 0);
  assert.equal(fs.existsSync(added.home), false); // archived
  const afterRemove = JSON.parse(
    fs.readFileSync(fx.configPath, "utf8"));
  assert.equal(afterRemove.ownedRuntime
    .accountGroups[1].accounts.length, 0);

  // Removing the declared current account refuses at
  // whole-config validation; config stays intact.
  out.length = 0;
  assert.equal(await run(["account", "remove", "--config",
    fx.configPath, "--account", "acct-a"]), 1);
  const intact = JSON.parse(fs.readFileSync(fx.configPath, "utf8"));
  assert.equal(intact.ownedRuntime.accountGroups[0]
    .accounts.length, 1);
});

test("default probe unqualified; wiring claimable locked", async (t) => {
  const fx = fixture(t);
  const cfg = validateRelayConfig(fx.raw, env);
  let spawns = 0;
  const childAdapter = { async createSuspended() {
    spawns += 1; throw new Error("must_not_spawn"); } };
  const registry = new AccountGroupRegistry(
    { groups: cfg.ownedRuntime.accountGroups });
  const probe = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, childAdapter, env });
  assert.equal(probe.qualified, false);

  // Even with deps.claimable, the unqualified default probe
  // keeps production claimable=false; stage refuses before
  // any spawn (setup incomplete here, still no spawn).
  const runtime = createOwnedRuntime({ cfg, env,
    deps: { claimable: true, childAdapter } });
  assert.equal(runtime.claimable, false);
  assert.equal(runtime.status().quotaProbeQualified, false);
  assert.equal(runtime.status().claimable, false);
  await assert.rejects(runtime.stage(),
    /owned_setup_incomplete|account_group_claimable_locked/);
  assert.equal(spawns, 0);
});

test("default probe: lock held refuses, child exit verified", async (t) => {
  const fx = fixture(t);
  const cfg = validateRelayConfig(fx.raw, env);
  const registry = new AccountGroupRegistry(
    { groups: cfg.ownedRuntime.accountGroups });
  registry.load();
  // Reservation lock present: probe refuses quota_unknown
  // and never spawns a second owner for the home.
  const lockDir = path.join(fx.groupRoot, "reservations");
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "acct-a.lock"), "{}\n");
  let spawns = 0;
  const probe = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, env,
    childAdapter: { async createSuspended() {
      spawns += 1; throw new Error("must_not_spawn"); } },
  });
  await assert.rejects(
    probe({ accountId: "acct-a" }), /quota_unknown/);
  assert.equal(spawns, 0);
  fs.unlinkSync(path.join(lockDir, "acct-a.lock"));

  // Simulated app-server child speaking NDJSON: probe reads
  // account + rate limits, terminates and verifies exit,
  // lock released afterwards.
  const { PassThrough } = await import("node:stream");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const calls = [];
  stdin.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (!frame.id) continue;
      const result = frame.method === "initialize"
        ? { userAgent: "codex/1.2.3" }
        : frame.method === "account/read"
          ? { account: { type: "chatgpt",
              email: "sim@example.com" },
              requiresOpenaiAuth: true }
          : { rateLimits: {
              primary: { usedPercent: 20,
                windowDurationMins: 300, resetsAt: null },
              secondary: { usedPercent: 10,
                windowDurationMins: 10_080, resetsAt: null } } };
      stdout.write(`${JSON.stringify(
        { jsonrpc: "2.0", id: frame.id, result })}\n`);
    }
  });
  const child = { pid: 4243, creationIdentity: "probe-sim",
    suspended: true, jobAssigned: true, stdin, stdout,
    async resume() { calls.push("resume"); },
    async terminateTree() { calls.push("terminateTree"); },
    async verifyExit() { calls.push("verifyExit"); return true; } };
  const probe2 = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, env,
    childAdapter: { async createSuspended(spec) {
      calls.push(["spawn", spec.codexHome]);
      return child; } },
  });
  const snapshot = await probe2({ accountId: "acct-a" });
  assert.equal(snapshot.status, "available");
  assert.equal(snapshot.remainingPercent, 80);
  assert.equal(snapshot.identityVerdict, "unregistered");
  assert.deepEqual(calls.map((c) => Array.isArray(c) ? c[0] : c),
    ["spawn", "resume", "terminateTree", "verifyExit"]);
  assert.equal(calls[0][1], fx.home);
  assert.equal(fs.existsSync(
    path.join(lockDir, "acct-a.lock")), false);
});

// Synthetic NDJSON app-server child for the real default
// probe factory; verifyExit verdict is caller-controlled.
async function ndjsonProbeChild(pid, verifyExit) {
  const { PassThrough } = await import("node:stream");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.on("data", (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (!frame.id) continue;
      const result = frame.method === "initialize"
        ? { userAgent: "codex/1.2.3" }
        : frame.method === "account/read"
          ? { account: { type: "chatgpt",
              email: "sim@example.com" },
              requiresOpenaiAuth: true }
          : { rateLimits: {
              primary: { usedPercent: 20,
                windowDurationMins: 300, resetsAt: null },
              secondary: { usedPercent: 10,
                windowDurationMins: 10_080, resetsAt: null } } };
      stdout.write(`${JSON.stringify(
        { jsonrpc: "2.0", id: frame.id, result })}\n`);
    }
  });
  return { pid, creationIdentity: `probe-sim-${pid}`,
    suspended: true, jobAssigned: true, stdin, stdout,
    async resume() {},
    async terminateTree() {},
    verifyExit };
}

test("default probe: unverified exit keeps lock + receipt", async (t) => {
  const fx = fixture(t);
  const cfg = validateRelayConfig(fx.raw, env);
  const registry = new AccountGroupRegistry(
    { groups: cfg.ownedRuntime.accountGroups });
  registry.load();
  let spawns = 0;
  let exitVerified = false;
  const childAdapter = { async createSuspended() {
    spawns += 1;
    return ndjsonProbeChild(4300 + spawns,
      async () => exitVerified);
  } };
  const probe = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, env, childAdapter });
  const lockPath = path.join(
    fx.groupRoot, "reservations", "acct-a.lock");
  const receiptPath = path.join(fx.groupRoot, "reservations",
    "acct-a.probe-unresolved.json");

  await assert.rejects(probe({ accountId: "acct-a" }),
    /probe_child_exit_unverified/);
  assert.equal(spawns, 1);
  // Lock retained + durable receipt naming the exact child
  // + account quarantined in the registry.
  assert.equal(fs.existsSync(lockPath), true);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  assert.equal(receipt.state, "unresolved");
  assert.equal(receipt.reason, "probe_child_exit_unverified");
  assert.equal(receipt.accountId, "acct-a");
  assert.equal(receipt.childCreated, true);
  assert.deepEqual(receipt.child,
    { pid: 4301, creationIdentity: "probe-sim-4301" });
  assert.equal(registry.status()[0].accounts[0].status,
    "quarantined");
  // No second probe spawns over the unresolved child —
  // neither through this factory nor a fresh one reading
  // the durable receipt — and no session can reserve.
  await assert.rejects(probe({ accountId: "acct-a" }),
    /probe_child_exit_unverified/);
  const probe2 = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, env, childAdapter });
  await assert.rejects(probe2({ accountId: "acct-a" }),
    /probe_child_exit_unverified/);
  assert.equal(spawns, 1);
  assert.equal(registry.reserve(
    { binding: RECIPIENT, launchId: "launch-x" }).ok, false);
  assert.equal(spawns, 1);

  // Once that exact child's exit verifies, receipt + lock
  // clear and a fresh probe may spawn again.
  exitVerified = true;
  const snapshot = await probe({ accountId: "acct-a" });
  assert.equal(snapshot.status, "available");
  assert.equal(spawns, 2);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(receiptPath), false);
});

test("default probe: ambiguous creation retains ownership", async (t) => {
  const fx = fixture(t);
  const cfg = validateRelayConfig(fx.raw, env);
  const registry = new AccountGroupRegistry(
    { groups: cfg.ownedRuntime.accountGroups });
  registry.load();
  let spawns = 0;
  const probe = createDefaultQuotaProbe({
    registry, owned: cfg.ownedRuntime, env,
    childAdapter: { async createSuspended() {
      spawns += 1;
      // No handle, no no-child proof: a child may exist.
      throw Object.assign(new Error("native_spawn_failed"),
        { code: "native_spawn_failed" });
    } },
  });
  const lockPath = path.join(
    fx.groupRoot, "reservations", "acct-a.lock");
  const receiptPath = path.join(fx.groupRoot, "reservations",
    "acct-a.probe-unresolved.json");
  await assert.rejects(probe({ accountId: "acct-a" }),
    /native_spawn_failed/);
  assert.equal(spawns, 1);
  assert.equal(fs.existsSync(lockPath), true);
  const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
  assert.equal(receipt.state, "unresolved");
  assert.equal(receipt.reason, "probe_child_creation_ambiguous");
  assert.equal(receipt.childCreated, "unknown");
  assert.equal(receipt.child, null);
  assert.equal(registry.status()[0].accounts[0].status,
    "quarantined");
  await assert.rejects(probe({ accountId: "acct-a" }),
    /probe_child_exit_unverified/);
  assert.equal(registry.reserve(
    { binding: RECIPIENT, launchId: "launch-y" }).ok, false);
  assert.equal(spawns, 1);
});
