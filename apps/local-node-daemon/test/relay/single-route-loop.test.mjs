// AC-03-R1 runtime fingerprint drift: the single_route run loop
// must pin the FULL validated original config (the one the client
// and composition were built from), compare every re-read before
// runOnce — including the first, closing the startup gap — and
// stop held on any drift except the live-editable controls
// (disable, loop interval). Simulated configs only; the
// composition is a call counter, never a live handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import {
  runSingleRouteLoop, runtimeFingerprint,
} from "../../src/relay/single-route-loop.mjs";

const RECIPIENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const REG = "55555555-5555-4555-8555-555555555555";
const NODE = "66666666-6666-4666-8666-666666666666";
const SENDER = "04fda0ad-d276-4964-93cf-a476b2f54fff";
const env = {
  KANSO_RELAY_AGENT_TOKEN: "agent-secret-value",
  KANSO_RELAY_NODE_TOKEN: "node-secret-value",
  OTHER_AGENT_TOKEN: "other-agent-secret-value",
  OTHER_NODE_TOKEN: "other-node-secret-value",
};

function rawConfig() {
  const policy = {
    sandbox: "readOnly", approval: "on-request",
    networkAccess: false, mcpServers: [], hookTrust: "trusted",
  };
  return {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test",
    recipientAgentId: RECIPIENT, registrationId: REG,
    agentTokenEnv: "KANSO_RELAY_AGENT_TOKEN",
    nodeTokenEnv: "KANSO_RELAY_NODE_TOKEN",
    timeoutMs: 15000, stateDir: "state",
    shadow: {
      senderAgentIds: [SENDER], intervalMs: 1000, maxBackoffMs: 4000,
      maxConsecutiveErrors: 5, jitterMs: 0, maxSnapshotAgeMs: 120000,
    },
    composition: {
      version: 1,
      journalDir: "state/journal",
      continuityAnchorPath: "state/journal.anchor.json",
      stateStorePath: "state/composition-state.json",
      registrationPath: "registration.json",
      nodeId: NODE,
      providerSessionRef: "provider-session-1",
      expectedSessionGeneration: 7,
      provisionNewJournal: true,
      localConfig: {
        homeBareName: ".codex-2", homeRealPath: "/local/homes/.codex-2",
        workspaceCwd: "/local/workspace/project", model: "model-a",
        allowedModels: ["model-a", "model-b"], policy: { ...policy },
      },
      expectedBinding: {
        registrationId: REG, recipientId: RECIPIENT, generation: 3,
        homeIdentity: "vol1:file42", homeBareName: ".codex-2",
        threadId: "thread-1", workspaceCwd: "/local/workspace/project",
        model: "model-a", policy: { ...policy },
      },
      pool: { kind: "external" },
      native: { kind: "unavailable" },
      durability: { aclOwnerSid: "S-1-5-21-1000", aclAllowSystem: false },
    },
  };
}

function validated(mutate) {
  const raw = rawConfig();
  mutate?.(raw);
  return validateRelayConfig(raw, env);
}
const base = validated();
const pin = runtimeFingerprint(base);

async function runSequence(configs, { signal } = {}) {
  let reads = 0;
  let calls = 0;
  const sleeps = [];
  const result = await runSingleRouteLoop({
    loadConfig: () => configs[Math.min(reads++, configs.length - 1)],
    composition: {
      runOnce: async () => { calls += 1; return { state: "idle" }; },
    },
    pinnedRuntimeFingerprint: pin,
    signal,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { result, calls, sleeps };
}

// Every individually changed field below must stop the loop held:
// 0 runOnce calls when the drift is already present at the first
// re-read (startup gap), and no second call when it appears after
// one safe iteration. Mutations keep the config valid (cross-checked
// local/expected pairs move together) and keep recipient /
// registration / generation fixed unless that is the field under
// test, mirroring the Codex reproduction.
const DRIFTS = [
  ["expected thread", (r) => { r.composition.expectedBinding.threadId = "thread-2"; }],
  ["expected home identity", (r) => { r.composition.expectedBinding.homeIdentity = "vol1:file43"; }],
  ["local home real path", (r) => { r.composition.localConfig.homeRealPath = "/local/homes/.codex-3"; }],
  ["home bare name", (r) => {
    r.composition.localConfig.homeBareName = ".codex-3";
    r.composition.expectedBinding.homeBareName = ".codex-3";
  }],
  ["workspace", (r) => {
    r.composition.localConfig.workspaceCwd = "/local/workspace/other";
    r.composition.expectedBinding.workspaceCwd = "/local/workspace/other";
  }],
  ["model", (r) => {
    r.composition.localConfig.model = "model-b";
    r.composition.expectedBinding.model = "model-b";
  }],
  ["allowed models", (r) => { r.composition.localConfig.allowedModels = ["model-a", "model-b", "model-c"]; }],
  ["policy sandbox", (r) => {
    r.composition.localConfig.policy.sandbox = "workspaceWrite";
    r.composition.expectedBinding.policy.sandbox = "workspaceWrite";
  }],
  ["policy approval", (r) => {
    r.composition.localConfig.policy.approval = "never";
    r.composition.expectedBinding.policy.approval = "never";
  }],
  ["policy network access", (r) => {
    r.composition.localConfig.policy.networkAccess = true;
    r.composition.expectedBinding.policy.networkAccess = true;
  }],
  ["policy mcp servers", (r) => {
    r.composition.localConfig.policy.mcpServers = ["docs"];
    r.composition.expectedBinding.policy.mcpServers = ["docs"];
  }],
  ["policy hook trust", (r) => {
    r.composition.localConfig.policy.hookTrust = "untrusted";
    r.composition.expectedBinding.policy.hookTrust = "untrusted";
  }],
  ["baseUrl", (r) => { r.baseUrl = "https://relay-other.example.test"; }],
  ["stateDir", (r) => { r.stateDir = "state-other"; }],
  ["journalDir", (r) => { r.composition.journalDir = "state/journal-other"; }],
  ["continuity anchor path", (r) => { r.composition.continuityAnchorPath = "state/other.anchor.json"; }],
  ["state store path", (r) => { r.composition.stateStorePath = "state/other-state.json"; }],
  ["registration path", (r) => { r.composition.registrationPath = "registration-other.json"; }],
  ["provider session", (r) => { r.composition.providerSessionRef = "provider-session-2"; }],
  ["expected session generation", (r) => { r.composition.expectedSessionGeneration = 8; }],
  ["node id", (r) => { r.composition.nodeId = "77777777-7777-4777-8777-777777777777"; }],
  ["agent token reference", (r) => { r.agentTokenEnv = "OTHER_AGENT_TOKEN"; }],
  ["node token reference", (r) => { r.nodeTokenEnv = "OTHER_NODE_TOKEN"; }],
  ["recipient", (r) => {
    r.recipientAgentId = "88888888-8888-4888-8888-888888888888";
    r.composition.expectedBinding.recipientId = r.recipientAgentId;
  }],
  ["registration", (r) => {
    r.registrationId = "99999999-9999-4999-8999-999999999999";
    r.composition.expectedBinding.registrationId = r.registrationId;
  }],
  ["expected generation", (r) => { r.composition.expectedBinding.generation = 4; }],
  ["timeout", (r) => { r.timeoutMs = 20000; }],
  ["shadow sender scope", (r) => { r.shadow.senderAgentIds = [RECIPIENT]; }],
  ["shadow max backoff", (r) => { r.shadow.maxBackoffMs = 5000; }],
  ["shadow error limit", (r) => { r.shadow.maxConsecutiveErrors = 6; }],
  ["shadow jitter", (r) => { r.shadow.jitterMs = 10; }],
  ["shadow snapshot age", (r) => { r.shadow.maxSnapshotAgeMs = 130000; }],
  ["provision new journal", (r) => { r.composition.provisionNewJournal = false; }],
  ["durability owner sid", (r) => { r.composition.durability.aclOwnerSid = "S-1-5-21-2000"; }],
  ["durability allow system", (r) => { r.composition.durability.aclAllowSystem = true; }],
];

test("fingerprint pins full config, excludes only loop interval", () => {
  assert.match(pin, /^[0-9a-f]{64}$/);
  assert.equal(pin.includes("/local/"), false);
  assert.equal(pin.includes("KANSO_RELAY"), false);
  const intervalOnly = validated((r) => { r.shadow.intervalMs = 2000; });
  assert.equal(runtimeFingerprint(intervalOnly), pin);
  // Dependency-boundary declarations are inside the fingerprint
  // even though Gate 1 validation only admits one kind each.
  for (const mutate of [
    (c) => { c.composition.pool.kind = "other"; },
    (c) => { c.composition.native.kind = "other"; },
    (c) => { c.composition.version = 2; },
  ]) {
    const clone = structuredClone(base);
    mutate(clone);
    assert.notEqual(runtimeFingerprint(clone), pin);
  }
  assert.throws(() => runtimeFingerprint(null), /runtime_fingerprint_invalid/);
  assert.throws(() => runtimeFingerprint({}), /runtime_fingerprint_invalid/);
});

test("drift before first iteration: held, zero runOnce calls", async () => {
  for (const [name, mutate] of DRIFTS) {
    const { result, calls } = await runSequence([validated(mutate)]);
    assert.equal(calls, 0, name);
    assert.deepEqual(
      result, { state: "held", code: "identity_changed", observations: 0 }, name);
  }
});

test("drift after first safe boundary: no second runOnce call", async () => {
  for (const [name, mutate] of DRIFTS) {
    const { result, calls } = await runSequence([base, validated(mutate)]);
    assert.equal(calls, 1, name);
    assert.deepEqual(
      result, { state: "held", code: "identity_changed", observations: 1 }, name);
  }
});

test("unchanged config and live interval edit keep looping", async () => {
  const interval = validated((r) => { r.shadow.intervalMs = 2000; });
  const disabled = validated((r) => { r.enabled = false; });
  const { result, calls, sleeps } = await runSequence([base, interval, disabled]);
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.deepEqual(result, { state: "disabled", observations: 2 });
});

test("disable stops before first and after first iteration", async () => {
  const disabled = validated((r) => { r.enabled = false; });
  const modeDisabled = validated((r) => { r.enabled = false; r.mode = "disabled"; });
  for (const off of [disabled, modeDisabled]) {
    const before = await runSequence([off]);
    assert.equal(before.calls, 0);
    assert.deepEqual(before.result, { state: "disabled", observations: 0 });
    const after = await runSequence([base, off]);
    assert.equal(after.calls, 1);
    assert.deepEqual(after.result, { state: "disabled", observations: 1 });
  }
});

test("missing pin and mode switch hold without runOnce", async () => {
  let calls = 0;
  const missing = await runSingleRouteLoop({
    loadConfig: () => base,
    composition: { runOnce: async () => { calls += 1; return { state: "idle" }; } },
    sleep: async () => {},
  });
  assert.equal(calls, 0);
  assert.deepEqual(missing,
    { state: "held", code: "runtime_fingerprint_missing", observations: 0 });
  const shadow = validated((r) => { r.mode = "shadow"; });
  const switched = await runSequence([base, shadow]);
  assert.equal(switched.calls, 1);
  assert.deepEqual(switched.result,
    { state: "held", code: "mode_changed", observations: 1 });
});

test("signal stops at safe boundary with unchanged config", async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = await runSingleRouteLoop({
    loadConfig: () => base,
    composition: { runOnce: async () => { calls += 1; return { state: "idle" }; } },
    pinnedRuntimeFingerprint: pin,
    signal: controller.signal,
    sleep: async () => { controller.abort(); },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { state: "stopped", code: "signal", observations: 1 });
});
