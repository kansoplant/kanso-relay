// Account groups (plan v0.7 §2/§4/§5/§6/§9.2/§9.3): the
// daemon owns isolated groups of provider accounts; Pool,
// profileHomes and tkN profiles are gone from this path.
// This module is pure validation/selection over declared
// config plus quota snapshots supplied by the Slice B probe.
// It never probes, never invents quota and never selects
// across a group boundary: an exhausted group stops, it does
// not borrow another group's account.
//
// Slice B probe contract (quota snapshot, one per account):
//   { accountId, providerIdentityHash, observedAtMs
//     (Slice B: probedAtMs), status: "available"|
//     "quota_exhausted"|"auth_required"|"unknown" (Slice B:
//     exhausted/login_required), remainingPercent (min across
//     windows), windows: array or {primary,secondary} }
// providerIdentityHash is a redacted hash of the provider
// account identity observed read-only in that home; no secret
// or raw login identity is stored. Freshness cap 600s, future
// skew cap 5s; unknown/stale/exhausted/malformed refuse.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";

export const QUOTA_MAX_AGE_MS = 600_000;
export const QUOTA_MAX_FUTURE_SKEW_MS = 5_000;
export const ACCOUNT_STATUSES = Object.freeze([
  "login_required", "ready", "disabled", "exhausted",
  "quarantined",
]);

const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }
const invalid = () => fail("account_groups_config_invalid");
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

function exactKeys(raw, allowed) {
  if (!isPlain(raw)) invalid();
  for (const k of Object.keys(raw)) {
    if (!allowed.includes(k)) fail("relay_config_unknown_field");
  }
}

function absolutePath(value) {
  if (!isNonEmptyString(value) || !ABSOLUTE_PATH.test(value)) invalid();
  return value;
}

/**
 * Canonical identity of a home/state path: realpath when the
 * path exists (symlink/junction/reparse aliases collapse to
 * one key), lexical resolution otherwise, plus dev+ino when
 * stat-able so aliased directories share one key. Windows
 * paths compare case-insensitively.
 */
export function canonicalPathKey(path, {
  platform = process.platform, fsImpl = fs,
} = {}) {
  let canonical;
  try {
    canonical = fsImpl.realpathSync.native(path);
  } catch {
    canonical = resolve(path);
  }
  canonical = canonical.replace(/[\\/]+$/, "") || sep;
  if (platform === "win32") canonical = canonical.toLowerCase();
  let inodeKey = null;
  try {
    const st = fsImpl.statSync(path, { bigint: true });
    inodeKey = `${st.dev}:${st.ino}`;
  } catch { /* not created yet: lexical key only */ }
  return Object.freeze({ path: canonical, inodeKey });
}

const sameCanonical = (a, b) =>
  a.path === b.path ||
  (a.inodeKey !== null && a.inodeKey === b.inodeKey);

function isWithin(child, parent) {
  const prefix = parent.path.endsWith(sep)
    ? parent.path : parent.path + sep;
  return child.path === parent.path ||
    child.path.startsWith(prefix) ||
    child.path.startsWith(parent.path + "/") ||
    child.path.startsWith(parent.path + "\\");
}

/**
 * Validate config v2 `accountGroups`. One account belongs to
 * exactly one group, one canonical home to exactly one
 * account, group state roots never overlap, and every home
 * lives inside its own group's state root (plan §2).
 */
export function validateAccountGroups(raw, opts = {}) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) {
    invalid();
  }
  const groupIds = new Set();
  const bindings = new Set();
  const accountIds = new Set();
  const homes = [];
  const stateRoots = [];
  const groups = raw.map((group) => {
    exactKeys(group, ["groupId", "label", "binding",
      "stateRoot", "enabled", "accounts"]);
    if (group.label !== undefined && group.label !== null &&
        !isNonEmptyString(group.label)) invalid();
    if (!ID.test(group.groupId ?? "") ||
        groupIds.has(group.groupId)) invalid();
    groupIds.add(group.groupId);
    if (!isNonEmptyString(group.binding) ||
        bindings.has(group.binding)) invalid();
    bindings.add(group.binding);
    if (group.enabled !== undefined &&
        typeof group.enabled !== "boolean") invalid();
    const stateRoot = absolutePath(group.stateRoot);
    const rootKey = canonicalPathKey(stateRoot, opts);
    for (const other of stateRoots) {
      if (sameCanonical(rootKey, other) ||
          isWithin(rootKey, other) || isWithin(other, rootKey)) {
        invalid();
      }
    }
    stateRoots.push(rootKey);
    if (!Array.isArray(group.accounts) ||
        group.accounts.length > 64) invalid();
    const accounts = group.accounts.map((account) => {
      exactKeys(account, ["accountId", "label", "home", "enabled"]);
      if (!ID.test(account.accountId ?? "") ||
          accountIds.has(account.accountId)) invalid();
      accountIds.add(account.accountId);
      if (!isNonEmptyString(account.label)) invalid();
      if (account.enabled !== undefined &&
          typeof account.enabled !== "boolean") invalid();
      const home = absolutePath(account.home);
      const homeKey = canonicalPathKey(home, opts);
      if (!isWithin(homeKey, rootKey) ||
          sameCanonical(homeKey, rootKey)) invalid();
      for (const other of homes) {
        if (sameCanonical(homeKey, other) ||
            isWithin(homeKey, other) || isWithin(other, homeKey)) {
          invalid();
        }
      }
      homes.push(homeKey);
      return Object.freeze({
        accountId: account.accountId, label: account.label,
        home, enabled: account.enabled !== false,
      });
    });
    return Object.freeze({
      groupId: group.groupId, label: group.label ?? null,
      binding: group.binding,
      stateRoot, enabled: group.enabled !== false,
      accounts: Object.freeze(accounts),
    });
  });
  return Object.freeze(groups);
}

/** The one group bound to a recipient/project binding, or null. */
export function groupForBinding(groups, binding) {
  return groups?.find((g) => g.binding === binding) ?? null;
}

const validPercent = (v) =>
  Number.isFinite(v) && v >= 0 && v <= 100;

/**
 * Normalize a Slice B probe snapshot to the selection shape:
 * probedAtMs -> observedAtMs, exhausted -> quota_exhausted,
 * login_required -> auth_required, windows object
 * {primary,secondary} -> array. Unknown shapes pass through
 * and refuse in quotaSnapshotBlocker.
 */
export function normalizeQuotaSnapshot(snapshot) {
  if (!isPlain(snapshot)) return snapshot;
  const status = snapshot.status === "exhausted"
    ? "quota_exhausted"
    : snapshot.status === "login_required"
      ? "auth_required" : snapshot.status;
  let windows = snapshot.windows;
  if (isPlain(windows)) {
    windows = Object.values(windows).map((w) => isPlain(w)
      ? { windowMinutes: w.windowMinutes ??
            w.windowDurationMins,
          remainingPercent: w.remainingPercent }
      : w);
  }
  return { ...snapshot, status, windows,
    observedAtMs: snapshot.observedAtMs ??
      snapshot.probedAtMs ?? null };
}

/**
 * Quota snapshot blocker, or null when the snapshot proves
 * fresh, non-exhausted quota for exactly this account.
 * Fail-closed on every malformed/missing/stale shape; the
 * probe time is the only freshness evidence.
 */
export function quotaSnapshotBlocker(rawSnapshot, nowMs,
  expectedAccountId = null) {
  const snapshot = normalizeQuotaSnapshot(rawSnapshot);
  if (!isPlain(snapshot)) return "quota_unknown";
  if (expectedAccountId !== null &&
      snapshot.accountId !== expectedAccountId) {
    return "quota_unknown";
  }
  if (!isNonEmptyString(snapshot.accountId) ||
      !isNonEmptyString(snapshot.providerIdentityHash)) {
    return "quota_unknown";
  }
  if (!Number.isFinite(snapshot.observedAtMs) ||
      snapshot.observedAtMs - nowMs > QUOTA_MAX_FUTURE_SKEW_MS) {
    return "quota_unknown";
  }
  if (nowMs - snapshot.observedAtMs > QUOTA_MAX_AGE_MS) {
    return "quota_stale";
  }
  if (snapshot.status === "quota_exhausted") {
    return "quota_exhausted";
  }
  if (snapshot.status === "auth_required") return "auth_required";
  if (snapshot.status !== "available") return "quota_unknown";
  if (!validPercent(snapshot.remainingPercent)) {
    return "quota_unknown";
  }
  if (!Array.isArray(snapshot.windows) ||
      snapshot.windows.length === 0) return "quota_unknown";
  let min = Infinity;
  for (const window of snapshot.windows) {
    if (!isPlain(window) ||
        !Number.isFinite(window.windowMinutes) ||
        window.windowMinutes <= 0 ||
        !validPercent(window.remainingPercent)) {
      return "quota_unknown";
    }
    min = Math.min(min, window.remainingPercent);
  }
  if (min <= 0 || snapshot.remainingPercent <= 0) {
    return "quota_exhausted";
  }
  // The headline percent must not overstate the windows.
  if (snapshot.remainingPercent > min) return "quota_unknown";
  return null;
}

/** Validity end of a snapshot: probe time + freshness cap. */
export function quotaValidUntilMs(rawSnapshot) {
  const snapshot = normalizeQuotaSnapshot(rawSnapshot);
  return Number.isFinite(snapshot?.observedAtMs)
    ? snapshot.observedAtMs + QUOTA_MAX_AGE_MS : null;
}

/**
 * Select one account inside exactly this group (plan §4):
 * enabled group/account, registry status ready, not reserved,
 * fresh non-exhausted quota; highest remaining quota first,
 * least recently used breaks ties. Never crosses groups.
 * `states`/`reservations`/`snapshots` are Maps keyed by
 * accountId from the group registry / Slice B probe.
 */
export function selectAccount({
  group, states = new Map(), reservations = new Map(),
  snapshots = new Map(), nowMs, onlyAccountId = null,
}) {
  if (!group) return { ok: false, code: "account_group_unknown" };
  if (!group.enabled) return { ok: false, code: "account_group_disabled" };
  const blockers = [];
  const eligible = [];
  for (const account of group.accounts) {
    if (onlyAccountId !== null &&
        account.accountId !== onlyAccountId) continue;
    if (!account.enabled) { blockers.push("account_disabled"); continue; }
    const state = states.get(account.accountId);
    const status = state?.status ?? "login_required";
    if (status !== "ready") {
      blockers.push(status === "exhausted"
        ? "quota_exhausted" : `account_${status}`);
      continue;
    }
    if (reservations.has(account.accountId)) {
      blockers.push("account_reserved"); continue;
    }
    const snapshot = snapshots.get(account.accountId) ?? null;
    const blocker = quotaSnapshotBlocker(
      snapshot, nowMs, account.accountId);
    if (blocker) { blockers.push(blocker); continue; }
    eligible.push({ account, snapshot,
      lastUsedAtMs: state?.lastUsedAtMs ?? 0 });
  }
  if (eligible.length === 0) {
    // Report the most actionable blocker deterministically.
    const priority = ["quota_exhausted", "quota_stale",
      "auth_required", "quota_unknown", "account_reserved",
      "account_quarantined", "account_exhausted",
      "account_login_required", "account_disabled"];
    const code = priority.find((c) => blockers.includes(c)) ??
      "no_eligible_account";
    return { ok: false, code };
  }
  eligible.sort((a, b) =>
    b.snapshot.remainingPercent - a.snapshot.remainingPercent ||
    a.lastUsedAtMs - b.lastUsedAtMs ||
    a.account.accountId.localeCompare(b.account.accountId));
  const { account, snapshot } = eligible[0];
  return { ok: true, group, account, snapshot };
}

/**
 * Content revision of the validated account-group
 * declaration (plus the binding's declared home facts):
 * the running daemon consumes a CLI commit by comparing
 * this digest, so an enabled=false commit is a new
 * revision it must fence on, never a frozen snapshot.
 */
export function accountGroupsRevision(groups, declared = null) {
  const canonical = {
    declared: declared ? {
      accountId: declared.accountId ?? null,
      homeIdentity: declared.homeIdentity ?? null,
      accountHomeIdentity: declared.accountHomeIdentity ?? null,
      homeRef: declared.homeRef ?? null,
      homeBareName: declared.homeBareName ?? null,
      codexHome: declared.codexHome ?? null,
    } : null,
    groups: (groups ?? []).map((g) => ({
      groupId: g.groupId, binding: g.binding,
      stateRoot: g.stateRoot, enabled: g.enabled !== false,
      accounts: (g.accounts ?? []).map((a) => ({
        accountId: a.accountId, home: a.home,
        enabled: a.enabled !== false })),
    })),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8").digest("hex");
}
