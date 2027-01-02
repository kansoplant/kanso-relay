// Account CLI store over config v2 (plan v0.7 §3/§6):
// the operator config file is the durable declaration of
// accountGroups; each group's registry state file carries
// runtime facts (status, provider identity hash, quota
// snapshot, reservations/barriers). readState merges both
// into the CLI core's state shape, redacted by the CLI
// itself.
//
// Commit boundary (PR #136 P1-4): a commit holds the
// durable config lock for the whole read-modify-publish,
// re-reading the latest config+registry revision inside
// it, so parallel CLI commits editing different groups
// serialize instead of overwriting each other. Before
// publishing it also takes every group's mutation lock
// (config lock first, then group locks in sorted order —
// the registry never takes the config lock, so no cycle)
// and re-verifies, at the latest registry revision, that
// removed accounts have no active/unresolved record and
// added accounts claim no duplicate home/identity. Remove
// therefore cannot race a reservation: the archive rename
// (afterPublish) runs while both locks are still held, and
// the removed account's registry record is cleared inside
// the same boundary so its identity claim is released.
// A committed-config manifest is never edited here.
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { validateRelayConfig } from "../relay/config.mjs";
import {
  accountGroupsRevision, canonicalPathKey,
} from "./account-groups.mjs";
import {
  canonicalizeAccountHome, identityConflictFor,
} from "./account-identity.mjs";
import {
  groupMutationLockPath, persistGroupState, readGroupState,
  reservationLockPath, STATE_FILE,
} from "./account-group-state.mjs";
import { identityEntries } from "./account-group-selection.mjs";
import {
  currentOwner, ownerLiveness, withStateLocks,
} from "./account-state-lock.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

function readRegistryState(group) {
  try {
    const parsed = JSON.parse(fs.readFileSync(
      join(group.stateRoot, STATE_FILE), "utf8"));
    return parsed?.version === 1 &&
      parsed.groupId === group.groupId ? parsed : null;
  } catch { return null; }
}

// A reservation/probe lock file with no registry record is
// still a home owner: live/unprovable owner -> active,
// proven-dead owner -> unresolved. Either way remove
// refuses; only settlement/recovery clears it.
function orphanLockFacts(group, accountId) {
  let raw;
  try {
    raw = fs.readFileSync(
      reservationLockPath(group, accountId), "utf8");
  } catch { return null; }
  let owner = null;
  try {
    const parsed = JSON.parse(raw);
    owner = parsed?.owner ?? parsed;
  } catch { /* unreadable owner: unprovable, fenced */ }
  return ownerLiveness(owner) === "dead"
    ? { activeLaunchId: null, unresolved: true }
    : { activeLaunchId: "home-lock-held", unresolved: false };
}

// Registry snapshot (normalized selection shape, windows as
// an ARRAY) -> CLI quotaGate shape (windows object);
// unknown stays unknown.
function cliQuotaSnapshot(snapshot, accountId, groupId,
  canonicalHomeKey) {
  if (!snapshot || typeof snapshot !== "object") return null;
  let windows = snapshot.windows ?? null;
  if (Array.isArray(windows)) {
    const byName = {};
    for (const w of windows) {
      const name = w?.windowMinutes === 300 ? "primary"
        : w?.windowMinutes === 10_080 ? "secondary" : null;
      if (name && Number.isFinite(w.remainingPercent)) {
        byName[name] = {
          windowDurationMins: w.windowMinutes,
          usedPercent: 100 - w.remainingPercent,
          remainingPercent: w.remainingPercent,
          resetsAt: null };
      }
    }
    windows = byName;
  }
  return {
    accountId, groupId, canonicalHomeKey,
    status: snapshot.status === "quota_exhausted" ? "exhausted"
      : snapshot.status === "auth_required" ? "login_required"
        : snapshot.status,
    windows,
    remainingPercent: snapshot.remainingPercent ?? null,
    providerIdentityHash: snapshot.providerIdentityHash ?? null,
    probedAtMs: snapshot.probedAtMs ??
      snapshot.observedAtMs ?? null,
  };
}

export function createAccountCliStore({
  cfg, configPath, env = process.env, guard = null,
  platform = process.platform,
} = {}) {
  const owned = cfg?.ownedRuntime;
  if (!owned || !configPath) fail("account_groups_config_missing");
  const resolvedConfigPath = resolve(configPath);
  const owner = currentOwner(null);
  const lockOpts = {
    owner,
    createExclusiveFile: guard?.createExclusiveFile
      ? (p, body) => guard.createExclusiveFile(p, body) : null,
    ensureDir: guard?.ensureProtectedDir
      ? (dir) => guard.ensureProtectedDir(dir) : null,
  };

  function readRawConfig() {
    let raw;
    try {
      raw = JSON.parse(
        fs.readFileSync(resolvedConfigPath, "utf8"));
    } catch { fail("daemon_config_unreadable"); }
    if (!raw?.ownedRuntime ||
        raw.ownedRuntime.version !== 2) {
      fail("account_cli_manifest_config_refused");
    }
    return raw;
  }

  function readStateSync() {
    // Re-read the operator config so consecutive CLI
    // invocations in one process see committed groups.
    const current = validateRelayConfig(readRawConfig(), env);
    const groups = current.ownedRuntime.accountGroups
      .map((group) => {
        const registry = readRegistryState(group);
        return {
          groupId: group.groupId, label: group.label,
          binding: group.binding, stateRoot: group.stateRoot,
          enabled: group.enabled,
          accounts: group.accounts.map((account) => {
            const record =
              registry?.accounts?.[account.accountId] ?? {};
            const reservation = Object.values(
              registry?.reservations ?? {})
              .find((r) => r.accountId === account.accountId) ??
              null;
            const barrier = Object.values(
              registry?.barriers ?? {})
              .some((b) => b.state !== "settled" &&
                (b.attempts ?? [b]).some(
                  (a) => a.accountId === account.accountId));
            const orphan = reservation ? null
              : orphanLockFacts(group, account.accountId);
            let canonicalHomeKey;
            try {
              canonicalHomeKey = canonicalizeAccountHome(
                account.home, { platform }).canonicalHomeKey;
            } catch {
              canonicalHomeKey =
                canonicalPathKey(account.home, { platform }).path;
            }
            const hash = record.providerIdentityHash ?? null;
            const status = !account.enabled ? "disabled"
              : record.status === "quarantined" ? "quarantined"
              : record.status === "exhausted" ? "exhausted"
              : hash ? "ready" : "login_required";
            return {
              accountId: account.accountId,
              label: account.label, home: account.home,
              canonicalHomeKey,
              providerIdentityHash: hash,
              identityRedacted: hash
                ? `id:${hash.slice(0, 8)}` : null,
              status, enabled: account.enabled,
              quotaSnapshot: cliQuotaSnapshot(
                record.quotaSnapshot, account.accountId,
                group.groupId, canonicalHomeKey),
              activeLaunchId: reservation?.launchId ??
                orphan?.activeLaunchId ?? null,
              unresolved: reservation?.state === "unresolved" ||
                barrier || orphan?.unresolved === true,
            };
          }),
        };
      });
    // Validated revision the running daemon consumes at
    // its ownership boundary (P1-5); commit returns the
    // new revision so callers can prove publication.
    const declared = current.ownedRuntime;
    return { groups, configRevision: accountGroupsRevision(
      declared.accountGroups, {
        accountId: declared.accountId,
        homeIdentity: declared.homeIdentity,
        accountHomeIdentity: declared.accountHomeIdentity,
        homeRef: declared.homeRef,
        homeBareName: declared.homeBareName,
        codexHome: declared.codexHome,
      }) };
  }

  async function readState() { return readStateSync(); }

  function publish(body) {
    if (guard?.publishFile) {
      guard.publishFile(resolvedConfigPath, body);
      return;
    }
    const tmp = `${resolvedConfigPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, resolvedConfigPath);
    try { fs.chmodSync(resolvedConfigPath, 0o600); } catch { /* fs */ }
    try {
      const dirFd = fs.openSync(dirname(resolvedConfigPath), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* parent fsync best-effort on some fs */ }
  }

  const accountKeys = (state) => new Map(state.groups.flatMap(
    (g) => g.accounts.map((a) =>
      [`${g.groupId}\0${a.accountId}`, { group: g, account: a }])));

  // Inside config+group locks, at the latest registry
  // revision: removed accounts must be free of active /
  // unresolved records, added accounts must claim no
  // duplicate canonical home or provider identity.
  function verifyAndClearRegistry(before, draft) {
    const beforeKeys = accountKeys(before);
    const draftKeys = accountKeys(draft);
    const groupsById = new Map();
    for (const g of [...before.groups, ...draft.groups]) {
      groupsById.set(g.groupId, g);
    }
    const states = new Map([...groupsById.values()].map(
      (g) => [g.groupId, readGroupState(g)]));
    for (const [key, { group, account }] of beforeKeys) {
      if (draftKeys.has(key)) continue;
      const state = states.get(group.groupId);
      const reservation = state.reservations[account.accountId];
      const barrier = Object.values(state.barriers).some(
        (b) => b.state !== "settled" &&
          (b.attempts ?? [b]).some(
            (a) => a.accountId === account.accountId));
      const orphan = reservation ? null
        : orphanLockFacts(group, account.accountId);
      if (reservation || barrier || orphan) {
        fail("account_in_use");
      }
    }
    const entries = identityEntries(
      [...groupsById.values()].map((g) => ({
        ...g,
        accounts: (before.groups.find(
          (b) => b.groupId === g.groupId)?.accounts ?? [])
          .map((a) => ({ accountId: a.accountId, home: a.home })),
      })), states, platform);
    for (const [key, { group, account }] of draftKeys) {
      if (beforeKeys.has(key)) continue;
      const conflict = identityConflictFor({
        accountId: account.accountId, groupId: group.groupId,
        canonicalHomeKey: account.canonicalHomeKey,
        inodeKey: null,
        providerIdentityHash: account.providerIdentityHash,
      }, entries);
      if (conflict) fail(conflict);
    }
    // Clear removed accounts' registry records in the same
    // boundary: identity claim released, no orphan record
    // blocks a later re-registration elsewhere.
    for (const [key, { group, account }] of beforeKeys) {
      if (draftKeys.has(key)) continue;
      const state = states.get(group.groupId);
      if (state.accounts[account.accountId]) {
        delete state.accounts[account.accountId];
        persistGroupState(group, state,
          guard?.publishFile
            ? (p, body) => guard.publishFile(p, body) : null);
      }
    }
  }

  /**
   * Serialized commit: config lock -> fresh draft ->
   * mutator -> group locks -> registry re-verification ->
   * whole-config validation -> publish -> afterPublish
   * (still locked, e.g. archive rename) -> release.
   */
  async function commit(mutator, { afterPublish = null } = {}) {
    const configLock = `${resolvedConfigPath}.lock`;
    withStateLocks([configLock], lockOpts, () => {
      const before = readStateSync();
      const draft = structuredClone(before);
      mutator(draft); // throws -> nothing published
      for (const group of [...before.groups, ...draft.groups]) {
        if (guard?.ensureProtectedDir) {
          guard.ensureProtectedDir(group.stateRoot);
        } else {
          fs.mkdirSync(group.stateRoot,
            { recursive: true, mode: 0o700 });
        }
      }
      const groupLocks = [...before.groups, ...draft.groups]
        .map((g) => groupMutationLockPath(g));
      withStateLocks(groupLocks, lockOpts, () => {
        const raw = readRawConfig();
        raw.ownedRuntime = {
          ...raw.ownedRuntime,
          accountGroups: draft.groups.map((group) => ({
            groupId: group.groupId,
            ...(group.label ? { label: group.label } : {}),
            binding: group.binding, stateRoot: group.stateRoot,
            enabled: group.enabled !== false,
            accounts: (group.accounts ?? []).map((account) => ({
              accountId: account.accountId, label: account.label,
              home: account.home,
              enabled: account.enabled !== false,
            })),
          })),
        };
        // Whole-config validation is the commit gate: group
        // isolation, canonical homes, declared account match.
        validateRelayConfig(raw, env);
        for (const group of draft.groups) {
          if (guard?.ensureProtectedDir) {
            guard.ensureProtectedDir(group.stateRoot);
          } else {
            fs.mkdirSync(group.stateRoot,
              { recursive: true, mode: 0o700 });
          }
        }
        verifyAndClearRegistry(before, draft);
        publish(`${JSON.stringify(raw, null, 2)}\n`);
        if (afterPublish) afterPublish();
      });
    });
    return readStateSync();
  }

  return Object.freeze({ readState, commit,
    configDir: dirname(resolvedConfigPath) });
}
