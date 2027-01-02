// PR #136 round-3 regressions P1-R2-1 / P1-R2-6:
// (1) child_adapter_unavailable alone is not proven
// not-created — creation_receipt_timeout /
// helper_exited_before_receipt keep the probe home lock
// plus durable unresolved receipt, and no second probe
// spawns; only explicit childCreated=false releases.
// (2) An empty/malformed/unknown state-lock owner is
// never taken over by age, even when a live owner is
// paused holding the fd before writing metadata; only
// exact dead-owner proof recovers the lock.
// Simulated only: temp dirs, fake adapter, no real
// account, login, home credential or provider process.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultQuotaProbe }
  from "../../src/owned-runtime/default-quota-probe.mjs";
import { acquireStateLock, currentOwner }
  from "../../src/owned-runtime/account-state-lock.mjs";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function probeFixture(t, createSuspended) {
  const dir = tempDir(t, "probe-lock-r3-");
  const groupRoot = join(dir, "group-a");
  const home = join(groupRoot, "accounts", "acct-a");
  fs.mkdirSync(home, { recursive: true });
  const statuses = [];
  const registry = {
    groups: [{ groupId: "group-a", stateRoot: groupRoot,
      accounts: [{ accountId: "acct-a", home }] }],
    providerIdentityHash: () => null,
    setAccountStatus: (groupId, accountId, status) =>
      statuses.push([groupId, accountId, status]),
  };
  const owned = { executable: "/sim/codex", cwd: dir,
    providerVersionPin: "codex-1.2.3+sha256:abc" };
  const makeProbe = () => createDefaultQuotaProbe({
    registry, owned, env: {},
    childAdapter: { createSuspended } });
  return {
    dir, statuses, probe: makeProbe(), makeProbe,
    lockPath: join(groupRoot, "reservations", "acct-a.lock"),
    receiptPath: join(groupRoot, "reservations",
      "acct-a.probe-unresolved.json"),
  };
}

for (const detail of ["creation_receipt_timeout",
  "helper_exited_before_receipt"]) {
  test(`P1-R2-1: ${detail} keeps lock, no second spawn`,
    async (t) => {
      let spawns = 0;
      const fx = probeFixture(t, async () => {
        spawns += 1;
        // Real adapter taxonomy: same code, ambiguous
        // creation, no childCreated=false proof attached.
        throw Object.assign(
          new Error("child_adapter_unavailable"),
          { code: "child_adapter_unavailable", detail });
      });
      assert.equal(fx.probe.qualified, false);
      await assert.rejects(fx.probe({ accountId: "acct-a" }),
        (err) => err.code === "child_adapter_unavailable" &&
          err.detail === detail &&
          err.childCreated === undefined);
      assert.equal(spawns, 1);
      // Lock NOT released; durable unresolved receipt and
      // quarantine retained for exact reconciliation.
      assert.equal(fs.existsSync(fx.lockPath), true);
      const receipt = JSON.parse(
        fs.readFileSync(fx.receiptPath, "utf8"));
      assert.equal(receipt.state, "unresolved");
      assert.equal(receipt.reason,
        "probe_child_creation_ambiguous");
      assert.equal(receipt.childCreated, "unknown");
      assert.equal(receipt.child, null);
      assert.deepEqual(fx.statuses,
        [["group-a", "acct-a", "quarantined"]]);
      // Second probe — same factory and a fresh one reading
      // the durable receipt — refuses without spawning.
      await assert.rejects(fx.probe({ accountId: "acct-a" }),
        /probe_child_exit_unverified/);
      await assert.rejects(
        fx.makeProbe()({ accountId: "acct-a" }),
        /probe_child_exit_unverified/);
      assert.equal(spawns, 1);
      assert.equal(fs.existsSync(fx.lockPath), true);
    });
}

test("P1-R2-1: explicit childCreated=false releases lock",
  async (t) => {
    let spawns = 0;
    const fx = probeFixture(t, async () => {
      spawns += 1;
      throw Object.assign(
        new Error("child_adapter_unavailable"), {
          code: "child_adapter_unavailable",
          detail: "artifact_not_qualified",
          childCreated: false,
        });
    });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await assert.rejects(fx.probe({ accountId: "acct-a" }),
        (err) => err.code === "child_adapter_unavailable" &&
          err.childCreated === false);
      assert.equal(spawns, attempt);
      assert.equal(fs.existsSync(fx.lockPath), false);
      assert.equal(fs.existsSync(fx.receiptPath), false);
    }
    assert.deepEqual(fx.statuses, []);
  });

test("P1-R2-6: unknown/malformed owner never aged out",
  (t) => {
    const dir = tempDir(t, "state-lock-r3-");
    const old = new Date(Date.now() - 3_600_000);
    const bodies = ["", "{not-json", "[]\n", "\"owner\"\n",
      `${JSON.stringify({ token: "no-pid" })}\n`,
      `${JSON.stringify({ pid: "123", token: "bad-pid" })}\n`];
    bodies.forEach((body, index) => {
      const lockPath = join(dir, `unknown-${index}.lock`);
      fs.writeFileSync(lockPath, body, { mode: 0o600 });
      fs.utimesSync(lockPath, old, old);
      const ino = fs.statSync(lockPath).ino;
      assert.throws(
        () => acquireStateLock(lockPath, { timeoutMs: 80 }),
        /account_state_lock_timeout/, `body ${index}`);
      // Fenced untouched: same file, same bytes.
      assert.equal(fs.statSync(lockPath).ino, ino);
      assert.equal(fs.readFileSync(lockPath, "utf8"), body);
    });
  });

test("P1-R2-6: live owner paused before metadata write",
  (t) => {
    const dir = tempDir(t, "state-lock-r3-live-");
    const lockPath = join(dir, "paused.lock");
    // Owner claimed the lock O_EXCL and is paused (or slow)
    // before writing metadata; mtime is already ancient.
    const fd = fs.openSync(lockPath, "wx", 0o600);
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(lockPath, old, old);
    assert.throws(
      () => acquireStateLock(lockPath, { timeoutMs: 100 }),
      /account_state_lock_timeout/);
    assert.equal(fs.readFileSync(lockPath, "utf8"), "");
    // Owner resumes and completes its metadata write on the
    // same fd; the lock was never taken over meanwhile.
    fs.writeFileSync(fd, `${JSON.stringify({
      ...currentOwner("paused"), token: "paused-token" })}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    assert.equal(JSON.parse(
      fs.readFileSync(lockPath, "utf8")).token, "paused-token");
    // Live owner still fences a waiter.
    assert.throws(
      () => acquireStateLock(lockPath, { timeoutMs: 80 }),
      /account_state_lock_timeout/);
    assert.equal(JSON.parse(
      fs.readFileSync(lockPath, "utf8")).token, "paused-token");
    // Explicit owner release / operator reconciliation of
    // the exact file is the recovery path.
    fs.unlinkSync(lockPath);
    const release = acquireStateLock(lockPath,
      { timeoutMs: 1000 });
    release();
    assert.equal(fs.existsSync(lockPath), false);
  });

test("P1-R2-6: proven-dead owner still recovers", (t) => {
  const dir = tempDir(t, "state-lock-r3-dead-");
  const lockPath = join(dir, "dead.lock");
  // Real exited pid; bogus start identity also covers pid
  // reuse (mismatched start proves the owner is gone).
  const exited = spawnSync(process.execPath, ["-e", ""],
    { encoding: "utf8" });
  assert.equal(exited.status, 0);
  fs.writeFileSync(lockPath, `${JSON.stringify({
    ownerId: "gone", pid: exited.pid, processStart: "1",
    token: "dead-token" })}\n`, { mode: 0o600 });
  const release = acquireStateLock(lockPath,
    { timeoutMs: 1000 });
  assert.notEqual(JSON.parse(
    fs.readFileSync(lockPath, "utf8")).token, "dead-token");
  release();
  assert.equal(fs.existsSync(lockPath), false);
});
