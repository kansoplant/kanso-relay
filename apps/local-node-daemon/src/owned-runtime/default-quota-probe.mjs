// Default quota probe wiring (plan v0.7 §5/§9.3/§9.4):
// probeAccountQuota over createAppServerProbeConnection,
// one home owner at a time. An account with no active
// session is probed by a short-lived app-server child in
// exactly that account's home, spawned through the same
// qualified child adapter as the session (suspended in
// Job, creation retained, terminated + exit verified) and
// held under the account's exclusive lock file — the same
// lock file a reservation creates, so probe and session
// can never own the home at once. The reserved account of
// the active session is probed over the supervisor-owned
// connection instead, never a second app-server.
//
// Exit is proven before the lock ever drops: an unverified
// probe child (or ambiguous creation with no handle) keeps
// the lock, writes a durable unresolved/quarantine receipt
// naming the exact child, and quarantines the account, so
// no second probe or session can own the home until that
// exact child's exit is verified. A surviving lock/receipt
// also quarantines on registry load after a crash.
//
// `qualified` is hard false: the exact wire shape at the
// pinned provider still needs Windows qualification
// (§9.3), so production claimable stays locked and this
// probe never runs on the claim path until a qualified
// probe is injected after that qualification. No fake
// quota is synthesized anywhere here; every failure is a
// quota_unknown snapshot or a coded throw the caller
// clears to unknown.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  assertSuspendedInJob, buildSpawnSpec,
} from "../runtime/child-adapter.mjs";
import { canonicalizeAccountHome }
  from "./account-identity.mjs";
import { reservationLockPath }
  from "./account-group-state.mjs";
import { probeAccountQuota } from "./quota-probe.mjs";
import { createAppServerProbeConnection }
  from "./probe-connection.mjs";
import { assertProviderVersionPin }
  from "./provider-policy.mjs";
import { currentOwner } from "./account-state-lock.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function createDefaultQuotaProbe({
  registry, owned, childAdapter, guard = null,
  getConnection = () => null,
  getCurrentReservation = () => null,
  env = process.env, now = () => Date.now(),
  platform = process.platform,
} = {}) {
  if (!registry || !owned || !childAdapter) {
    fail("quota_probe_unavailable");
  }

  function locate(account) {
    for (const group of registry.groups) {
      const found = group.accounts
        .find((a) => a.accountId === account?.accountId);
      if (found) return { group, account: found };
    }
    return null;
  }

  // Exclusive home lock: the reservation lock file itself,
  // created O_EXCL. Held by a reservation or another probe
  // -> null (home_busy), never raced.
  function acquireHomeLock(group, account) {
    const dir = join(group.stateRoot, "reservations");
    if (guard?.ensureProtectedDir) guard.ensureProtectedDir(dir);
    else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockBody = `${JSON.stringify({
      probe: true, accountId: account.accountId,
      groupId: group.groupId, owner: currentOwner(null),
      atMs: now() })}\n`;
    if (guard?.createExclusiveFile) {
      // Windows claimable path: protected exclusive create
      // (atomic DACL + namespace flush), never plain fs.
      try {
        guard.createExclusiveFile(
          reservationLockPath(group, account.accountId), lockBody);
      } catch { return null; }
      return () => {
        try {
          fs.unlinkSync(
            reservationLockPath(group, account.accountId));
        } catch { /* already gone */ }
      };
    }
    let fd;
    try {
      fd = fs.openSync(
        reservationLockPath(group, account.accountId), "wx", 0o600);
    } catch { return null; }
    try {
      fs.writeFileSync(fd, lockBody);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return () => {
      try {
        fs.unlinkSync(
          reservationLockPath(group, account.accountId));
      } catch { /* already gone */ }
    };
  }

  // Unresolved probe ownership retained by this factory:
  // key -> {child, release, quarantined}. The lock file and
  // receipt on disk are the durable half; the child handle
  // here is the only way to prove that exact child's exit.
  const unresolved = new Map();
  const unresolvedKey = (group, account) =>
    `${group.groupId}\0${account.accountId}`;
  const receiptPath = (group, account) => join(
    group.stateRoot, "reservations",
    `${account.accountId}.probe-unresolved.json`);

  function writeUnresolvedReceipt(group, account, reason, child) {
    const dir = join(group.stateRoot, "reservations");
    if (guard?.ensureProtectedDir) guard.ensureProtectedDir(dir);
    else fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const body = `${JSON.stringify({
      version: 1, state: "unresolved", probe: true,
      accountId: account.accountId, groupId: group.groupId,
      reason, childCreated: child ? true : "unknown",
      child: child ? {
        pid: child.pid ?? null,
        creationIdentity: child.creationIdentity ?? null,
      } : null,
      pid: process.pid, atMs: now(),
    }, null, 2)}\n`;
    if (guard?.publishFile) {
      // Protected publish: write-through move + parent flush
      // on Windows, tmp+fsync+rename+dir-fsync on POSIX. A
      // plain rename here would leave the quarantine receipt
      // namespace-unflushed exactly when it matters.
      guard.publishFile(receiptPath(group, account), body);
      return;
    }
    const tmp = `${receiptPath(group, account)}` +
      `.tmp-${process.pid}-${randomUUID()}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, receiptPath(group, account));
    const dfd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  }

  // Keep the home lock, persist the receipt, quarantine the
  // account: no second probe/session owns this home until
  // the exact child's exit is verified (settleUnresolved).
  function retainUnresolved(group, account, reason, child, release) {
    try {
      writeUnresolvedReceipt(group, account, reason, child);
    } catch { /* lock alone still blocks; load quarantines */ }
    let quarantined = false;
    try {
      if (typeof registry.setAccountStatus === "function") {
        registry.setAccountStatus(
          group.groupId, account.accountId, "quarantined");
        quarantined = true;
      }
    } catch { /* receipt + lock still block */ }
    unresolved.set(unresolvedKey(group, account),
      { child, release, quarantined });
  }

  async function verifyChildExit(child) {
    try { await child.terminateTree?.(); } catch { /* verify */ }
    return typeof child.verifyExit === "function" &&
      await child.verifyExit().catch(() => false) === true;
  }

  // Before any spawn: a retained entry (or a receipt left by
  // another process/factory) refuses until the exact child
  // is proven exited; only then receipt, lock and quarantine
  // clear, in that order.
  async function settleUnresolved(group, account) {
    const key = unresolvedKey(group, account);
    const entry = unresolved.get(key);
    if (!entry) {
      if (fs.existsSync(receiptPath(group, account))) {
        fail("probe_child_exit_unverified");
      }
      return;
    }
    if (!entry.child ||
        !await verifyChildExit(entry.child)) {
      fail("probe_child_exit_unverified");
    }
    try {
      fs.unlinkSync(receiptPath(group, account));
    } catch (err) {
      if (err?.code !== "ENOENT") {
        fail("probe_child_exit_unverified");
      }
    }
    entry.release();
    unresolved.delete(key);
    if (entry.quarantined) {
      try {
        registry.setAccountStatus(
          group.groupId, account.accountId, "login_required");
      } catch { /* stays quarantined; re-probe still runs */ }
    }
  }

  async function probeViaChild(group, account, identity) {
    await settleUnresolved(group, account);
    // Lock before spawn: the home has exactly one owner
    // from the first byte the probe child could write.
    const release = acquireHomeLock(group, account);
    if (!release) fail("quota_unknown"); // home_busy
    let child = null;
    let connection = null;
    let spawnAttempted = false;
    let provenNotCreated = false;
    try {
      const spec = buildSpawnSpec({
        requested: { executable: owned.executable,
          cwd: owned.cwd, codexHome: account.home },
        args: ["app-server"], sourceEnv: env });
      spawnAttempted = true;
      let raw;
      try {
        raw = await childAdapter.createSuspended(spec);
      } catch (err) {
        if (err?.child && typeof err.child === "object") {
          child = err.child;
        } else if (err?.childCreated === false) {
          // Only explicit proven-not-created evidence may
          // drop the lock. The bare code
          // child_adapter_unavailable is NOT such proof:
          // the real adapter reuses it for
          // creation_receipt_timeout and
          // helper_exited_before_receipt, where a child may
          // exist with no receipt/exit proof. Those stay
          // ambiguous and retain ownership below until
          // exact exit/ownership reconciliation.
          provenNotCreated = true;
        }
        throw err;
      }
      // Retain any created handle before validating it.
      if (raw && typeof raw === "object") child = raw;
      assertSuspendedInJob(child);
      connection = createAppServerProbeConnection({
        child, now, assertVersionPin: assertProviderVersionPin,
        providerVersionPin: owned.providerVersionPin });
      await child.resume();
      // Lock release is ours, after exit verification
      // below — never while the probe child may still live.
      return await probeAccountQuota({
        connection, ...identity, now,
        acquireHomeLock: async () => () => {} });
    } finally {
      try { connection?.close(); } catch { /* closed */ }
      if (child) {
        if (await verifyChildExit(child)) {
          release();
        } else {
          retainUnresolved(group, account,
            "probe_child_exit_unverified", child, release);
          fail("probe_child_exit_unverified");
        }
      } else if (spawnAttempted && !provenNotCreated) {
        // Creation ambiguous: a child may exist with no
        // handle to verify, so ownership is retained and
        // the original creation error propagates.
        retainUnresolved(group, account,
          "probe_child_creation_ambiguous", null, release);
      } else {
        release();
      }
    }
  }

  async function probe(account) {
    const located = locate(account);
    if (!located) fail("quota_unknown");
    const { group, account: declared } = located;
    let canonicalHomeKey;
    try {
      ({ canonicalHomeKey } = canonicalizeAccountHome(
        declared.home, { platform }));
    } catch { fail("quota_unknown"); }
    const identity = {
      accountId: declared.accountId, groupId: group.groupId,
      canonicalHomeKey,
      expectedIdentityHash: registry.providerIdentityHash(
        group.groupId, declared.accountId),
    };
    const current = getCurrentReservation();
    const connection = getConnection();
    if (current?.account?.accountId === declared.accountId &&
        connection?.readOnlyRequest) {
      // Active session: read through the supervisor-owned
      // connection under its reservation, no second owner.
      return probeAccountQuota({
        connection: {
          initialize: async () => {},
          request: (method, params, opts) =>
            connection.readOnlyRequest(method, params, opts),
        },
        ...identity, now,
        homeOwnership: "supervisor_connection" });
    }
    return probeViaChild(group, declared, identity);
  }

  // Windows qualification has not happened: hard false.
  probe.qualified = false;
  return probe;
}
