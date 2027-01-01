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
import { commitConfigRevision, readCommittedConfig }
  from "../../src/provision/finalize.mjs";
import {
  SIM_OWNER_SID, makeWindowsFixture,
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
  const registry = new RuntimeRegistry(registryDir);
  const lock = registry.acquireLock();
  registry.publish({ "registry.json": {
    schemaVersion: 1, counters: {}, launches: {},
  } });
  const guard = createPathGuard({});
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

test("posix guard refuses symlink and hardlink aliases", (t) => {
  const dir = root(t);
  const guard = createPathGuard({});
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
  fs.mkdirSync(join(dir, "config", "revisions"), { recursive: true });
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
