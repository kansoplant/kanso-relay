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
// `qualified` is hard false: the exact wire shape at the
// pinned provider still needs Windows qualification
// (§9.3), so production claimable stays locked and this
// probe never runs on the claim path until a qualified
// probe is injected after that qualification. No fake
// quota is synthesized anywhere here; every failure is a
// quota_unknown snapshot or a coded throw the caller
// clears to unknown.
import fs from "node:fs";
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
    let fd;
    try {
      fd = fs.openSync(
        reservationLockPath(group, account.accountId), "wx", 0o600);
    } catch { return null; }
    try {
      fs.writeFileSync(fd, `${JSON.stringify({
        probe: true, accountId: account.accountId,
        groupId: group.groupId, pid: process.pid,
        atMs: now() })}\n`);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return () => {
      try {
        fs.unlinkSync(
          reservationLockPath(group, account.accountId));
      } catch { /* already gone */ }
    };
  }

  async function probeViaChild(group, account, identity) {
    // Lock before spawn: the home has exactly one owner
    // from the first byte the probe child could write.
    const release = acquireHomeLock(group, account);
    if (!release) fail("quota_unknown"); // home_busy
    let lockHeld = true;
    const releaseOnce = () => {
      if (lockHeld) { lockHeld = false; release(); }
    };
    const spec = buildSpawnSpec({
      requested: { executable: owned.executable,
        cwd: owned.cwd, codexHome: account.home },
      args: ["app-server"], sourceEnv: env });
    let child = null;
    let connection = null;
    try {
      try {
        child = await childAdapter.createSuspended(spec);
      } catch (err) {
        if (err?.child) child = err.child;
        throw err;
      }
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
        try { await child.terminateTree?.(); } catch { /* verify */ }
        const exited = typeof child.verifyExit === "function" &&
          await child.verifyExit().catch(() => false) === true;
        releaseOnce();
        if (!exited) fail("probe_child_exit_unverified");
      } else {
        releaseOnce();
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
