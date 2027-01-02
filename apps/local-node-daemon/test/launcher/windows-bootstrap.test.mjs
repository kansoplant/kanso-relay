// Windows production bootstrap (entrypoint empty-deps fix):
// with no injected native boundary, provision / owned run /
// status resolve the qualified inspector + protected-create
// durability binding from config helper+ACL pins and the
// pinned helper artifact — digest first, observed describe,
// fail closed on any missing piece. Simulated win32 on any
// host via the launcherOverrides seam (describe + durability
// factory); the fixture binding proves wiring/policy only,
// never Windows durability or namespace qualification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/entrypoint.mjs";
import {
  resolveWindowsNativeDeps,
} from "../../src/launcher/windows-bootstrap.mjs";
import { expectedHelperDescribe }
  from "../../src/launcher/helper-describe.mjs";
import {
  SIM_OWNER_SID, makeWindowsFixture,
} from "../fixtures/windows-protector.mjs";

const RECIPIENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const NODE = "55555555-5555-4555-8555-555555555555";
const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;
const ACL = { ownerSid: SIM_OWNER_SID, allowSystem: false };

function setup(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "win-bootstrap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const helperPath = join(dir, "helper.bin");
  fs.writeFileSync(helperPath, "qualified-helper-bytes");
  const fixture = makeWindowsFixture();
  const calls = { describe: 0, factory: [] };
  const overrides = {
    platform: "win32",
    describeHelper: () => {
      calls.describe += 1;
      return expectedHelperDescribe("win32");
    },
    durabilityBindingFactory: (opts) => {
      calls.factory.push(opts);
      return {
        binding: fixture.durabilityBinding,
        inspector: fixture.inspector,
      };
    },
  };
  const helper = {
    path: helperPath,
    sha256: sha("qualified-helper-bytes"),
    qualified: true,
    rolloutPath: join(dir, "rollout.jsonl"),
  };
  const groupRoot = join(dir, "group-a");
  const codexHome = join(groupRoot, "accounts", "acct-sim");
  const stateRoot = join(dir, "state");
  const setupSpec = {
    schemaVersion: 1, kind: "local_node_daemon_setup_spec",
    stateRoot, recipientAgentId: RECIPIENT,
    helper: { path: helperPath, sha256: helper.sha256,
      qualified: true, codexHome },
    credentials: {
      agentTokenRef: { kind: "env", name: "KANSO_AGENT_TOKEN" },
      nodeTokenRef: { kind: "env", name: "KANSO_NODE_TOKEN" },
    },
    aclOwnerSid: SIM_OWNER_SID,
  };
  const ownedConfig = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test",
    recipientAgentId: RECIPIENT,
    ownedRuntime: {
      version: 2, stateRoot, nodeId: NODE,
      accountId: "acct-sim",
      accountGroups: [{ groupId: "group-a", binding: RECIPIENT,
        stateRoot: groupRoot, enabled: true,
        accounts: [{ accountId: "acct-sim", label: "sim",
          home: codexHome, enabled: true }] }],
      homeIdentity: "vol1:file42",
      accountHomeIdentity: "acct-home-a",
      homeRef: "codex-home-a", workspaceRef: "side-project",
      homeBareName: ".codex-2", codexHome,
      cwd: dir, executable: helperPath,
      model: "model-a", allowedModels: ["model-a"],
      policy: { sandbox: "workspace-write",
        approval: "on-request", networkAccess: false,
        mcpServers: [] },
      providerVersionPin: "codex-1.2.3+sha256:abc",
      helper,
      durability: { aclOwnerSid: SIM_OWNER_SID,
        aclAllowSystem: false },
      approveOutstandingCheckWrite: true,
    },
  };
  const setupPath = join(dir, "setup.json");
  const configPath = join(dir, "config.json");
  fs.writeFileSync(setupPath, JSON.stringify(setupSpec));
  fs.writeFileSync(configPath, JSON.stringify(ownedConfig));
  return { dir, helperPath, helper, codexHome, stateRoot,
    fixture, calls, overrides, setupSpec, ownedConfig,
    setupPath, configPath };
}

test("resolver: qualified pin + digest + describe yields boundary", (t) => {
  const ctx = setup(t);
  const res = resolveWindowsNativeDeps({
    helper: ctx.helper, aclPolicy: ACL,
    codexHome: ctx.codexHome, platform: "win32", env: {},
    overrides: ctx.overrides,
  });
  assert.equal(res.ok, true, JSON.stringify(res.blockers));
  assert.equal(res.deps.inspector, ctx.fixture.inspector);
  assert.equal(res.deps.durabilityBinding,
    ctx.fixture.durabilityBinding);
  assert.deepEqual(res.deps.aclPolicy, ACL);
  assert.equal(ctx.calls.describe, 1);
  assert.equal(ctx.calls.factory.length, 1);
  assert.equal(ctx.calls.factory[0].qualified, true);
  assert.equal(ctx.calls.factory[0].helperSha256, ctx.helper.sha256);
  // No Gate 3 namespace pin: claim stays off by default.
  assert.equal(ctx.calls.factory[0].namespaceQualified, false);
  const pinned = resolveWindowsNativeDeps({
    helper: { ...ctx.helper, namespaceQualified: true },
    aclPolicy: ACL, codexHome: ctx.codexHome,
    platform: "win32", env: {}, overrides: ctx.overrides,
  });
  assert.equal(pinned.ok, true, JSON.stringify(pinned.blockers));
  assert.equal(ctx.calls.factory.at(-1).namespaceQualified, true);
  // Protected-create rides the resolved binding.
  const target = join(ctx.dir, "protected-dir");
  res.deps.durabilityBinding.provisionProtectedPath(
    target, "directory", ACL);
  assert.ok(ctx.fixture.createdPaths.includes(target));
  // POSIX needs no native boundary and spawns nothing.
  const posix = resolveWindowsNativeDeps({
    helper: null, platform: "linux", overrides: ctx.overrides,
  });
  assert.deepEqual(posix, { ok: true, blockers: [],
    deps: { platform: "linux" } });
  assert.equal(ctx.calls.describe, 2);
});

test("resolver: every missing piece fails closed, unpinned never runs", (t) => {
  const ctx = setup(t);
  const base = {
    helper: ctx.helper, aclPolicy: ACL,
    codexHome: ctx.codexHome, platform: "win32", env: {},
    overrides: ctx.overrides,
  };
  const cases = [
    [{ helper: { ...ctx.helper, qualified: false } },
      ["native_unqualified"]],
    [{ helper: null }, ["native_unqualified"]],
    [{ aclPolicy: null }, ["durability_unavailable"]],
    [{ codexHome: null }, ["helper_home_missing"]],
    [{ helper: { ...ctx.helper, sha256: sha("other") } },
      ["helper_hash_mismatch"]],
    [{ helper: { ...ctx.helper,
        path: join(ctx.dir, "missing.bin") } },
      ["helper_missing"]],
  ];
  for (const [patch, blockers] of cases) {
    const res = resolveWindowsNativeDeps({ ...base, ...patch });
    assert.equal(res.ok, false);
    assert.deepEqual(res.blockers, blockers);
    assert.equal(res.deps.inspector, undefined);
    assert.equal(res.deps.durabilityBinding, undefined);
  }
  // Digest/qualification failures never execute the helper.
  assert.equal(ctx.calls.describe, 0);
  assert.equal(ctx.calls.factory.length, 0);
  // Describe mismatch: observed capability does not qualify.
  const mismatch = resolveWindowsNativeDeps({
    ...base,
    overrides: { ...ctx.overrides,
      describeHelper: () => ({
        ...expectedHelperDescribe("win32"),
        inspectionAvailable: false,
      }) },
  });
  assert.deepEqual(mismatch.blockers,
    ["helper_capability_mismatch"]);
  // Binding without protected-create is not a boundary.
  const noCreate = resolveWindowsNativeDeps({
    ...base,
    overrides: { ...ctx.overrides,
      durabilityBindingFactory: () => ({
        binding: { capabilities: () => ({
          nativeAvailable: true, handleBasedInspector: true,
          atomicProtectedCreation: false,
        }) },
        inspector: ctx.fixture.inspector,
      }) },
  });
  assert.deepEqual(noCreate.blockers, ["durability_unavailable"]);
});

test("entrypoint provision: empty deps resolve from spec pins", async (t) => {
  const ctx = setup(t);
  const outputs = [];
  const code = await main(["provision", "--setup", ctx.setupPath], {
    env: {}, log: () => {},
    writeOutput: (v) => outputs.push(v),
    fetchImpl: async () => { throw new Error("no network"); },
    // No provisionDeps: production empty-deps path.
    launcherOverrides: ctx.overrides,
  });
  assert.equal(code, 0, JSON.stringify(outputs.at(-1)?.blockers));
  assert.equal(outputs.at(-1).complete, true);
  assert.equal(outputs.at(-1).manifest.helper.qualified, true);
  assert.ok(ctx.fixture.createdPaths.includes(ctx.stateRoot));
  assert.ok(ctx.fixture.createdPaths.includes(
    join(ctx.stateRoot, "bindings")));
});

test("entrypoint provision: legacy unqualified spec creates nothing", async (t) => {
  const ctx = setup(t);
  const legacy = { ...ctx.setupSpec,
    helper: { path: ctx.helperPath, sha256: ctx.helper.sha256 } };
  fs.writeFileSync(ctx.setupPath, JSON.stringify(legacy));
  const outputs = [];
  const code = await main(["provision", "--setup", ctx.setupPath], {
    env: {}, log: () => {},
    writeOutput: (v) => outputs.push(v),
    launcherOverrides: ctx.overrides,
  });
  assert.equal(code, 2);
  assert.ok(outputs.at(-1).blockers.includes("native_unqualified"));
  assert.ok(outputs.at(-1).blockers.includes(
    "windows_protected_path_unavailable"));
  assert.equal(fs.existsSync(ctx.stateRoot), false);
  assert.equal(ctx.calls.describe, 0);
});

test("entrypoint owned: empty deps reach wiring through resolved guard", async (t) => {
  const ctx = setup(t);
  const base = {
    env: { KANSO_RELAY_AGENT_TOKEN: "simulated-agent-secret",
      KANSO_RELAY_NODE_TOKEN: "simulated-node-secret" },
    log: () => {}, writeOutput: () => {},
    fetchImpl: async () => { throw new Error("no network"); },
    launcherOverrides: ctx.overrides,
  };
  assert.equal(await main(
    ["provision", "--setup", ctx.setupPath], base), 0);
  const lines = [];
  const code = await main(
    ["run-once", "--config", ctx.configPath,
      "--approve-outstanding-check-write"],
    { ...base, log: (f) => lines.push(f) });
  // Bootstrap + setup guard passed; staging then holds on the
  // Slice A claimable lock, never on the Windows boundary,
  // and the registry dir was created through protected-create.
  assert.equal(code, 1);
  const held = lines.find((l) => l.state === "held");
  assert.ok(held, JSON.stringify(lines));
  assert.ok(!["native_unqualified", "helper_hash_mismatch",
    "windows_protected_path_unavailable",
    "windows_durability_unqualified"].includes(held.code),
    JSON.stringify(lines));
  assert.ok(ctx.fixture.createdPaths.includes(
    join(ctx.stateRoot, "registry")));
});

test("entrypoint owned: unqualified pin holds before staging", async (t) => {
  const ctx = setup(t);
  const cfg = structuredClone(ctx.ownedConfig);
  cfg.ownedRuntime.helper.qualified = false;
  fs.writeFileSync(ctx.configPath, JSON.stringify(cfg));
  const lines = [];
  let fetched = false;
  const code = await main(
    ["run-once", "--config", ctx.configPath], {
      env: { KANSO_RELAY_AGENT_TOKEN: "simulated-agent-secret",
        KANSO_RELAY_NODE_TOKEN: "simulated-node-secret" },
      log: (f) => lines.push(f), writeOutput: () => {},
      fetchImpl: async () => { fetched = true; throw new Error("x"); },
      launcherOverrides: ctx.overrides,
    });
  assert.equal(code, 1);
  assert.equal(fetched, false);
  assert.ok(lines.some((l) => l.code === "native_unqualified"));
  assert.equal(ctx.calls.describe, 0);
  assert.equal(fs.existsSync(ctx.stateRoot), false);
});

test("entrypoint status: empty deps verify through resolved guard", async (t) => {
  const ctx = setup(t);
  const env = {
    KANSO_RELAY_AGENT_TOKEN: "simulated-agent-secret",
    KANSO_RELAY_NODE_TOKEN: "simulated-node-secret",
  };
  const fetchImpl = async () => ({
    ok: true, status: 200,
    json: async () => ({
      version: 1, counts: { pending: 0, claimed: 0, deadLetter: 0 },
      fence: null,
    }),
  });
  const base = {
    env, log: () => {}, fetchImpl,
    launcherOverrides: ctx.overrides,
  };
  const outputs = [];
  assert.equal(await main(["provision", "--setup", ctx.setupPath],
    { ...base, writeOutput: () => {} }), 0);
  const code = await main(["status", "--config", ctx.configPath],
    { ...base, writeOutput: (v) => outputs.push(v) });
  // Degraded only for the not-yet-finalized composition; the
  // Windows guard verified instead of degrading by default.
  assert.equal(code, 2);
  assert.equal(outputs.at(-1).owned.guardClaimable, true);
  assert.ok(!outputs.at(-1).blockers.some((b) =>
    b.startsWith("windows_") || b === "native_unqualified"),
    JSON.stringify(outputs.at(-1).blockers));

  const cfg = structuredClone(ctx.ownedConfig);
  cfg.ownedRuntime.helper.qualified = false;
  fs.writeFileSync(ctx.configPath, JSON.stringify(cfg));
  assert.equal(await main(["status", "--config", ctx.configPath],
    { ...base, writeOutput: (v) => outputs.push(v) }), 2);
  assert.equal(outputs.at(-1).owned.guardClaimable, false);
  assert.ok(outputs.at(-1).blockers.includes("native_unqualified"));
  assert.ok(outputs.at(-1).blockers.includes(
    "windows_protected_path_unavailable"));
});
