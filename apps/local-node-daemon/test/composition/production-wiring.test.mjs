// AC-03 entrypoint -> production composition wiring: the handler is
// composed from the versioned config object through the factory,
// with exact expected binding, external Pool authority and native
// transport as explicit dependencies. Production defaults (no
// injected native/Pool) refuse before claim; simulated transport +
// external Pool fake prove the real wiring end to end. Simulated
// data only; no live route is activated by these tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { main } from "../../src/entrypoint.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { RelayClient } from "../../src/relay/client.mjs";
import {
  createProductionComposition,
} from "../../src/composition/production.mjs";
import { CodexProductionAdapter } from "../../src/codex-seam/index.mjs";
import { MockCodexSeam, makeRegistration } from "../../src/codex-b/mock-seam.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import { Pool } from "../../src/pool/index.mjs";
import {
  FakeClock, FakePool, IDS, LOCAL_CONFIG, expectedBindingFixture,
  registrationFixture,
} from "./harness.mjs";
import { MockRelay } from "./mock-relay.mjs";

const require = createRequire(import.meta.url);
const { WindowsDurabilityBinding } = require(
  "../../../../packages/local-daemon/dist/durability-windows.js");

const ENV = {
  KANSO_RELAY_AGENT_TOKEN: "agent-token",
  KANSO_RELAY_NODE_TOKEN: "kn_node-token",
};

function compositionConfig(overrides = {}) {
  return {
    version: 1,
    journalDir: "state/journal",
    continuityAnchorPath: "state/journal.anchor.json",
    stateStorePath: "state/composition-state.json",
    registrationPath: "registration.json",
    nodeId: IDS.nodeId,
    providerSessionRef: "provider-session-1",
    expectedSessionGeneration: 7,
    provisionNewJournal: true,
    localConfig: LOCAL_CONFIG,
    expectedBinding: expectedBindingFixture(),
    pool: { kind: "external" },
    native: { kind: "unavailable" },
    ...overrides,
  };
}

function setup(t, { config = {}, registration = {} } = {}) {
  const clock = new FakeClock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanso-ac03-"));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "state"), { mode: 0o700 });
  fs.writeFileSync(path.join(root, "registration.json"),
    JSON.stringify(registrationFixture(registration)), { mode: 0o600 });
  const configPath = path.join(root, "config.json");
  const writeConfig = (over = {}) => fs.writeFileSync(configPath,
    JSON.stringify({
      version: 1, enabled: true, mode: "single_route",
      baseUrl: "https://relay.example",
      recipientAgentId: IDS.recipientId,
      registrationId: IDS.registrationId,
      composition: compositionConfig(),
      ...config, ...over,
    }));
  writeConfig();
  const relay = new MockRelay({ clock });
  const pool = new FakePool(clock);
  const seam = new MockCodexSeam({
    registration: makeRegistration({
      recipientId: IDS.recipientId, generation: 3, threadId: "thread-1",
      homeIdentity: "vol1:file42",
      workspaceCwd: LOCAL_CONFIG.workspaceCwd,
      model: LOCAL_CONFIG.model,
      allowedModels: [...LOCAL_CONFIG.allowedModels],
      policy: { ...LOCAL_CONFIG.policy },
    }),
    snapshot: { threadId: "thread-1", homeIdentity: "vol1:file42" },
  });
  seam.available = true;
  seam.describe = () => ({
    repository: UPSTREAM_PIN.repository,
    revision: UPSTREAM_PIN.revision,
    features: UPSTREAM_PIN.features,
    nativeLinked: false,
  });
  const timers = [];
  const dependencies = {
    poolAuthority: pool,
    nativeTransport: seam,
    now: clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
  };
  const lines = [];
  const run = (command, opts = {}) => main([command, "--config", configPath], {
    env: ENV, fetchImpl: relay.fetch, log: (f) => lines.push(f), ...opts,
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    clock, root, configPath, writeConfig, relay, pool, seam,
    dependencies, lines, run,
    sendCount: () =>
      seam.calls.filter((c) => c.name === "sendIfLoaded").length,
  };
}

test("entrypoint run-once composes real handler: claim->submit->ACK", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage("hello simulated");
  const code = await ctx.run("run-once", {
    compositionDependencies: ctx.dependencies,
  });
  assert.equal(code, 0);
  assert.equal(ctx.lines.at(-1).state, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  // Pool fencing ran at the composed final gate, not only pre-intent.
  assert.ok(ctx.pool.leaseCalls.some(
    (c) => c.kind === "checkLease" && c.phase === "final_gate"));
  assert.ok(ctx.pool.leaseCalls.some(
    (c) => c.kind === "checkLease" && c.phase === "pre_intent"));
});

test("factory composes CodexProductionAdapter over one permit authority", async (t) => {
  const ctx = setup(t);
  const cfg = validateRelayConfig(JSON.parse(
    fs.readFileSync(ctx.configPath, "utf8")), ENV);
  const composition = createProductionComposition({
    cfg,
    client: new RelayClient(cfg, { env: ENV, fetchImpl: ctx.relay.fetch }),
    configPath: ctx.configPath,
    dependencies: ctx.dependencies,
  });
  try {
    assert.ok(composition.codexAdapter instanceof CodexProductionAdapter);
    const health = composition.health();
    assert.equal(health.adapterComposed, true);
    assert.equal(health.nativeAvailable, true);
    assert.equal(health.externalPoolWired, true);
    assert.equal(health.durability.nativeAvailable, true);
    assert.equal(health.durability.platform, "posix");
  } finally {
    composition.close();
  }
});

test("production defaults: native_unavailable before claim, no network", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage();
  // No injected dependencies: Gate 1 production state.
  const code = await ctx.run("run-once");
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).code, "native_unavailable");
  assert.equal(ctx.relay.calls.length, 0);
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
  assert.equal(ctx.sendCount(), 0);
});

test("native injected but no Pool authority: pool_unavailable pre-claim", async (t) => {
  const ctx = setup(t);
  ctx.relay.seedMessage();
  const rest = { ...ctx.dependencies };
  delete rest.poolAuthority;
  const code = await ctx.run("run-once", { compositionDependencies: rest });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).code, "pool_unavailable");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});

test("in-memory reference Pool is rejected, never substituted", async (t) => {
  const ctx = setup(t);
  ctx.relay.seedMessage();
  const code = await ctx.run("run-once", {
    compositionDependencies: {
      ...ctx.dependencies, poolAuthority: new Pool(),
    },
  });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).code, "pool_unavailable");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 0);
  assert.equal(ctx.sendCount(), 0);
});

test("expected-binding drift refuses before journal open and claim", async (t) => {
  const ctx = setup(t, {
    config: {
      composition: compositionConfig({
        expectedBinding: expectedBindingFixture({ threadId: "thread-2" }),
      }),
    },
  });
  ctx.relay.seedMessage();
  const code = await ctx.run("run-once", {
    compositionDependencies: ctx.dependencies,
  });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).code, "expected_binding_mismatch");
  assert.equal(ctx.relay.calls.length, 0);
  assert.equal(fs.existsSync(path.join(ctx.root, "state", "journal")), false);
});

test("missing composition object: run and run-once hold, no network", async (t) => {
  const ctx = setup(t, { config: { composition: undefined } });
  ctx.relay.seedMessage();
  for (const command of ["check-config", "run-once", "run"]) {
    assert.equal(await ctx.run(command), 1, command);
    assert.equal(ctx.lines.at(-1).code, "composition_config_missing");
  }
  assert.equal(ctx.relay.calls.length, 0);
});

test("Pool fencing failure at final gate: zero sends, no ACK", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage();
  ctx.pool.leaseScript = ({ phase }, pool) => phase === "final_gate"
    ? { ok: false, outcome: "refused", code: "pool_lease_fencing" }
    : { ok: true, validUntilMs: pool.lease.expiresAtMs };
  const code = await ctx.run("run-once", {
    compositionDependencies: ctx.dependencies,
  });
  // Proven-not-submitted settles without ACK: a clean refusal.
  assert.equal(code, 0);
  assert.equal(ctx.lines.at(-1).state, "settled");
  assert.equal(ctx.sendCount(), 0);
  assert.notEqual(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.relay.count("POST", "/queue/ack"), 0);
});

test("unlinked Windows durability: native_unavailable, journal untouched", async (t) => {
  const ctx = setup(t);
  ctx.relay.seedMessage();
  const code = await ctx.run("run-once", {
    compositionDependencies: {
      ...ctx.dependencies,
      durabilityBinding: new WindowsDurabilityBinding(null, null),
      durabilityGuard: {
        platform: "windows",
        aclPolicy: { ownerSid: "S-1-5-21-1000", allowSystem: false },
      },
    },
  });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).code, "native_unavailable");
  assert.equal(ctx.relay.calls.length, 0);
  assert.equal(fs.existsSync(path.join(ctx.root, "state", "journal")), false);
});

test("run loop: composed handler iterates, signal stops at boundary", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage();
  const controller = new AbortController();
  const code = await ctx.run("run", {
    compositionDependencies: ctx.dependencies,
    signal: controller.signal,
    sleepImpl: async () => controller.abort(),
  });
  assert.equal(code, 0);
  assert.equal(ctx.lines.at(-1).state, "stopped");
  assert.equal(ctx.lines.at(-1).observations, 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.sendCount(), 1);
});

test("run loop: config drift after first iteration stops held (AC-03-R1)", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage();
  const code = await ctx.run("run", {
    compositionDependencies: ctx.dependencies,
    sleepImpl: async () => {
      // Operator replaces the expected thread while the composed
      // handler still holds the original binding: the loop must
      // stop held at the next boundary, never run a second time.
      ctx.writeConfig({
        composition: compositionConfig({
          expectedBinding: expectedBindingFixture({ threadId: "thread-2" }),
        }),
      });
    },
  });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).state, "held");
  assert.equal(ctx.lines.at(-1).code, "identity_changed");
  assert.equal(ctx.lines.at(-1).observations, 1);
  assert.equal(ctx.relay.entries.get(entry.id).status, "acked");
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
});

test("run loop: drift before first iteration holds, zero claims (AC-03-R1)", async (t) => {
  const ctx = setup(t);
  const entry = ctx.relay.seedMessage();
  // Rewrite the config file during composition creation, after the
  // entrypoint loaded the original cfg: the first loop re-read must
  // compare against the original pin, not adopt the drift as pin.
  const dependencies = { ...ctx.dependencies };
  Object.defineProperty(dependencies, "poolAuthority", {
    get() {
      ctx.writeConfig({
        composition: compositionConfig({
          expectedBinding: expectedBindingFixture({
            threadId: "thread-2", homeIdentity: "vol1:file43",
          }),
        }),
      });
      return ctx.pool;
    },
  });
  const code = await ctx.run("run", { compositionDependencies: dependencies });
  assert.equal(code, 1);
  assert.equal(ctx.lines.at(-1).state, "held");
  assert.equal(ctx.lines.at(-1).code, "identity_changed");
  assert.equal(ctx.lines.at(-1).observations, 0);
  assert.equal(ctx.relay.calls.length, 0);
  assert.equal(ctx.relay.entries.get(entry.id).attemptCount, 0);
  assert.equal(ctx.sendCount(), 0);
});

test("gatekeeper budget is pinned to budgetRoot, statePath cannot move it", (t) => {
  const runId = "66666666-6666-4666-8666-666666666666";
  const ctx = setup(t);
  const budgetRoot = path.join(ctx.root, "state");
  const canonical = path.join(budgetRoot, `gatekeeper-${runId}.json`);
  const gatekeeper = (over = {}) => ({
    runId, maxClaims: 1,
    expectedSenderAgentId: "55555555-5555-4555-8555-555555555555",
    expectedMessageId: "33333333-3333-4333-8333-333333333333",
    expectedFenceEpoch: 1, expectedIdempotencyKey: "pinned-key-1",
    expectedRouteEpoch: 3,
    sessionGeneration: 7, deadlineAt: "2026-12-30T09:00:00.000Z",
    budgetRoot, ...over,
  });
  const build = (over) => {
    ctx.writeConfig({ gatekeeper: gatekeeper(over) });
    const cfg = validateRelayConfig(JSON.parse(
      fs.readFileSync(ctx.configPath, "utf8")), ENV);
    return createProductionComposition({
      cfg,
      client: new RelayClient(cfg, { env: ENV, fetchImpl: ctx.relay.fetch }),
      configPath: ctx.configPath,
      dependencies: ctx.dependencies,
    });
  };
  // Any non-canonical statePath fails closed before journal open:
  // editing it can never reset or relocate a spent budget.
  for (const bad of [
    "gatekeeper.json",
    "state/gatekeeper.json",
    path.join(ctx.root, "elsewhere.json"),
    `${canonical}.tmp`,
    // The old beside-the-config location is no longer canonical.
    path.join(ctx.root, `gatekeeper-${runId}.json`),
  ]) {
    assert.throws(
      () => build({ statePath: bad }),
      /gatekeeper_state_path_invalid/, bad);
  }
  // A budget root pointed at a fresh directory for the same run
  // ID is rejected before journal open: it must be the continuity
  // anchor's directory, the fixed protected state root.
  assert.throws(
    () => build({ budgetRoot: path.join(ctx.root, "fresh") }),
    /gatekeeper_budget_root_invalid/);
  assert.equal(fs.existsSync(path.join(ctx.root, "state", "journal")), false);
  // Omitted statePath, or exactly the canonical record path inside
  // budgetRoot, composes.
  for (const good of [{}, { statePath: canonical }]) {
    const composition = build(good);
    composition.close();
  }
});

test("copied config cannot reset the one-claim budget (entrypoint)", async (t) => {
  const ctx = setup(t);
  const senderId = "55555555-5555-4555-8555-555555555555";
  const stateRoot = path.join(ctx.root, "state");
  // Absolute state paths + declared budgetRoot, exactly as the
  // approved exact-run config pins them; only the --config
  // location changes between the two launches.
  const first = ctx.relay.seedMessage("first simulated");
  ctx.relay.fence = {
    recipientAgentId: IDS.recipientId, epoch: 1, state: "sealed",
    allowedSenderAgentId: senderId,
    allowedIdempotencyKey: "pinned-key-1",
    consumedMessageId: first.messageId,
    expiresAt: "2026-12-30T10:00:00.000Z", expired: false,
    createdAt: ctx.clock.iso(), updatedAt: ctx.clock.iso(),
  };
  ctx.writeConfig({
    composition: compositionConfig({
      journalDir: path.join(stateRoot, "journal"),
      continuityAnchorPath: path.join(stateRoot, "journal.anchor.json"),
      stateStorePath: path.join(stateRoot, "composition-state.json"),
      registrationPath: path.join(ctx.root, "registration.json"),
    }),
    gatekeeper: {
      runId: "66666666-6666-4666-8666-666666666666", maxClaims: 1,
      expectedSenderAgentId: senderId, expectedMessageId: first.messageId,
      expectedFenceEpoch: 1, expectedIdempotencyKey: "pinned-key-1",
      expectedRouteEpoch: 2, sessionGeneration: 7,
      deadlineAt: "2026-12-30T09:00:00.000Z", budgetRoot: stateRoot,
    },
  });
  const fetchImpl = async (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === "/queue/shadow-summary") {
      return {
        ok: true, status: 200,
        json: async () => ({
          version: 1, senderAgentIds: [senderId],
          snapshotAt: ctx.clock.iso(),
          counts: { pending: 1, claimed: 0, deadLetter: 0 },
        }),
      };
    }
    const res = await ctx.relay.fetch(url, options);
    if (pathname !== "/queue/claim") return res;
    const body = await res.json();
    for (const m of body.messages ?? []) m.senderAgentId = senderId;
    return { ...res, json: async () => body };
  };
  const runAt = (configPath) => main(
    ["run-once", "--config", configPath],
    { env: ENV, fetchImpl, log: (f) => ctx.lines.push(f),
      compositionDependencies: ctx.dependencies });
  assert.equal(await runAt(ctx.configPath), 0);
  assert.equal(ctx.lines.at(-1).state, "acked");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.sendCount(), 1);
  // Byte-identical config copied to another directory, same run
  // ID, a second message waiting: the spent budget in the fixed
  // budgetRoot fences the launch BEFORE any second claim.
  const copyDir = path.join(ctx.root, "copied-config");
  fs.mkdirSync(copyDir);
  const copyPath = path.join(copyDir, "config.json");
  fs.copyFileSync(ctx.configPath, copyPath);
  assert.equal(
    fs.readFileSync(copyPath, "utf8"),
    fs.readFileSync(ctx.configPath, "utf8"));
  const second = ctx.relay.seedMessage("second simulated");
  assert.equal(await runAt(copyPath), 1);
  assert.equal(ctx.lines.at(-1).state, "held");
  assert.equal(ctx.lines.at(-1).code, "gatekeeper_budget_consumed");
  assert.equal(ctx.relay.count("POST", "/queue/claim"), 1);
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.relay.entries.get(first.id).status, "acked");
  assert.equal(ctx.relay.entries.get(second.id).status, "pending");
});

test("composition config schema rejects drift and unselectable kinds", () => {
  const base = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    registrationId: IDS.registrationId,
  };
  const ok = validateRelayConfig(
    { ...base, composition: compositionConfig() }, ENV);
  assert.equal(ok.composition.version, 1);
  assert.equal(ok.composition.pool.kind, "external");
  const bad = [
    compositionConfig({ version: 2 }),
    compositionConfig({ bogus: 1 }),
    compositionConfig({ pool: { kind: "in_memory_reference" } }),
    compositionConfig({ native: { kind: "linked" } }),
    compositionConfig({
      expectedBinding: expectedBindingFixture({
        recipientId: "99999999-9999-4999-8999-999999999999",
      }),
    }),
    compositionConfig({
      localConfig: { ...LOCAL_CONFIG, model: "model-b",
        allowedModels: ["model-b"] },
    }),
    compositionConfig({ journalDir: "" }),
    compositionConfig({ nodeId: "not-a-uuid" }),
  ];
  for (const composition of bad) {
    assert.throws(
      () => validateRelayConfig({ ...base, composition }, ENV),
      /relay_config_(composition|unknown_field)/,
    );
  }
});
