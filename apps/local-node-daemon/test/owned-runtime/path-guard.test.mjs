// Finding 10 guard: Windows claimability requires the
// qualified inspector/ACL/durability binding; registry and
// config consumption verify protected paths before digests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPathGuard }
  from "../../src/owned-runtime/path-guard.mjs";
import { RuntimeRegistry } from "../../src/runtime/registry.mjs";
import { createLifecycleJournal }
  from "../../src/owned-runtime/adapters.mjs";
import { validateOwnedRuntimeConfig }
  from "../../src/owned-runtime/config.mjs";
import { commitConfigRevision, readCommittedConfig }
  from "../../src/provision/finalize.mjs";
import {
  SIM_OWNER_SID, makeHostGuard, makeWindowsFixture,
  registryOptionsForHost,
} from "../fixtures/windows-protector.mjs";

function root(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "path-guard-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("windows guard without native binding fails closed, never claimable", (t) => {
  const dir = root(t);
  const guard = createPathGuard({ platform: "win32" });
  assert.equal(guard.claimable, false);
  assert.equal(guard.unavailableCode,
    "windows_protected_path_unavailable");
  assert.throws(() => guard.assertProtected(dir, "directory"),
    /windows_protected_path_unavailable/);
  assert.throws(() => guard.publishFile(join(dir, "x.json"), "{}"),
    /windows_protected_path_unavailable/);
  const verdict = guard.registryClaimable({
    registryDir: dir, registry: { isClaimable: () => true },
    launchId: "l1",
  });
  assert.equal(verdict.claimable, false);
});

test("windows linked-but-unqualified durability publishes but never claims", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture({
    namespacePersistence: "unqualified",
  });
  const guard = createPathGuard({
    platform: "win32", inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  assert.equal(guard.claimable, false);
  assert.equal(guard.unavailableCode, "windows_durability_unqualified");
  guard.publishFile(join(dir, "manifest.json"), "{}\n");
  assert.ok(fs.existsSync(join(dir, "manifest.json")));
});

test("windows qualified fixture verifies ACL and refuses reparse/foreign ACL", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture();
  const guard = createPathGuard({
    platform: "win32", inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  assert.equal(guard.claimable, true);
  guard.assertProtected(dir, "directory");
  const reparse = makeWindowsFixture({
    reparsePaths: new Set([dir]),
  });
  const reparseGuard = createPathGuard({
    platform: "win32", inspector: reparse.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: reparse.durabilityBinding,
  });
  assert.throws(() => reparseGuard.assertProtected(dir, "directory"),
    (err) => err.code === "reparse_point");
  const foreign = makeWindowsFixture({
    aclOverride: {
      protectedDacl: true, ownerSid: SIM_OWNER_SID,
      aces: [{ sid: "S-1-1-0", type: "allow", rights: "full" }],
    },
  });
  const foreignGuard = createPathGuard({
    platform: "win32", inspector: foreign.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: foreign.durabilityBinding,
  });
  assert.throws(() => foreignGuard.assertProtected(dir, "directory"),
    (err) => err.code === "acl_broad_grant");
});

test("registry consumption refuses missing pointer with revisions", (t) => {
  const dir = root(t);
  const registryDir = join(dir, "registry");
  const registry = new RuntimeRegistry(
    registryDir, registryOptionsForHost());
  const lock = registry.acquireLock();
  registry.publish({ "registry.json": {
    schemaVersion: 1, counters: {}, launches: {},
  } });
  const { guard } = makeHostGuard();
  guard.tightenPosixTree(registryDir);
  assert.equal(guard.assertRegistryConsumption(
    { registryDir, registry }).ok, true);
  lock.release();
  fs.rmSync(join(registryDir, "manifest.json"));
  const consumption = guard.assertRegistryConsumption(
    { registryDir, registry });
  assert.equal(consumption.ok, false);
  assert.equal(consumption.code,
    "registry_manifest_missing_with_revisions");
});

test("posix guard refuses symlink and hardlink aliases", {
  // POSIX-only mechanics: symlink creation needs privilege on
  // Windows and mode bits are meaningless there; the Windows
  // equivalents (reparse/ADS/ACL) are covered through the
  // fixture inspector above and below.
  skip: process.platform === "win32"
    ? "POSIX symlink/mode mechanics; Windows reparse covered via fixture"
    : false,
}, (t) => {
  const dir = root(t);
  const guard = createPathGuard({ platform: "linux" });
  const target = join(dir, "target.json");
  guard.publishFile(target, "{}\n");
  const link = join(dir, "link.json");
  fs.symlinkSync(target, link);
  assert.throws(() => guard.assertProtected(link, "file"),
    /reparse_point/);
  assert.throws(() => guard.publishFile(link, "{}\n"), /reparse_point/);
  const hard = join(dir, "hard.json");
  fs.linkSync(target, hard);
  assert.throws(() => guard.assertProtected(hard, "file"),
    /hardlink_count/);
});

test("config commit/read through windows guard; tamper and reparse refused", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture();
  const guard = createPathGuard({
    platform: "win32", inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  commitConfigRevision({
    stateRoot: dir, revision: 1, guard,
    files: { "config.json": "{\"v\":1}\n" },
  });
  assert.equal(readCommittedConfig(dir, { guard }).revision, 1);
  // Revision files immutable: different bytes same revision.
  assert.throws(() => commitConfigRevision({
    stateRoot: dir, revision: 1, guard,
    files: { "config.json": "{\"v\":2}\n" },
  }), /config_revision_conflict/);
  const manifestPath = join(dir, "config", "manifest.json");
  const reparse = makeWindowsFixture({
    reparsePaths: new Set([manifestPath]),
  });
  const reparseGuard = createPathGuard({
    platform: "win32", inspector: reparse.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: reparse.durabilityBinding,
  });
  assert.throws(() => readCommittedConfig(dir, { guard: reparseGuard }),
    (err) => err.code === "reparse_point");
});

test("integration: lifecycle journal appends via guarded boundary", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture();
  const guard = createPathGuard({
    platform: "win32", inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  const journal = createLifecycleJournal(
    { stateRoot: dir, guard, now: () => 4242 });
  journal.append({ type: "spawn_intent", launchId: "l1" });
  journal.append({ type: "active", launchId: "l1" });
  // Bytes rode the durability binding's appendAndFlush, and
  // both entries are on disk in order.
  assert.deepEqual(fixture.appendedPaths,
    [journal.path, journal.path]);
  const lines = fs.readFileSync(journal.path, "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type),
    ["spawn_intent", "active"]);
  assert.equal(lines[0].atMs, 4242);
  // Without the binding, Windows append refuses outright
  // instead of falling back to a plain fs append.
  const bare = createPathGuard({ platform: "win32" });
  assert.throws(() => bare.appendFile(journal.path, "x\n"),
    /windows_protected_path_unavailable/);
});

test("windows protected creation: exclusive file + dir chain via boundary", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture();
  const guard = createPathGuard({
    platform: "win32", inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  assert.equal(guard.canCreateProtected, true);
  const nested = join(dir, "a", "b");
  guard.ensureProtectedDir(nested);
  assert.ok(fixture.createdPaths.includes(join(dir, "a")));
  assert.ok(fixture.createdPaths.includes(nested));
  // Idempotent for an existing protected dir: no re-create.
  guard.ensureProtectedDir(nested);
  const lockPath = join(nested, "supervisor.lock");
  guard.createExclusiveFile(lockPath, "{\"token\":\"x\"}\n");
  assert.ok(fixture.createdPaths.includes(lockPath));
  assert.equal(fs.readFileSync(lockPath, "utf8"),
    "{\"token\":\"x\"}\n");
  // Exclusive means exclusive: second claim is EEXIST and the
  // original contents are untouched.
  assert.throws(
    () => guard.createExclusiveFile(lockPath, "foreign\n"),
    (err) => err.code === "EEXIST");
  assert.equal(fs.readFileSync(lockPath, "utf8"),
    "{\"token\":\"x\"}\n");
  // Bare Windows guard creates nothing at all.
  const bare = createPathGuard({ platform: "win32" });
  assert.equal(bare.canCreateProtected, false);
  assert.throws(() => bare.ensureProtectedDir(join(dir, "c")),
    /windows_protected_path_unavailable/);
  assert.equal(fs.existsSync(join(dir, "c")), false);
  assert.throws(
    () => bare.createExclusiveFile(join(dir, "x.lock"), "x"),
    /windows_protected_path_unavailable/);
  assert.equal(fs.existsSync(join(dir, "x.lock")), false);
  // Alternate data streams refuse consumption.
  const ads = makeWindowsFixture({ adsPaths: new Set([lockPath]) });
  const adsGuard = createPathGuard({
    platform: "win32", inspector: ads.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: ads.durabilityBinding,
  });
  assert.throws(() => adsGuard.assertProtected(lockPath, "file"),
    (err) => err.code === "alternate_data_stream");
});

test("integration: childAdapter artifact pin config is strict", () => {
  const base = {
    version: 2, stateRoot: "/sim/state",
    nodeId: "123e4567-e89b-42d3-a456-426614174000",
    accountId: "acct",
    accountGroups: [{ groupId: "group-a", binding: "binding-a",
      stateRoot: "/sim/group-a", enabled: true,
      accounts: [{ accountId: "acct", label: "acct",
        home: "/sim/group-a/accounts/acct", enabled: true }] }],
    homeIdentity: "home", accountHomeIdentity: "acct-home",
    homeRef: "home-a", workspaceRef: "ws-a",
    homeBareName: ".codex-2",
    codexHome: "/sim/group-a/accounts/acct",
    cwd: "/sim/work", executable: "/sim/codex",
    model: "model-a", allowedModels: ["model-a"],
    policy: { sandbox: "readOnly", approval: "on-request",
      networkAccess: false, mcpServers: [] },
    providerVersionPin: "1.2.3",
  };
  const pin = { path: "/sim/child-adapter.mjs",
    sha256: `sha256:${"a".repeat(64)}`, qualified: false };
  const cfg = validateOwnedRuntimeConfig(
    { ...base, childAdapter: pin });
  assert.deepEqual(cfg.childAdapter, pin);
  assert.equal(validateOwnedRuntimeConfig(base).childAdapter, null);
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, childAdapter: { ...pin, extra: true } }),
    /relay_config_unknown_field/);
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, childAdapter: { ...pin, sha256: "abc" } }),
    /owned_runtime_config_invalid/);
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, childAdapter: { ...pin, qualified: "yes" } }),
    /owned_runtime_config_invalid/);
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, childAdapter: { ...pin, path: "relative.mjs" } }),
    /owned_runtime_config_invalid/);
  // Finding 5: qualified requires the whole-tree manifest.
  assert.throws(() => validateOwnedRuntimeConfig(
    { ...base, childAdapter: { ...pin, qualified: true } }),
    /owned_runtime_config_invalid/);
  const manifest = [
    { path: "child-adapter.mjs", sha256: pin.sha256 },
    { path: "native\\helper.node",
      sha256: `sha256:${"b".repeat(64)}` },
  ];
  const qualified = validateOwnedRuntimeConfig({ ...base,
    childAdapter: { ...pin, qualified: true, manifest } });
  assert.deepEqual(qualified.childAdapter.manifest, [
    manifest[0],
    { path: "native/helper.node", sha256: manifest[1].sha256 },
  ]);
  for (const bad of [
    [],
    [{ path: "../escape.mjs", sha256: pin.sha256 }],
    [{ path: "/abs.mjs", sha256: pin.sha256 }],
    [{ path: "a.mjs", sha256: "abc" }],
    [{ path: "a.mjs", sha256: pin.sha256, extra: true }],
    [{ path: "a.mjs", sha256: pin.sha256 },
      { path: "A.mjs", sha256: pin.sha256 }],
  ]) {
    assert.throws(() => validateOwnedRuntimeConfig({ ...base,
      childAdapter: { ...pin, qualified: true, manifest: bad } }),
    /owned_runtime_config_invalid|relay_config_unknown_field/);
  }
});
