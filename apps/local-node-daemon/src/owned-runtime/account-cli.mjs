// Account/group CLI core (plan v0.7 §3 + §6, slice B):
// group add/list, account add/list/disable/enable/remove,
// status (redacted). This module is the command logic only;
// slice A wires it to config v2 publication (manifest commit
// pointer) through the injected store:
//
//   store.readState() -> Promise<state>
//   store.commit(mutator) -> Promise<state>
//     mutator(draft) mutates a draft state or throws a coded
//     error; commit publishes atomically or not at all.
//
//   state = { groups: [{ groupId, label, binding, stateRoot,
//     enabled, accounts: [{ accountId, label, home,
//     canonicalHomeKey, providerIdentityHash,
//     identityRedacted, status, enabled, quotaSnapshot,
//     activeLaunchId, unresolved }] }] }
//   status: login_required|ready|disabled|exhausted|
//           quarantined (quotaSnapshot from quota-probe)
//
// The daemon never stores a password and never copies an
// auth.json: `account add` creates a fresh private home in
// login_required state and the Owner logs in interactively
// in exactly that home. Remove refuses while a launch is
// active or a settlement is unresolved, and archives the
// home by default; hard purge needs allowPurge, which the
// wiring only sets on explicit Owner confirmation.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  assertAccountRegistrable, canonicalizeAccountHome,
} from "./account-identity.mjs";
import { quotaGate } from "./quota-probe.mjs";

function fail(code) {
  const e = new Error(code); e.code = code; throw e;
}
const STATUSES = new Set(["login_required", "ready",
  "disabled", "exhausted", "quarantined"]);

function parseFlags(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) fail("cli_arguments_invalid");
    const key = arg.slice(2);
    if (key === "json" || key === "purge") {
      flags[key] = true;
    } else if (i + 1 < args.length &&
        !args[i + 1].startsWith("--")) {
      flags[key] = args[i + 1];
      i += 1;
    } else {
      fail("cli_arguments_invalid");
    }
  }
  return flags;
}
const need = (flags, key) => {
  const v = flags[key];
  if (typeof v !== "string" || v.trim() === "") {
    fail("cli_arguments_invalid");
  }
  return v.trim();
};
const allAccounts = (state) => (state?.groups ?? []).flatMap(
  (g) => (g.accounts ?? []).map((a) => ({ ...a, groupId: g.groupId })));
const findGroup = (state, groupId) =>
  (state?.groups ?? []).find((g) => g.groupId === groupId) ?? null;
function findAccount(state, accountId) {
  for (const group of state?.groups ?? []) {
    const account = (group.accounts ?? [])
      .find((a) => a.accountId === accountId);
    if (account) return { group, account };
  }
  return null;
}

/** Redacted public view: never identity hash, never secret. */
export function redactAccount(group, account, nowMs) {
  const snap = account.quotaSnapshot ?? null;
  const gate = snap ? quotaGate(snap, { nowMs,
    accountId: account.accountId, groupId: group.groupId,
    canonicalHomeKey: account.canonicalHomeKey,
    providerIdentityHash: account.providerIdentityHash })
    : { ok: false, code: "quota_unknown" };
  return Object.freeze({
    groupId: group.groupId, accountId: account.accountId,
    label: account.label,
    status: STATUSES.has(account.status)
      ? account.status : "quarantined",
    enabled: account.enabled === true,
    identity: account.identityRedacted ?? null,
    quotaRemainingPercent: snap?.remainingPercent ?? null,
    quotaProbedAtMs: snap?.probedAtMs ?? null,
    claimableQuota: gate.ok,
    quotaBlocker: gate.ok ? null : gate.code,
    active: Boolean(account.activeLaunchId),
    unresolved: account.unresolved === true,
  });
}

const line = (a) =>
  `${a.accountId}  ${a.label}  status=${a.status} ` +
  `enabled=${a.enabled} identity=${a.identity ?? "-"} ` +
  `quota=${a.quotaRemainingPercent ?? "-"}% ` +
  `claimable=${a.claimableQuota}` +
  (a.quotaBlocker ? ` blocker=${a.quotaBlocker}` : "");

export function createAccountCli({
  store, guard = null, now = () => Date.now(),
  mintId = (prefix) => `${prefix}-${randomUUID()}`,
  platform = process.platform,
  mkdirImpl = (p) => fs.mkdirSync(p,
    { recursive: false, mode: 0o700 }),
  renameImpl = (from, to) => fs.renameSync(from, to),
  rmImpl = (p) => fs.rmSync(p, { recursive: true }),
  canonicalize = (home) =>
    canonicalizeAccountHome(home, { platform }),
  allowPurge = false,
} = {}) {
  if (!store || typeof store.readState !== "function" ||
      typeof store.commit !== "function") {
    fail("cli_store_unavailable");
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const fenceOf = (home) =>
    pathApi.join(home, ".kanso-exclusive-owner");
  function plantFence(home) {
    const token = randomUUID();
    const fd = fs.openSync(fenceOf(home), "wx", 0o600);
    try { fs.writeSync(fd, token); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    const stat = fs.lstatSync(home);
    const ownership = { token,
      identity: `${stat.dev}:${stat.ino}` };
    if (!fenceIntact(home, ownership)) {
      fail("protected_path_replaced");
    }
    return ownership;
  }
  function fenceIntact(home, ownership) {
    if (!ownership?.token) return false;
    try {
      const stat = fs.lstatSync(home);
      return stat.isDirectory() && !stat.isSymbolicLink() &&
        `${stat.dev}:${stat.ino}` === ownership.identity &&
        fs.readFileSync(fenceOf(home), "utf8").trim() ===
          ownership.token;
    } catch { return false; }
  }

  async function groupAdd(flags) {
    const label = need(flags, "label");
    const binding = need(flags, "binding");
    const stateRoot = need(flags, "state-root");
    if (!pathApi.isAbsolute(stateRoot)) {
      fail("cli_arguments_invalid");
    }
    const groupId = mintId("grp");
    const group = { groupId, label, binding, stateRoot,
      enabled: true, accounts: [] };
    await store.commit((draft) => {
      draft.groups ??= [];
      // One group per project/Relay binding (§2): a second
      // group for the same binding would split isolation.
      if (draft.groups.some((g) => g.binding === binding ||
          g.groupId === groupId ||
          g.stateRoot === stateRoot)) {
        fail("group_duplicate");
      }
      draft.groups.push(structuredClone(group));
    });
    return { group: { groupId, label, binding, enabled: true,
      accounts: 0 } };
  }

  async function accountAdd(flags) {
    const groupId = need(flags, "group");
    const label = need(flags, "label");
    const state = await store.readState();
    const group = findGroup(state, groupId);
    if (!group) fail("group_not_found");
    const accountId = mintId("acct");
    const home = pathApi.join(group.stateRoot, "accounts",
      accountId);
    // Fresh private home, created exclusively: an existing
    // directory is never adopted (it may belong to Pool or
    // another group — one home, one owner, §3). The created
    // directory's identity is retained so rollback below can
    // remove only the exact object this call created.
    let createdIdentity = null;
    let ownership = null;
    if (guard?.ensureProtectedDir) {
      // Protected creation only; a plain mkdir would leave
      // an unprotected home behind even when the guarded
      // publish later refuses. Exclusive create refuses
      // EEXIST — ensure/adopt would register (and on failed
      // commit recursively remove) a directory that appeared
      // at the creation boundary and was never ours.
      if (typeof guard.createExclusiveDir !== "function") {
        fail("protected_path_unavailable");
      }
      guard.ensureProtectedDir(
        pathApi.join(group.stateRoot, "accounts"));
      const created = guard.createExclusiveDir(home);
      createdIdentity = created?.identity ?? null;
      ownership = { identity: createdIdentity,
        token: created?.ownershipToken ?? null };
      // Ownership continuity: the pathname must still name
      // the fenced object we created before anything is
      // registered against it; a swapped-in home refuses
      // and is preserved, never adopted.
      if (typeof guard.verifyExclusiveDir === "function" &&
          !guard.verifyExclusiveDir(home, ownership)) {
        fail("protected_path_replaced");
      }
    } else {
      try {
        mkdirImpl(pathApi.join(group.stateRoot, "accounts"));
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
      mkdirImpl(home);
      ownership = plantFence(home);
      createdIdentity = ownership.identity;
    }
    let account;
    try {
      const { canonicalHomeKey } = canonicalize(home);
      account = { accountId, label, home, canonicalHomeKey,
        providerIdentityHash: null, identityRedacted: null,
        status: "login_required", enabled: true,
        quotaSnapshot: null, activeLaunchId: null,
        unresolved: false };
      await store.commit((draft) => {
        const target = findGroup(draft, groupId);
        if (!target) fail("group_not_found");
        assertAccountRegistrable(
          { accountId, groupId, canonicalHomeKey,
            providerIdentityHash: null },
          allAccounts(draft));
        target.accounts.push(structuredClone(account));
      });
    } catch (err) {
      // Roll the just-created home back so a refused
      // registration leaves no orphan owner claim behind —
      // but only the exact directory this call created,
      // proven by identity; anything else is preserved.
      try {
        if (guard?.removeExclusiveDir) {
          // Fence + identity, non-recursive only: a home
          // swapped in after creation is preserved whole.
          guard.removeExclusiveDir(home, ownership);
        } else if (fenceIntact(home, ownership)) {
          fs.unlinkSync(fenceOf(home));
          fs.rmdirSync(home);
        }
      } catch { /* preserved; reported via err */ }
      throw err;
    }
    // Registration is durable: drop the ownership fence so
    // the home handed to login is clean. A fence that no
    // longer verifies is left in place, never forced.
    try {
      if (guard?.releaseExclusiveDir) {
        guard.releaseExclusiveDir(home, ownership);
      } else if (fenceIntact(home, ownership)) {
        fs.unlinkSync(fenceOf(home));
      }
    } catch { /* fence left for reconciliation */ }
    return { account: redactAccount(group, account, now()),
      home,
      login: `Owner: log in interactively with ` +
        `CODEX_HOME=${home} (daemon stores no password)` };
  }

  async function setEnabled(flags, enabled) {
    const accountId = need(flags, "account");
    let view = null;
    await store.commit((draft) => {
      const found = findAccount(draft, accountId);
      if (!found) fail("account_not_found");
      const { group, account } = found;
      if (enabled && (account.status === "quarantined" ||
          account.unresolved)) {
        // Quarantine/unresolved clears only by settlement or
        // Owner re-confirmation, never by a plain enable.
        // Disable stays allowed: it fences a live session.
        fail("account_quarantined");
      }
      account.enabled = enabled;
      account.status = !enabled ? "disabled"
        : account.providerIdentityHash ? "ready"
          : "login_required";
      view = redactAccount(group, account, now());
    });
    return { account: view };
  }

  async function accountRemove(flags) {
    const accountId = need(flags, "account");
    const purge = flags.purge === true;
    if (purge && !allowPurge) fail("purge_not_confirmed");
    let removed = null;
    let archivedHome = null;
    // Archive/purge runs as afterPublish: the real store
    // executes it while the config+group locks are held, so
    // no reservation can start on the home mid-remove. A
    // store without that boundary falls back to after-commit.
    const finishRemove = () => {
      const { group, account } = removed;
      if (purge) {
        rmImpl(account.home);
        return;
      }
      // Default: archive, never hard-delete (§3).
      const archiveDir = pathApi.join(group.stateRoot, "archive");
      try {
        mkdirImpl(archiveDir);
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
      }
      archivedHome = pathApi.join(archiveDir,
        `${accountId}-${now()}`);
      renameImpl(account.home, archivedHome);
    };
    let finished = false;
    await store.commit((draft) => {
      const found = findAccount(draft, accountId);
      if (!found) fail("account_not_found");
      const { group, account } = found;
      if (account.activeLaunchId || account.unresolved) {
        fail("account_in_use");
      }
      group.accounts = group.accounts
        .filter((a) => a.accountId !== accountId);
      removed = { group: structuredClone(group),
        account: structuredClone(account) };
    }, { afterPublish: () => { finished = true; finishRemove(); } });
    if (!finished) finishRemove();
    if (purge) return { removed: accountId, purged: true };
    return { removed: accountId, archivedHome };
  }

  async function list(flags, { statusOnly = false } = {}) {
    const state = await store.readState();
    const groups = (state?.groups ?? [])
      .filter((g) => !flags.group || g.groupId === flags.group)
      .map((g) => Object.freeze({
        groupId: g.groupId, label: g.label,
        binding: g.binding, enabled: g.enabled === true,
        accounts: Object.freeze((g.accounts ?? []).map(
          (a) => redactAccount(g, a, now()))),
      }));
    if (flags.group && groups.length === 0) {
      fail("group_not_found");
    }
    return { groups, statusOnly };
  }

  const render = (result, json) => {
    if (json) return JSON.stringify(result, null, 2);
    if (result.groups) {
      return result.groups.map((g) => [
        `${g.groupId}  ${g.label}  binding=${g.binding} ` +
          `enabled=${g.enabled}`,
        ...g.accounts.map((a) => `  ${line(a)}`),
      ].join("\n")).join("\n") || "(no groups)";
    }
    if (result.account) {
      return [line(result.account),
        ...(result.login ? [result.login] : [])].join("\n");
    }
    if (result.group) {
      return `${result.group.groupId}  ${result.group.label} ` +
        `binding=${result.group.binding}`;
    }
    if (result.removed) {
      return result.purged
        ? `removed ${result.removed} (purged)`
        : `removed ${result.removed} ` +
          `archived=${result.archivedHome}`;
    }
    return JSON.stringify(result);
  };

  /** argv -> { exitCode, stdout, stderr }; never throws. */
  async function run(argv) {
    try {
      const [area, verb, ...rest] = argv ?? [];
      const flags = area === "status"
        ? parseFlags([verb, ...rest].filter(Boolean))
        : parseFlags(rest);
      let result;
      if (area === "group" && verb === "add") {
        result = await groupAdd(flags);
      } else if (area === "group" && verb === "list") {
        result = await list(flags);
      } else if (area === "account" && verb === "add") {
        result = await accountAdd(flags);
      } else if (area === "account" && verb === "list") {
        result = await list(flags);
      } else if (area === "account" && verb === "disable") {
        result = await setEnabled(flags, false);
      } else if (area === "account" && verb === "enable") {
        result = await setEnabled(flags, true);
      } else if (area === "account" && verb === "remove") {
        result = await accountRemove(flags);
      } else if (area === "status") {
        result = await list(flags, { statusOnly: true });
      } else {
        fail("cli_command_unknown");
      }
      return { exitCode: 0,
        stdout: render(result, flags.json === true),
        stderr: "" };
    } catch (err) {
      return { exitCode: 1, stdout: "",
        stderr: typeof err?.code === "string"
          ? err.code : "cli_failed" };
    }
  }
  return Object.freeze({ run });
}
