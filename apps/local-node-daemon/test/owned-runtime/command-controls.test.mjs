// Owned command operator controls + close propagation
// (PR #133 findings 3/11): config re-read + fingerprint pin
// before staging, after staging and before every iteration;
// enabled:false/mode:disabled stops, drift holds, and a
// negative/throwing close propagates held/nonzero after
// bounded retries instead of exit 0.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOwnedCommand }
  from "../../src/owned-runtime/command.mjs";
import { createCloseHandler }
  from "../../src/owned-runtime/settlement-close.mjs";
import { createPathGuard }
  from "../../src/owned-runtime/path-guard.mjs";
import { loadConfigFile }
  from "../../src/owned-runtime/entrypoint-config.mjs";
import { commitConfigRevision }
  from "../../src/provision/finalize.mjs";
import { main } from "../../src/entrypoint.mjs";
import {
  makeHostGuard, makeWindowsFixture, SIM_OWNER_SID,
}
  from "../fixtures/windows-protector.mjs";

const baseCfg = () => ({
  version: 1, enabled: true, mode: "single_route",
  baseUrl: "https://relay.example",
  recipientAgentId: "44444444-4444-4444-8444-444444444444",
  registrationId: null,
  agentTokenEnv: "KANSO_RELAY_AGENT_TOKEN",
  nodeTokenEnv: "KANSO_RELAY_NODE_TOKEN",
  timeoutMs: 15000, stateDir: null, composition: null,
  gatekeeper: null,
  shadow: { intervalMs: 5000, senderAgentIds: [] },
  ownedRuntime: { version: 2, stateRoot: "/state", model: "model-a",
    policy: "workspace-write" },
});

function harness({ onStage, onRunOnce, closeImpl } = {}) {
  const cfg = baseCfg();
  let current = structuredClone(cfg);
  const calls = { stage: 0, runOnce: 0, close: 0 };
  const lines = [];
  const runtime = {
    async stage() {
      calls.stage += 1;
      onStage?.((next) => { current = next; }, structuredClone(cfg));
      return { ok: true, status: { launchId: "launch-1",
        registration: { registrationId: "reg-1" } },
        finalized: { configRevision: 1 }, finalConfig: null };
    },
    async runOnce() {
      calls.runOnce += 1;
      onRunOnce?.(calls.runOnce,
        (next) => { current = next; }, structuredClone(cfg));
      return { state: "idle", code: "idle" };
    },
    async close() {
      calls.close += 1;
      return closeImpl ? closeImpl(calls.close) : { ok: true };
    },
  };
  const run = (command = "run", extra = {}) => runOwnedCommand({
    cfg, env: {}, log: (f) => lines.push(f),
    identity: { mode: cfg.mode }, command,
    loadConfig: () => structuredClone(current),
    sleepImpl: async () => {},
    deps: { createRuntime: () => runtime, pollIntervalMs: 1,
      closeRetryDelayMs: 0 },
    ...extra,
  });
  return { cfg, calls, lines, run,
    setCurrent: (next) => { current = next; } };
}

test("config disabled during staging stops before first claim", async () => {
  const h = harness({ onStage: (set, cfg) => {
    cfg.enabled = false;
    set(cfg);
  } });
  assert.equal(await h.run("run"), 0);
  assert.equal(h.calls.runOnce, 0);
  assert.ok(h.lines.some((l) => l.state === "disabled"));
  assert.equal(h.calls.close, 1);
});

test("identity drift during staging holds before first claim", async () => {
  const h = harness({ onStage: (set, cfg) => {
    cfg.ownedRuntime.model = "model-b";
    set(cfg);
  } });
  assert.equal(await h.run("run-once"), 1);
  assert.equal(h.calls.runOnce, 0);
  assert.ok(h.lines.some((l) => l.code === "identity_changed"));
});

test("credential reference drift between iterations holds", async () => {
  const controller = new AbortController();
  const h = harness({ onRunOnce: (n, set, cfg) => {
    if (n === 1) {
      cfg.agentTokenEnv = "OTHER_TOKEN";
      set(cfg);
    }
  } });
  assert.equal(await h.run("run", { signal: controller.signal }), 1);
  assert.equal(h.calls.runOnce, 1);
  assert.ok(h.lines.some((l) => l.code === "identity_changed"));
});

test("mode disabled between iterations stops cleanly", async () => {
  const h = harness({ onRunOnce: (n, set, cfg) => {
    cfg.mode = "disabled";
    cfg.enabled = false;
    set(cfg);
  } });
  assert.equal(await h.run("run"), 0);
  assert.equal(h.calls.runOnce, 1);
  assert.ok(h.lines.some((l) => l.state === "disabled"));
});

test("negative close verdict propagates held after bounded retries", async () => {
  const h = harness({ closeImpl: () => ({ ok: false,
    code: "lease_release_refused", state: "unresolved",
    receipt: { launchId: "launch-1" } }) });
  assert.equal(await h.run("run-once"), 1);
  assert.equal(h.calls.close, 3);
  assert.ok(h.lines.some((l) => l.state === "held" &&
    l.code === "lease_release_refused" && l.closeAttempts === 3));
});

test("close exception propagates held, never exit 0", async () => {
  const h = harness({ closeImpl: () => {
    const e = new Error("close_boom");
    e.code = "close_boom";
    throw e;
  } });
  assert.equal(await h.run("run-once"), 1);
  assert.equal(h.calls.close, 3);
  assert.ok(h.lines.some((l) => l.code === "close_boom"));
});

test("close retry that settles on second attempt exits clean", async () => {
  const h = harness({ closeImpl: (n) => n === 1
    ? { ok: false, code: "settlement_unresolved", state: "unresolved" }
    : { ok: true, state: "closed" } });
  assert.equal(await h.run("run-once"), 0);
  assert.equal(h.calls.close, 2);
});

test("settlement close persists ownership receipt on release refusal", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-close-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = { launchId: "launch-9", agentId: "agent-1",
    localSessionSequence: 4, state: "unresolved",
    settlement: { unresolved: true, intendedTerminal: "closed",
      reason: "retire", attempts: 2 },
    child: { pid: 4242, creationIdentity: "vol1:file9" },
    lease: { leaseId: "pool-lease-9", epoch: 7, token: "secret" },
    registration: { registrationId: "reg-9" } };
  const state = { composition: null,
    supervisor: { record,
      retire: async () => ({ ok: false,
        code: "lease_release_refused", state: "unresolved" }) } };
  const close = createCloseHandler({ state,
    guard: makeHostGuard().guard, registryDir: dir, now: () => 1234 });
  const result = await close("retire");
  assert.equal(result.ok, false);
  assert.equal(result.code, "lease_release_refused");
  const receipt = JSON.parse(fs.readFileSync(
    join(dir, "ownership-receipt.json"), "utf8"));
  assert.equal(receipt.launchId, "launch-9");
  assert.equal(receipt.lease.leaseId, "pool-lease-9");
  assert.equal(receipt.lease.epoch, 7);
  assert.ok(!JSON.stringify(receipt).includes("secret"));
  assert.equal(receipt.settlement.attempts, 2);
});

test("quiesce failure and composition close exception hold", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-close-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = { launchId: "launch-10", agentId: "agent-1",
    localSessionSequence: 5, state: "active", settlement: null,
    child: null, lease: { leaseId: "l", epoch: 1 },
    registration: null };
  const state = { composition: { close() {
      const e = new Error("composition_close_failed");
      e.code = "composition_close_failed";
      throw e;
    } },
    supervisor: { record, retire: async () => {
      record.state = "unresolved";
      record.settlement = { unresolved: true, attempts: 1 };
      return { ok: false, code: "lease_quiesce_failed",
        state: "unresolved" };
    } } };
  const close = createCloseHandler({ state,
    guard: makeHostGuard().guard, registryDir: dir, now: () => 99 });
  const result = await close("retire");
  assert.equal(result.ok, false);
  assert.equal(result.code, "lease_quiesce_failed");
  assert.ok(fs.existsSync(join(dir, "ownership-receipt.json")));
});

test("windows manifest config loads only through qualified deps", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-manifest-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, "state");
  fs.mkdirSync(join(stateRoot, "config"), { recursive: true, mode: 0o700 });
  const fixture = makeWindowsFixture({ aliasFinalPath: true });
  const guard = createPathGuard({ platform: "win32",
    inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: true },
    durability: fixture.durabilityBinding });
  assert.equal(guard.claimable, true);
  const config = { version: 1, enabled: false, mode: "disabled",
    baseUrl: "https://relay.example",
    recipientAgentId: "44444444-4444-4444-8444-444444444444" };
  commitConfigRevision({ stateRoot, revision: 1, guard,
    files: { "config.json": `${JSON.stringify(config)}\n` } });
  const manifestPath = join(stateRoot, "config", "manifest.json");
  const ownedDeps = { platform: "win32",
    inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: true },
    durabilityBinding: fixture.durabilityBinding };
  // Qualified ownedDeps: loads through the guard (alias final
  // path normalized), via loadConfigFile and via main().
  const loaded = loadConfigFile(manifestPath, {}, ownedDeps);
  assert.equal(loaded.mode, "disabled");
  const lines = [];
  assert.equal(await main(["check-config", "--config", manifestPath],
    { env: {}, log: (f) => lines.push(f), ownedDeps }), 0);
  // Windows without qualified deps: refuses, never unguarded.
  assert.throws(
    () => loadConfigFile(manifestPath, {}, { platform: "win32" }),
    /windows_protected_path_unavailable/);
  assert.equal(await main(["check-config", "--config", manifestPath],
    { env: {}, log: (f) => lines.push(f),
      ownedDeps: { platform: "win32" } }), 1);
});

test("entrypoint propagates owned close exception as nonzero", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-entry-close-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: "44444444-4444-4444-8444-444444444444",
    ownedRuntime: {
      version: 2, stateRoot: join(dir, "state"),
      nodeId: "55555555-5555-4555-8555-555555555555",
      accountId: "acct-sim",
      accountGroups: [{ groupId: "group-a",
        binding: "44444444-4444-4444-8444-444444444444",
        stateRoot: join(dir, "group-a"), enabled: true,
        accounts: [{ accountId: "acct-sim", label: "sim",
          home: join(dir, "group-a", "accounts", "acct-sim"),
          enabled: true }] }],
      homeIdentity: "vol1:file42", accountHomeIdentity: "acct-home-a",
      homeRef: "codex-home-a", workspaceRef: "side-project",
      homeBareName: ".codex-2",
      codexHome: join(dir, "group-a", "accounts", "acct-sim"),
      cwd: "/local/workspace/project", executable: "/sim/codex",
      model: "model-a", allowedModels: ["model-a"],
      policy: { sandbox: "workspace-write", approval: "on-request",
        networkAccess: false, mcpServers: [] },
      providerVersionPin: "codex-1.2.3+sha256:abc",
      approveOutstandingCheckWrite: true,
    },
  }));
  let closeCalls = 0;
  const lines = [];
  const code = await main(["run-once", "--config", configPath], {
    env: { KANSO_RELAY_AGENT_TOKEN: "sim-agent-token" },
    log: (f) => lines.push(f),
    sleepImpl: async () => {},
    ownedDeps: {
      closeRetryDelayMs: 0,
      createRuntime: () => ({
        stage: async () => ({ ok: true,
          status: { launchId: "launch-1",
            registration: { registrationId: "reg-1" } },
          finalized: { configRevision: 1 }, finalConfig: null }),
        runOnce: async () => ({ state: "acked", code: "acked" }),
        close: async () => {
          closeCalls += 1;
          const e = new Error("close_boom");
          e.code = "close_boom";
          throw e;
        },
      }),
    },
  });
  assert.equal(code, 1);
  assert.equal(closeCalls, 3);
  assert.ok(lines.some((l) => l.state === "held" &&
    l.code === "close_boom"));
});
