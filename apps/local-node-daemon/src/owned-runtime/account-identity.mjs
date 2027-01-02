// Canonical home + provider identity isolation (plan v0.7
// §9.2, slice B). The isolation key is NOT the daemon-minted
// accountId: it is the canonical path of the account home
// (realpath, so symlink/junction/reparse aliases collapse to
// one key) plus the provider account identity observed
// through the read-only probe. One canonical home and one
// provider identity belong to exactly one account in one
// group on this machine; duplicate/alias/membership
// registration refuses fail-closed, even across accountIds,
// labels and groups. A login change inside a home makes the
// observed identity diverge from the registry: the account
// is quarantined, never silently re-registered.
//
// Identity material (login email / provider account id) is
// hashed before it leaves this module; only the SHA-256
// digest and a short redacted prefix are ever stored or
// displayed. No secret, token or auth file content is read
// here — identity comes from `account/read` facts only.
//
// Windows note: realpath resolves junctions/reparse points
// on Node >= 20, but the qualified native handle inspector
// (path-guard) remains the authority for reparse/hardlink/
// ADS facts on the claimable path; this module does not
// claim Windows qualification by itself.
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

function fail(code) {
  const e = new Error(code); e.code = code; throw e;
}
const isPlain = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Normalize a canonical path into a comparison key. Windows
 * spellings of the same final path (\\?\ prefix, UNC prefix,
 * separators, case, trailing slash) collapse to one key;
 * POSIX keys are the canonical path unchanged (case matters).
 */
export function canonicalHomeKey(canonicalPath, platform) {
  if (typeof canonicalPath !== "string" || canonicalPath === "") {
    fail("account_home_invalid");
  }
  if (platform !== "win32") return canonicalPath;
  return canonicalPath
    .replace(/\//g, "\\")
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "")
    .replace(/\\+$/, "")
    .toLowerCase();
}

/**
 * Resolve a configured home to its canonical path + key.
 * Fail-closed: the path must be absolute, exist, and be a
 * directory after following every link. `realpathImpl` /
 * `statImpl` are test seams; production uses node:fs.
 * Returns frozen { home, canonicalHome, canonicalHomeKey }.
 */
export function canonicalizeAccountHome(home, {
  platform = process.platform,
  realpathImpl = (p) => fs.realpathSync(p),
  statImpl = (p) => fs.statSync(p),
} = {}) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (typeof home !== "string" || home.trim() === "" ||
      !pathApi.isAbsolute(home)) {
    fail("account_home_invalid");
  }
  let canonicalHome;
  try {
    canonicalHome = realpathImpl(home);
  } catch {
    fail("account_home_unresolvable");
  }
  if (typeof canonicalHome !== "string" ||
      !pathApi.isAbsolute(canonicalHome)) {
    fail("account_home_unresolvable");
  }
  let stat;
  try {
    stat = statImpl(canonicalHome);
  } catch {
    fail("account_home_unresolvable");
  }
  if (!stat || typeof stat.isDirectory !== "function" ||
      !stat.isDirectory()) {
    fail("account_home_not_directory");
  }
  return Object.freeze({
    home,
    canonicalHome,
    canonicalHomeKey: canonicalHomeKey(canonicalHome, platform),
  });
}

const IDENTITY_DOMAIN = "kanso-provider-identity/v1";
const bounded = (v, max) =>
  typeof v === "string" && v.trim() !== "" &&
    v.trim().length <= max ? v.trim() : null;

/**
 * Provider identity from an `account/read` result, hashed.
 * Returns one of:
 *   { kind: "identity", identityHash, identityRedacted }
 *   { kind: "login_required" }  account === null, well-formed
 *   { kind: "unobservable" }    logged in but no stable
 *                               identity (e.g. apiKey), or
 *                               any malformed/unknown shape
 * Fail-closed: an unobservable identity can never register
 * or match; it quarantines rather than guessing. The raw
 * email/id never leaves this function.
 */
export function providerIdentityFromAccountRead(result) {
  if (!isPlain(result) || !("account" in result)) {
    return Object.freeze({ kind: "unobservable" });
  }
  const { account } = result;
  if (account === null) {
    // Only the documented logged-out shape counts; a null
    // account beside a contradictory flag is malformed.
    return result.requiresOpenaiAuth === true ||
        result.requiresOpenaiAuth === undefined
      ? Object.freeze({ kind: "login_required" })
      : Object.freeze({ kind: "unobservable" });
  }
  if (!isPlain(account)) {
    return Object.freeze({ kind: "unobservable" });
  }
  const type = bounded(account.type, 32);
  const email = bounded(account.email, 320)?.toLowerCase() ?? null;
  const providerId = bounded(account.accountId, 200) ??
    bounded(account.id, 200);
  // ChatGPT login identity is the account email (plus the
  // provider account id when reported). Any other type —
  // apiKey included — exposes no stable per-account identity
  // through account/read, so it stays unobservable.
  if (type !== "chatgpt" || email === null ||
      !/^[^\s@]+@[^\s@]+$/.test(email)) {
    return Object.freeze({ kind: "unobservable" });
  }
  const material = [IDENTITY_DOMAIN, type, email,
    providerId ?? ""].join("\0");
  const identityHash = createHash("sha256")
    .update(material, "utf8").digest("hex");
  return Object.freeze({
    kind: "identity",
    identityHash,
    identityRedacted: `id:${identityHash.slice(0, 8)}`,
  });
}

/**
 * Verdict for one observed identity against the registry.
 *   match                 observed === registered
 *   unregistered          nothing registered yet (first
 *                         login may register, via Owner-
 *                         visible CLI/status flow)
 *   mismatch_quarantine   observed differs: login changed
 *                         inside the home; quarantine, stop
 *                         claim, never auto-update
 *   unobservable          probe could not observe identity
 *   login_required        home is logged out
 */
export function identityVerdict({ registeredHash = null,
  observed } = {}) {
  if (!isPlain(observed)) return "unobservable";
  if (observed.kind === "login_required") return "login_required";
  if (observed.kind !== "identity" ||
      typeof observed.identityHash !== "string") {
    return "unobservable";
  }
  if (registeredHash === null || registeredHash === undefined) {
    return "unregistered";
  }
  return registeredHash === observed.identityHash
    ? "match" : "mismatch_quarantine";
}

/**
 * Whole-machine uniqueness over every group's accounts.
 * Input entries: { accountId, groupId, canonicalHomeKey,
 * providerIdentityHash|null }. Returns frozen
 * { ok, conflicts: [{ code, accountIds, groupIds }] } with
 * codes duplicate_home | duplicate_provider_identity |
 * duplicate_membership (same accountId registered twice, in
 * one group or across groups). Entries missing an id, group
 * or home key are themselves a conflict (malformed_entry):
 * isolation cannot be proven for them.
 */
export function checkAccountIdentityUniqueness(accounts) {
  const conflicts = [];
  const list = Array.isArray(accounts) ? accounts : [];
  if (!Array.isArray(accounts)) {
    conflicts.push({ code: "malformed_entry",
      accountIds: [], groupIds: [] });
  }
  const byHome = new Map();
  const byIdentity = new Map();
  const byAccount = new Map();
  const add = (map, key, entry) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  };
  for (const entry of list) {
    if (!isPlain(entry) ||
        typeof entry.accountId !== "string" ||
        entry.accountId === "" ||
        typeof entry.groupId !== "string" ||
        entry.groupId === "" ||
        typeof entry.canonicalHomeKey !== "string" ||
        entry.canonicalHomeKey === "") {
      conflicts.push({ code: "malformed_entry",
        accountIds: [entry?.accountId].filter(
          (v) => typeof v === "string"),
        groupIds: [entry?.groupId].filter(
          (v) => typeof v === "string") });
      continue;
    }
    add(byHome, entry.canonicalHomeKey, entry);
    add(byAccount, entry.accountId, entry);
    if (typeof entry.providerIdentityHash === "string" &&
        entry.providerIdentityHash !== "") {
      add(byIdentity, entry.providerIdentityHash, entry);
    }
  }
  const collect = (map, code) => {
    for (const entries of map.values()) {
      if (entries.length < 2) continue;
      conflicts.push({ code,
        accountIds: [...new Set(entries.map((e) => e.accountId))],
        groupIds: [...new Set(entries.map((e) => e.groupId))] });
    }
  };
  collect(byHome, "duplicate_home");
  collect(byIdentity, "duplicate_provider_identity");
  collect(byAccount, "duplicate_membership");
  return Object.freeze({
    ok: conflicts.length === 0,
    conflicts: Object.freeze(conflicts.map(
      (c) => Object.freeze({ ...c,
        accountIds: Object.freeze(c.accountIds),
        groupIds: Object.freeze(c.groupIds) }))),
  });
}

/**
 * Refuse registering `candidate` against existing accounts
 * (all groups). Throws a coded error naming the conflict;
 * returns the candidate unchanged when isolation holds.
 */
export function assertAccountRegistrable(candidate, existing) {
  const { ok, conflicts } = checkAccountIdentityUniqueness(
    [...(Array.isArray(existing) ? existing : []), candidate]);
  if (!ok) {
    const e = new Error(conflicts[0].code);
    e.code = conflicts[0].code;
    e.conflicts = conflicts;
    throw e;
  }
  return candidate;
}

/**
 * First isolation conflict between one candidate entry and
 * existing entries (all groups), or null. Entries:
 * { accountId, groupId, canonicalHomeKey|null, inodeKey|null,
 *   providerIdentityHash|null }. The candidate's own entry
 * (same accountId AND groupId) is not a conflict; the same
 * accountId in another group is duplicate_membership, a
 * shared canonical home (path key or inode) is
 * duplicate_home, a shared observed provider identity is
 * duplicate_provider_identity. Missing keys prove nothing
 * and never conflict by themselves.
 */
export function identityConflictFor(candidate, existing) {
  if (!isPlain(candidate)) return "malformed_entry";
  let membership = false;
  let home = false;
  let identity = false;
  for (const entry of Array.isArray(existing) ? existing : []) {
    if (!isPlain(entry)) continue;
    if (entry.accountId === candidate.accountId &&
        entry.groupId === candidate.groupId) continue;
    if (entry.accountId === candidate.accountId) {
      membership = true;
    }
    if ((typeof candidate.canonicalHomeKey === "string" &&
          candidate.canonicalHomeKey !== "" &&
          entry.canonicalHomeKey ===
            candidate.canonicalHomeKey) ||
        (typeof candidate.inodeKey === "string" &&
          candidate.inodeKey !== "" &&
          entry.inodeKey === candidate.inodeKey)) {
      home = true;
    }
    if (typeof candidate.providerIdentityHash === "string" &&
        candidate.providerIdentityHash !== "" &&
        entry.providerIdentityHash ===
          candidate.providerIdentityHash) {
      identity = true;
    }
  }
  if (home) return "duplicate_home";
  if (identity) return "duplicate_provider_identity";
  if (membership) return "duplicate_membership";
  return null;
}
