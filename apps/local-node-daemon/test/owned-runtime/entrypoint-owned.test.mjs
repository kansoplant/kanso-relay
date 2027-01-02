// Entrypoint-level simulated integration, Slice A: config
// v2 account groups, no Pool. Claim path is locked
// (claimable=false) until Slice B's qualified probe, so
// run-once holds with account_group_claimable_locked and
// nothing spawns, registers or claims.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/entrypoint.mjs";
import { MockRelay, FakeClock, IDS }
  from "../composition/mock-relay.mjs";
import { MockCodexSeam, makeRegistration }
  from "../../src/codex-b/mock-seam.mjs";
import { makeSimulatedChild, SIM_POLICY }
  from "./simulated-child.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import { entrypointDepsForHost }
  from "../fixtures/windows-protector.mjs";

const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const shaHex = (data) =>
  createHash("sha256").update(data).digest("hex");

function setup(t, { approve = true, grantExpiresAtMs = null } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-entry-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = new FakeClock();
  const relay = new MockRelay({ clock });
  relay.providerSessionRef = "thread-1";
  relay.providerThreadRef = "thread-1";
  const stateRoot = join(dir, "state");
  const helperPath = join(dir, "helper.bin");
  fs.writeFileSync(helperPath, "simulated-helper");
  const env = {
    KANSO_RELAY_AGENT_TOKEN: relay.agentToken,
    KANSO_RELAY_NODE_TOKEN: relay.nodeToken,
    KANSO_REGISTRATION_GRANT: "simulated-grant-token",
  };
  const setupSpec = {
    schemaVersion: 1, kind: "local_node_daemon_setup_spec",
    stateRoot, recipientAgentId: IDS.recipientId,
    helper: { path: helperPath, sha256: sha("simulated-helper") },
    credentials: {
      agentTokenRef: { kind: "env", name: "KANSO_RELAY_AGENT_TOKEN" },
      nodeTokenRef: { kind: "env", name: "KANSO_RELAY_NODE_TOKEN" },
    },
  };
  const setupPath = join(dir, "setup.json");
  fs.writeFileSync(setupPath, JSON.stringify(setupSpec));
  const groupRoot = join(dir, "group-a");
  const accountHome = join(groupRoot, "accounts", "acct-sim");
  fs.mkdirSync(accountHome, { recursive: true });
  const ownedConfig = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    ownedRuntime: {
      version: 2, stateRoot, nodeId: IDS.nodeId,
      accountId: "acct-sim",
      accountGroups: [{ groupId: "group-a",
        binding: IDS.recipientId, stateRoot: groupRoot,
        enabled: true,
        accounts: [{ accountId: "acct-sim", label: "sim",
          home: accountHome, enabled: true }] }],
      homeIdentity: "vol1:file42",
      accountHomeIdentity: "acct-home-a",
      homeRef: "codex-home-a", workspaceRef: "side-project",
      homeBareName: ".codex-2",
      codexHome: accountHome,
      cwd: "/local/workspace/project",
      executable: "/sim/codex",
      model: "model-a", allowedModels: ["model-a"],
      policy: SIM_POLICY,
      providerVersionPin: "codex-1.2.3+sha256:abc",
      registrationGrant: {
        credentialRef: { kind: "env", name: "KANSO_REGISTRATION_GRANT" },
        expiresAtMs: grantExpiresAtMs ?? clock.now() + 600_000,
        grantId: "grant-sim-1",
      },
      childAdapter: { path: helperPath,
        sha256: sha("simulated-helper"), qualified: false },
      approveOutstandingCheckWrite: approve,
    },
  };
  const configPath = join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(ownedConfig));

  const { child, childAdapter, server } = makeSimulatedChild({
    onTurnStart: (frame, srv, turnId) => {
      // Approval arrives BEFORE the turn/start response.
      srv.emitApproval({ turnId });
    },
  });
  const seam = new MockCodexSeam({
    registration: makeRegistration({
      recipientId: IDS.recipientId, generation: 3,
      threadId: "thread-1", homeIdentity: "vol1:file42",
      workspaceCwd: "/local/workspace/project", model: "model-a",
      allowedModels: ["model-a"], policy: SIM_POLICY,
    }),
    snapshot: { threadId: "thread-1", homeIdentity: "vol1:file42" },
  });
  const leaseCalls = [];
  const registrationPosts = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/delivery-registrations") {
      const body = JSON.parse(options.body);
      registrationPosts.push({ body,
        auth: options.headers?.authorization });
      return {
        ok: true, status: 200,
        json: async () => ({
          registrationId: IDS.registrationId,
          nodeId: IDS.nodeId,
          recipientAgentId: IDS.recipientId,
          providerKind: "codex",
          sessionGeneration: 7, registrationGeneration: 3,
          accountHomeIdentityHash: shaHex("acct-home-a"),
          providerThreadRefHash: shaHex("thread-1"),
          status: "active", launchId: body.launchId,
          idempotentReplay: false,
        }),
      };
    }
    return relay.fetch(url, options);
  };
  const lines = [];
  // On a Windows host the simulated qualified boundary is
  // injected for provision + owned runtime (production
  // injects the native binding); POSIX hosts need neither.
  const hostDeps = entrypointDepsForHost(setupSpec, ownedConfig);
  // Spec/config files were written before the ACL owner was
  // declared for Windows; rewrite with the final shapes.
  fs.writeFileSync(setupPath, JSON.stringify(setupSpec));
  fs.writeFileSync(configPath, JSON.stringify(ownedConfig));
  const deps = {
    env, fetchImpl, log: (f) => lines.push(f),
    writeOutput: () => {},
    ...(hostDeps.provisionDeps
      ? { provisionDeps: hostDeps.provisionDeps } : {}),
    ownedDeps: {
      ...(hostDeps.ownedDeps ?? {}),
      childAdapter,
      rolloutReader: {
        available: true,
        describe: () => ({
          repository: UPSTREAM_PIN.repository,
          revision: UPSTREAM_PIN.revision,
          features: UPSTREAM_PIN.features, nativeLinked: true,
        }),
        rolloutState: (args) => seam.rolloutState(args),
        observeReceipt: (args) => seam.observeReceipt(args),
        verifyProcess: (args) => seam.verifyProcess(args),
        readThread: (args) => seam.readThread(args),
      },
      now: clock.now,
      setTimer: (fn, ms) => {
        const timer = { fn, ms, unref() {} };
        return timer;
      },
      clearTimer: () => {},
    },
  };
  return { dir, clock, relay, stateRoot, setupPath, configPath,
    env, deps, lines, server, child, seam, leaseCalls,
    registrationPosts };
}

test("owned run-once holds claimable_locked in Slice A, claims nothing", async (t) => {
  const ctx = setup(t);
  assert.equal(await main(["provision", "--setup", ctx.setupPath],
    ctx.deps), 0);
  const entry = ctx.relay.seedMessage("hello owned runtime");
  const code = await main(
    ["run-once", "--config", ctx.configPath,
      "--approve-outstanding-check-write"], ctx.deps);
  assert.equal(code, 1, JSON.stringify(ctx.lines));
  assert.ok(ctx.lines.some(
    (l) => l.code === "account_group_claimable_locked"));
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.registrationPosts.length, 0);
  assert.equal(ctx.server.frames.length, 0);
});

test("owned run-once without outstanding approval never claims", async (t) => {
  const ctx = setup(t, { approve: false });
  assert.equal(await main(["provision", "--setup", ctx.setupPath],
    ctx.deps), 0);
  const entry = ctx.relay.seedMessage("must not claim");
  const code = await main(["run-once", "--config", ctx.configPath],
    ctx.deps);
  assert.equal(code, 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "pending");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.relay.count("POST", "/node/outstanding-check"), 0);
  assert.ok(ctx.lines.some(
    (l) => l.code === "account_group_claimable_locked"));
});

test("owned run-once with expired grant refuses before registration claim", async (t) => {
  const ctx = setup(t, { grantExpiresAtMs: 1 });
  assert.equal(await main(["provision", "--setup", ctx.setupPath],
    ctx.deps), 0);
  ctx.relay.seedMessage("must not claim");
  const code = await main(
    ["run-once", "--config", ctx.configPath,
      "--approve-outstanding-check-write"], ctx.deps);
  assert.equal(code, 1);
  assert.equal(ctx.registrationPosts.length, 0);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});

test("owned run-once default adapters fail closed without setup", async (t) => {
  const ctx = setup(t);
  // No provision: setup manifest missing, nothing spawns/claims.
  const code = await main(
    ["run-once", "--config", ctx.configPath,
      "--approve-outstanding-check-write"],
    { env: ctx.env, fetchImpl: ctx.deps.fetchImpl,
      log: ctx.deps.log, writeOutput: () => {} });
  assert.equal(code, 1);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});

test("owned run loop holds claimable_locked in Slice A", async (t) => {
  const ctx = setup(t);
  assert.equal(await main(["provision", "--setup", ctx.setupPath],
    ctx.deps), 0);
  const controller = new AbortController();
  const code = await main(
    ["run", "--config", ctx.configPath,
      "--approve-outstanding-check-write"],
    { ...ctx.deps, signal: controller.signal,
      sleepImpl: async () => controller.abort() });
  assert.equal(code, 1, JSON.stringify(ctx.lines));
  assert.ok(ctx.lines.some(
    (l) => l.code === "account_group_claimable_locked"));
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
});
