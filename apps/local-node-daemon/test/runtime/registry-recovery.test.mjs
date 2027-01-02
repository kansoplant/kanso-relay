// Registry lock recovery + guarded publication (PR #133
// findings 4/7/12): single-winner recovery under real
// interleavings, exact token/identity fencing, prior-version
// FAILED records without settlement evidence reopening, and
// Windows guarded publication through the fixture protector.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeRegistry } from "../../src/runtime/registry.mjs";
import {
  LifecycleState as S, createLaunchRecord, transitionRecord,
  validateRequested, isSettledTerminalRecord, isBlockingPriorRecord,
} from "../../src/runtime/lifecycle.mjs";
import { reconcilePriorLaunches }
  from "../../src/runtime/supervisor-recovery.mjs";
import { createPathGuard }
  from "../../src/owned-runtime/path-guard.mjs";
import {
  makeWindowsFixture, registryOptionsForHost, SIM_OWNER_SID,
} from "../fixtures/windows-protector.mjs";

const digest = "a".repeat(64);
const requested = () => validateRequested({
  agentId: "agent-1", accountId: "acct", groupId: "grp-1",
  homeIdentity: "vol1:file1", codexHome: "/homes/.codex",
  cwd: "/ws", executable: "/sim/codex", model: "model-a",
  policy: "workspace-write",
});
const mint = (registry, id) => registry.mintLaunch({
  agentId: "agent-1", launchId: id, nowMs: 1000,
  buildRecord: ({ launchId, localSessionSequence }) =>
    createLaunchRecord({ launchId, localSessionSequence,
      requested: requested(), configDigest: digest, nowMs: 1000 }),
});

function root(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "registry-rec-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A dead pid: spawn-free approach — a pid far above any live
// process on the host is ESRCH; verify before relying on it.
function deadPid() {
  for (const pid of [2_147_483_646, 1_999_999_999, 987_654_321]) {
    try { process.kill(pid, 0); } catch (e) {
      // Windows reports dead/out-of-range pids as EINVAL
      // where POSIX reports ESRCH (see registry-lock pidAlive).
      if (e.code === "ESRCH" || e.code === "EINVAL") return pid;
    }
  }
  throw new Error("no dead pid available");
}

function writeStaleLock(dir, token = "stale-token") {
  fs.writeFileSync(join(dir, "supervisor.lock"),
    `${JSON.stringify({ pid: deadPid(), token })}\n`,
    { mode: 0o600 });
}

test("recoverLock is single-winner under interleaving", (t) => {
  const dir = root(t);
  writeStaleLock(dir);
  const a = new RuntimeRegistry(dir, registryOptionsForHost());
  const b = new RuntimeRegistry(dir, registryOptionsForHost());
  const attempts = [];
  const lock = a.recoverLock({ priorOwnerDead: true, hooks: {
    afterRecoverySlot: () => {
      // Second recoverer and fresh acquirer both fail closed
      // while A holds the recovery slot.
      attempts.push(() => b.recoverLock({ priorOwnerDead: true }));
      attempts.push(() => b.acquireLock());
    },
    beforeStaleRename: () => {
      attempts.push(() => b.acquireLock());
    },
    afterStaleRename: () => {
      // Even with the lock path momentarily free, B cannot
      // claim it mid-recovery.
      attempts.push(() => b.acquireLock());
      attempts.push(() => b.recoverLock({ priorOwnerDead: true }));
    },
  } });
  assert.equal(attempts.length, 5);
  for (const attempt of attempts) {
    assert.throws(attempt, /registry_supervisor_locked/);
  }
  assert.equal(a.holdsLock, true);
  assert.equal(b.holdsLock, false);
  // Winner publishes; loser cannot.
  mint(a, "launch-a");
  assert.throws(() => mint(b, "launch-b"),
    /registry_supervisor_locked/);
  lock.release();
  const lockB = b.acquireLock();
  mint(b, "launch-b");
  lockB.release();
});

test("recoverLock refuses live owner and unproven recovery", (t) => {
  const dir = root(t);
  const holder = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = holder.acquireLock();
  const other = new RuntimeRegistry(dir, registryOptionsForHost());
  assert.throws(() => other.recoverLock({ priorOwnerDead: true }),
    /registry_supervisor_locked/);
  assert.throws(() => other.recoverLock({}),
    /registry_supervisor_locked/);
  lock.release();
  writeStaleLock(dir);
  assert.throws(() => other.recoverLock({}),
    /registry_supervisor_locked/);
  const recovered = other.recoverLock({ priorOwnerDead: true });
  recovered.release();
});

test("stale recovery slot from a dead recoverer is taken over once", (t) => {
  const dir = root(t);
  writeStaleLock(dir);
  fs.writeFileSync(join(dir, "supervisor.lock.recovery"),
    `${JSON.stringify({ pid: deadPid(), token: "dead-slot",
      targetToken: "stale-token", targetIdentity: "0:0" })}\n`,
    { mode: 0o600 });
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = registry.recoverLock({ priorOwnerDead: true });
  assert.equal(registry.holdsLock, true);
  lock.release();
  assert.equal(fs.existsSync(join(dir, "supervisor.lock.recovery")),
    false);
});

test("publish fencing refuses after lock file replacement", (t) => {
  const dir = root(t);
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = registry.acquireLock();
  mint(registry, "launch-1");
  // Replace the lock file under the holder (foreign writer):
  // fencing must refuse the next publish, and release must
  // not unlink the replacement.
  fs.unlinkSync(join(dir, "supervisor.lock"));
  fs.writeFileSync(join(dir, "supervisor.lock"),
    `${JSON.stringify({ pid: process.pid, token: "foreign" })}\n`,
    { mode: 0o600 });
  assert.throws(() => mint(registry, "launch-2"),
    /registry_supervisor_locked/);
  lock.release();
  const held = JSON.parse(fs.readFileSync(
    join(dir, "supervisor.lock"), "utf8"));
  assert.equal(held.token, "foreign");
});

test("FAILED without settlement evidence reopens unresolved", (t) => {
  const dir = root(t);
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = registry.acquireLock();
  const record = mint(registry, "launch-legacy");
  // Prior-version persisted shape: failed, settlement null.
  const failed = transitionRecord(record, S.FAILED,
    { failureCode: "launch_failed" }, 2000);
  assert.equal(failed.settlement, null);
  registry.saveLaunch(failed, 2000);
  const persisted = registry.launch("launch-legacy");
  assert.equal(isSettledTerminalRecord(persisted), false);
  assert.equal(isBlockingPriorRecord(persisted), true);
  const priors = reconcilePriorLaunches(
    { registry, now: () => 3000 });
  assert.equal(priors.length, 1);
  const reopened = registry.launch("launch-legacy");
  assert.equal(reopened.state, S.UNRESOLVED);
  assert.equal(reopened.settlement.unresolved, true);
  assert.equal(reopened.settlement.intendedTerminal, S.FAILED);
  lock.release();
});

test("FAILED with positive settlement evidence is settled", (t) => {
  const dir = root(t);
  const registry = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock = registry.acquireLock();
  const record = mint(registry, "launch-settled");
  const failed = transitionRecord(record, S.FAILED, {
    failureCode: "launch_failed",
    settlement: { unresolved: false, reason: "launch_failed" },
  }, 2000);
  registry.saveLaunch(failed, 2000);
  const persisted = registry.launch("launch-settled");
  assert.equal(isSettledTerminalRecord(persisted), true);
  assert.equal(isBlockingPriorRecord(persisted), false);
  assert.equal(reconcilePriorLaunches(
    { registry, now: () => 3000 }).length, 0);
  lock.release();
});

test("windows guarded registry publication through fixture", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture({ aliasFinalPath: true });
  const guard = createPathGuard({ platform: "win32",
    inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: true },
    durability: fixture.durabilityBinding });
  assert.equal(guard.claimable, true);
  const registryDir = join(dir, "registry");
  const registry = new RuntimeRegistry(registryDir, { guard });
  const lock = registry.acquireLock();
  const record = mint(registry, "launch-win");
  assert.equal(record.localSessionSequence, 1);
  const read = registry.read();
  assert.equal(read.ok, true);
  assert.equal(read.files["registry.json"].launches["launch-win"]
    .state, S.SPAWN_INTENT);
  // Registry dir, revisions and the lock itself were CREATED
  // through the protected boundary (finding 6), not plain fs.
  assert.ok(fixture.createdPaths.includes(registryDir));
  assert.ok(fixture.createdPaths.includes(
    join(registryDir, "revisions")));
  assert.ok(fixture.createdPaths.includes(
    join(registryDir, "supervisor.lock")));
  // Revision + manifest went through the protected boundary.
  assert.ok(fixture.publishedPaths.some(
    (p) => p.endsWith("manifest.json")));
  assert.ok(fixture.publishedPaths.some(
    (p) => p.endsWith("registry.json")));
  lock.release();
  // Recovery of a stale lock also works under the guard.
  writeStaleLock(registryDir);
  const recovered = registry.recoverLock({ priorOwnerDead: true });
  // The recovery slot was also created through the boundary.
  assert.ok(fixture.createdPaths.includes(
    join(registryDir, "supervisor.lock.recovery")));
  mint(registry, "launch-win-2");
  recovered.release();
});

test("windows registry without guard refuses before creating anything", (t) => {
  const dir = join(root(t), "registry");
  assert.throws(
    () => new RuntimeRegistry(dir, { platform: "win32" }),
    /windows_protected_path_unavailable/);
  // Fail-closed means no plain-created tree left behind.
  assert.equal(fs.existsSync(dir), false);
});

test("windows guard without creation mechanic fails lock closed, creates nothing", (t) => {
  const dir = root(t);
  const fixture = makeWindowsFixture();
  // Inspector/ACL/publish present and namespace qualified,
  // but the binding has no atomic protected-creation
  // mechanic: lock acquisition must refuse, not plain-create.
  const { provisionProtectedPath, ...binding } =
    fixture.durabilityBinding;
  void provisionProtectedPath;
  const guard = createPathGuard({ platform: "win32",
    inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: binding });
  assert.equal(guard.claimable, true);
  assert.equal(guard.canCreateProtected, false);
  const registryDir = join(dir, "registry");
  fs.mkdirSync(join(registryDir, "revisions"), { recursive: true });
  const registry = new RuntimeRegistry(registryDir, { guard });
  assert.throws(() => registry.acquireLock(),
    /windows_protected_path_unavailable/);
  assert.equal(fs.existsSync(join(registryDir, "supervisor.lock")),
    false);
});
