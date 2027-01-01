// PR #133 finding 2: faithful app-server transcript —
// initialize -> initialized enforcement, full policy applied
// at thread/start, provider version pin, and effective facts
// observed (never configured values relabelled). Simulated
// child only.
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderConnection }
  from "../../src/owned-runtime/provider-connection.mjs";
import {
  buildThreadStartParams, validateThreadStartFacts,
} from "../../src/owned-runtime/provider-policy.mjs";
import {
  SIM_PROVIDER_VERSION_PIN, makeSimulatedChild,
} from "./simulated-child.mjs";

const POLICY = Object.freeze({
  sandbox: "workspaceWrite", approval: "on-request",
  networkAccess: true, mcpServers: ["docs"], hookTrust: "untrusted",
});
const REQUESTED = {
  model: "model-a", cwd: "/local/workspace/project",
  policy: POLICY,
};

function connect(sim, overrides = {}) {
  return new ProviderConnection({
    child: sim.child, requested: REQUESTED,
    policy: POLICY, providerVersionPin: SIM_PROVIDER_VERSION_PIN,
    ...overrides,
  });
}

test("finding2: initialized enforced; full policy in thread/start", async () => {
  const sim = makeSimulatedChild({
    policy: POLICY, configuredMcpServers: ["docs", "extra"],
  });
  const connection = connect(sim);
  // No request may precede the handshake.
  await assert.rejects(connection.threadStart(
    { requested: REQUESTED }),
  (err) => err.code === "provider_not_initialized");
  assert.equal(sim.server.frames.length, 0);

  assert.deepEqual(await connection.proveOwnedChild(sim.child),
    { owned: true });
  assert.deepEqual(sim.server.frames.map((f) => f.method),
    ["initialize", "initialized"]);

  const started = await connection.threadStart(
    { requested: REQUESTED });
  assert.equal(started.threadId, "thread-1");
  assert.deepEqual(sim.server.frames.map((f) => f.method), [
    "initialize", "initialized", "config/read", "thread/start",
    "mcpServerStatus/list", "hooks/list", "config/read",
  ]);
  const start = sim.server.frames.find(
    (f) => f.method === "thread/start");
  assert.deepEqual(start.params, {
    model: "model-a", cwd: "/local/workspace/project",
    // Exact wire value: SandboxMode enum is kebab-case, the
    // internal policy mode stays camelCase.
    approvalPolicy: "on-request", sandbox: "workspace-write",
    config: {
      "sandbox_workspace_write.network_access": true,
      "mcp_servers.docs.enabled": true,
      "mcp_servers.extra.enabled": false,
      "features.hooks": false,
    },
  });
  // Observed facts only, equal to the applied policy here.
  assert.deepEqual(connection.threadFacts.policy, {
    sandbox: "workspaceWrite", approval: "on-request",
    networkAccess: true, mcpServers: ["docs"],
    hookTrust: "untrusted",
  });
});

test("finding2: version pin mismatch fails before initialized", async () => {
  const sim = makeSimulatedChild({
    policy: POLICY, userAgent: "codex-cli/9.9.9 (simulated)",
  });
  const connection = connect(sim);
  await assert.rejects(connection.proveOwnedChild(sim.child),
    (err) => err.code === "provider_version_pin_mismatch");
  assert.deepEqual(sim.server.frames.map((f) => f.method),
    ["initialize"]);
  assert.equal(sim.server.initializedSeen, false);

  // Registration pin form codex-<version>+sha256:<digest>.
  const regPinSim = makeSimulatedChild({ policy: POLICY });
  const regPin = connect(regPinSim,
    { providerVersionPin: "codex-1.2.3+sha256:abc" });
  assert.deepEqual(await regPin.proveOwnedChild(regPinSim.child),
    { owned: true });

  const noPin = connect(makeSimulatedChild({ policy: POLICY }),
    { providerVersionPin: null });
  await assert.rejects(
    noPin.proveOwnedChild({ pid: 4242,
      creationIdentity: "sim-created-1" }),
    (err) => err.code === "provider_version_pin_unavailable");
});

test("finding2: missing effective facts fail closed, no fallback", async () => {
  const sim = makeSimulatedChild({
    policy: POLICY, configuredMcpServers: ["docs"],
    threadStartPatch: { model: undefined, sandbox: undefined },
  });
  const connection = connect(sim);
  await connection.proveOwnedChild(sim.child);
  await assert.rejects(connection.threadStart(
    { requested: REQUESTED }),
  (err) => err.code === "provider_effective_facts_unavailable");
  assert.equal(connection.threadFacts, null);
});

test("finding2: effective policy mismatch and MCP/hook drift fail", async () => {
  const wrongSandbox = makeSimulatedChild({
    policy: POLICY, configuredMcpServers: ["docs"],
    threadStartPatch: { sandbox: { type: "dangerFullAccess" } },
  });
  const a = connect(wrongSandbox);
  await a.proveOwnedChild(wrongSandbox.child);
  await assert.rejects(a.threadStart({ requested: REQUESTED }),
    (err) => err.code === "provider_policy_mismatch");

  const extraMcp = makeSimulatedChild({
    policy: POLICY, configuredMcpServers: ["docs", "extra"],
    mcpStatusData: [
      { name: "docs", runtimeStatus: "connected" },
      { name: "extra", runtimeStatus: "connected" },
    ],
  });
  const b = connect(extraMcp);
  await b.proveOwnedChild(extraMcp.child);
  await assert.rejects(b.threadStart({ requested: REQUESTED }),
    (err) => err.code === "provider_policy_mismatch");

  const trusted = { ...POLICY, hookTrust: "trusted" };
  const untrustedHook = makeSimulatedChild({
    policy: trusted, configuredMcpServers: ["docs"],
    hooks: [{ key: "h1", trustStatus: "untrusted",
      isManaged: false, enabled: true }],
  });
  const c = connect(untrustedHook, { policy: trusted });
  await c.proveOwnedChild(untrustedHook.child);
  await assert.rejects(c.threadStart({
    requested: { ...REQUESTED, policy: trusted },
  }), (err) => err.code === "provider_policy_mismatch");
});

test("finding2: unconfigured allowlisted MCP server is a blocker", async () => {
  const sim = makeSimulatedChild({
    policy: POLICY, configuredMcpServers: [],
  });
  const connection = connect(sim);
  await connection.proveOwnedChild(sim.child);
  await assert.rejects(connection.threadStart(
    { requested: REQUESTED }),
  (err) => err.code === "provider_mcp_server_unconfigured");
  assert.equal(sim.server.frames.some(
    (f) => f.method === "thread/start"), false);
});

test("finding4: sandbox wire is kebab-case for every mode", () => {
  const cases = [
    ["readOnly", "read-only", false],
    ["workspaceWrite", "workspace-write", true],
    ["dangerFullAccess", "danger-full-access", true],
  ];
  for (const [mode, wire, networkAccess] of cases) {
    const policy = { sandbox: mode, approval: "never",
      networkAccess, mcpServers: [] };
    const params = buildThreadStartParams({
      model: "model-a", cwd: "/local/workspace/project",
      policy, configuredMcpServers: [],
    });
    assert.equal(params.sandbox, wire);
    // Effective facts: camelCase SandboxPolicy type tag and
    // kebab-case mode string both normalise to the internal
    // mode; the recorded fact is the internal form.
    // Bare string forms carry no networkAccess, so they can
    // only prove modes whose network fact is implied.
    const forms = mode === "workspaceWrite"
      ? [{ type: mode, networkAccess },
        { type: wire, networkAccess }]
      : [{ type: mode, networkAccess }, wire, mode,
        { type: wire, networkAccess }];
    for (const sandbox of forms) {
      const facts = validateThreadStartFacts({
        thread: { id: "thread-1" }, model: "model-a",
        cwd: "/local/workspace/project",
        approvalPolicy: "never", sandbox,
      }, { model: "model-a", cwd: "/local/workspace/project",
        policy });
      assert.equal(facts.sandbox, mode);
      assert.equal(facts.networkAccess, networkAccess);
    }
  }
});

test("finding4: unknown effective sandbox forms fail closed", () => {
  const policy = { sandbox: "workspaceWrite",
    approval: "never", networkAccess: false, mcpServers: [] };
  const base = {
    thread: { id: "thread-1" }, model: "model-a",
    cwd: "/local/workspace/project", approvalPolicy: "never",
  };
  const ctx = { model: "model-a",
    cwd: "/local/workspace/project", policy };
  for (const sandbox of [
    { type: "externalSandbox", networkAccess: "restricted" },
    { type: "WorkspaceWrite", networkAccess: false },
    { type: "workspace_write", networkAccess: false },
    { type: "workspaceWrite", networkAccess: "enabled" },
    "workspace_write", "full-access", 42, null,
    // Bare workspace-write string cannot prove networkAccess.
    "workspace-write", "workspaceWrite",
  ]) {
    assert.throws(
      () => validateThreadStartFacts({ ...base, sandbox }, ctx),
      (err) => err.code ===
        "provider_effective_facts_unavailable",
      JSON.stringify(sandbox));
  }
  // A known but different mode is a mismatch, either casing.
  for (const sandbox of [
    { type: "dangerFullAccess" }, "danger-full-access",
  ]) {
    assert.throws(
      () => validateThreadStartFacts({ ...base, sandbox }, ctx),
      (err) => err.code === "provider_policy_mismatch");
  }
});
